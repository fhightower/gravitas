// Local dev server for machines that can't run `wrangler dev` (e.g. macOS < 13.5).
// Serves ./public and runs src/index.js with a minimal in-memory stand-in for
// Cloudflare Durable Objects (storage, alarms, hibernatable WebSockets).
// Not production code -- deploy to Cloudflare for the real thing.
//
//   npm run dev:local            -> http://localhost:8787
//   PORT=9000 npm run dev:local
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

register('./loader.mjs', import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || 'localhost';

// ---------------------------------------------------------------------------
// Workers runtime globals
// ---------------------------------------------------------------------------

// Node's Response rejects status 101, which is how Workers hand back a WebSocket.
globalThis.Response = class {
  constructor(body = null, init = {}){ this.body = body; this.status = init.status ?? 200; this.webSocket = init.webSocket ?? null; }
};

// One end of a WebSocketPair. Sends/closes made before the real socket is attached are buffered.
class FakeSocket {
  constructor(){ this.closed = false; this.att = null; this.owner = null; this.buffer = []; this.out = null; }
  send(data){
    if (this.closed) throw new Error('WebSocket is closed');
    this.out ? this.out.send(data) : this.buffer.push(['send', data]);
  }
  close(code = 1000, reason = ''){
    if (this.closed) return;
    this.closed = true;
    this.out ? this.out.close(code, reason) : this.buffer.push(['close', code, reason]);
  }
  accept(){}
  serializeAttachment(v){ this.att = JSON.stringify(v); }
  deserializeAttachment(){ return this.att == null ? null : JSON.parse(this.att); }
  attach(real){
    this.out = real;
    for (const [op, ...args] of this.buffer) op === 'send' ? real.send(args[0]) : real.close(...args);
    this.buffer = [];
  }
}
globalThis.WebSocketPair = class {
  constructor(){ const client = new FakeSocket(), server = new FakeSocket(); client.peer = server; this[0] = client; this[1] = server; }
};

// ---------------------------------------------------------------------------
// Durable Objects stand-in
// ---------------------------------------------------------------------------

// Durable Objects handle one event at a time; mimic that with a per-object queue.
function enqueue(obj, fn){
  const run = obj.__queue.then(fn);
  obj.__queue = run.catch(err => console.error(`[${obj.constructor.name}]`, err));
  return run;
}

function makeState(getObj, key){
  const kv = new Map();
  const sockets = new Set();
  let alarmAt = null, timer = null;
  const state = {
    id: { toString: () => key },
    ready: Promise.resolve(),
    blockConcurrencyWhile(fn){ state.ready = Promise.resolve().then(fn); return state.ready; },
    acceptWebSocket(ws){ ws.owner = getObj(); sockets.add(ws); },
    getWebSockets(){ return [...sockets].filter(ws => !ws.closed); },
    storage: {
      async get(k){ return kv.has(k) ? structuredClone(kv.get(k)) : undefined; },
      async put(k, v){ kv.set(k, structuredClone(v)); },
      async deleteAll(){ kv.clear(); },
      async getAlarm(){ return alarmAt; },
      async setAlarm(t){
        alarmAt = +t; clearTimeout(timer);
        timer = setTimeout(() => { alarmAt = null; const o = getObj(); enqueue(o, () => o.alarm()); }, Math.max(0, alarmAt - Date.now()));
      },
      async deleteAlarm(){ alarmAt = null; clearTimeout(timer); },
    },
  };
  return state;
}

function makeNamespace(Cls, env){
  const objects = new Map();
  const instance = key => {
    if (!objects.has(key)){
      let obj;
      const state = makeState(() => obj, key);
      obj = new Cls(state, env);
      obj.__queue = state.ready;
      objects.set(key, obj);
    }
    return objects.get(key);
  };
  const id = hex => ({ toString: () => hex });
  return {
    idFromName: name => id(Buffer.from(name).toString('hex').padEnd(64, '0').slice(0, 64)),
    newUniqueId: () => id([...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('')),
    idFromString: s => { if (!/^[0-9a-f]{64}$/.test(s)) throw new TypeError('Invalid Durable Object ID'); return id(s); },
    // stub: every method call (fetch or RPC) is queued on the object, like the real runtime
    get: oid => {
      const obj = instance(oid.toString());
      return new Proxy({}, { get: (_, k) => (...args) => enqueue(obj, () => obj[k](...args)) });
    },
  };
}

// ---------------------------------------------------------------------------
// Load the Worker
// ---------------------------------------------------------------------------
const { default: worker, Lobby, Room } = await import('../src/index.js');
const env = {};
env.LOBBY = makeNamespace(Lobby, env);
env.ROOM = makeNamespace(Room, env);
env.ASSETS = { fetch: () => new Response('not found', { status: 404 }) };

// ---------------------------------------------------------------------------
// HTTP: static files from ./public
// ---------------------------------------------------------------------------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const server = http.createServer(async (req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(PUBLIC, p);
  if (!file.startsWith(PUBLIC + path.sep)){ res.writeHead(403).end(); return; }
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  }
});

// ---------------------------------------------------------------------------
// WebSockets: hand the upgrade to the Worker, then bridge real socket <-> fake pair
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', async (req, socket, head) => {
  try {
    const fakeReq = { url: `http://${req.headers.host}${req.url}`, headers: { get: k => req.headers[k.toLowerCase()] ?? null } };
    const res = await worker.fetch(fakeReq, env);
    if (res.status !== 101 || !res.webSocket){
      socket.end(`HTTP/1.1 ${res.status} Error\r\nConnection: close\r\n\r\n`);
      return;
    }
    const end = res.webSocket.peer;   // the Durable Object's side
    wss.handleUpgrade(req, socket, head, real => {
      end.attach(real);
      real.on('message', (data, binary) => {
        const o = end.owner;
        if (o && !end.closed) enqueue(o, () => o.webSocketMessage(end, binary ? data : data.toString()));
      });
      real.on('close', (code, reason) => {
        end.closed = true;
        const o = end.owner;
        if (o) enqueue(o, () => o.webSocketClose(end, code, reason.toString(), true));
      });
    });
  } catch (err){
    console.error(err);
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`gravitas dev server: http://${HOST}:${PORT}`);
  console.log('open 2+ windows and press play in each -- a room starts after 20s with 2 players');
});
