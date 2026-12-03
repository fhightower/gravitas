import { DurableObject } from 'cloudflare:workers';
import {
  ROOM_SIZE, THROWS, JUMP_MS, LOBBY_WAIT_MS, REVEAL_MS, STAY_MS,
  randomSetup, heightRatio, toPct, crashed, bestSum,
} from '../public/shared.js';

const CONNECT_MS = 10_000;        // time for matched players to open their room connection
const CLEANUP_MS = 5 * 60_000;    // finished rooms delete their storage after this
const MAX_GAME_MS = 90_000;       // safety net: free the game slot if a game never reports that it ended
const LOBBY_NAME = 'main';

const isUpgrade = req => req.headers.get('Upgrade')?.toLowerCase() === 'websocket';
const send = (ws, msg) => { try { ws.send(JSON.stringify(msg)); } catch {} };
const cleanName = n =>
  String(n || '').replace(/[^\w \-]/g, '').trim().slice(0, 16) ||
  'player-' + Math.floor(1000 + Math.random() * 9000);

// ---------------------------------------------------------------------------
// Worker entry: static files come from ./public, websockets go to Durable Objects.
// ---------------------------------------------------------------------------
export default {
  async fetch(req, env){
    const url = new URL(req.url);

    if (url.pathname === '/lobby'){
      if (!isUpgrade(req)) return new Response('expected websocket', { status: 426 });
      return env.LOBBY.get(env.LOBBY.idFromName(LOBBY_NAME)).fetch(req);
    }

    const m = url.pathname.match(/^\/room\/([0-9a-f]{64})$/);
    if (m){
      if (!isUpgrade(req)) return new Response('expected websocket', { status: 426 });
      let id;
      try { id = env.ROOM.idFromString(m[1]); } catch { return new Response('bad room', { status: 400 }); }
      return env.ROOM.get(id).fetch(req);
    }

    return env.ASSETS.fetch(req);
  },
};

// ---------------------------------------------------------------------------
// Lobby: one global instance. Holds the line of waiting players and allows only one
// game at a time.
//
// When a game ends, everyone still in it gets a reserved spot for STAY_MS:
//   - winner(s) stay on automatically and go to the front of the line
//   - other players can choose "stay on" and go after whoever was already waiting
// Players returning this way skip the usual 20s wait, so if seats are free the next game
// starts as soon as everyone has decided (leaving / closing the tab counts as deciding).
// Uses the hibernation API, so an idle lobby costs nothing.
// ---------------------------------------------------------------------------
export class Lobby extends DurableObject {
  constructor(ctx, env){
    super(ctx, env);
    // st.busy     = { room, until } while a game is running
    // st.reserved = [{ token, name, champ }] players from the last game who haven't decided yet
    // st.holdUntil = when the reservations expire
    ctx.blockConcurrencyWhile(async () => {
      const saved = (await ctx.storage.get('st')) ?? {};
      this.st = { busy: saved.busy ?? null, reserved: saved.reserved ?? [], holdUntil: saved.holdUntil ?? 0 };
    });
  }

  async save(){ await this.ctx.storage.put('st', this.st); }

  async fetch(req){
    const params = new URL(req.url).searchParams;
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);

    // a player from the last game coming back with their old room token
    const rejoin = params.get('rejoin');
    const r = rejoin && Date.now() < this.st.holdUntil && this.st.reserved.find(x => x.token === rejoin);
    if (r){
      this.st.reserved = this.st.reserved.filter(x => x !== r);
      await this.save();
    }

    const t = Date.now();
    server.serializeAttachment({
      pid: crypto.randomUUID().slice(0, 8),   // public id, shown to other players
      token: crypto.randomUUID(),             // secret, used to join the room
      name: r ? r.name : cleanName(params.get('name')),
      champ: !!r?.champ,
      t,                                      // place in line
      w: r ? 0 : t,                           // when they started waiting (returning players count as waited)
    });
    await this.update();
    return new Response(null, { status: 101, webSocket: client });
  }

  // the line: returning winners first, then everyone else in arrival order
  waiting(exclude){
    return this.ctx.getWebSockets()
      .filter(ws => ws !== exclude)
      .map(ws => ({ ws, a: ws.deserializeAttachment() }))
      .filter(p => p.a && !p.a.matched)
      .sort((x, y) => (y.a.champ - x.a.champ) || (x.a.t - y.a.t));
  }

  // Hold the next game while players from the last one are still deciding:
  // always for an undecided winner, and for anyone else only while there are free seats.
  holding(list){
    const st = this.st;
    if (!st.reserved.length || Date.now() >= st.holdUntil) return false;
    return st.reserved.some(r => r.champ) || list.length < ROOM_SIZE;
  }

  // Start the next game if the slot is free and enough players are in line, tell everyone
  // in line where they stand, and set the alarm for the next time something could change.
  async update(exclude){
    const st = this.st;
    if (st.busy && Date.now() >= st.busy.until){ st.busy = null; await this.save(); }
    if (st.reserved.length && Date.now() >= st.holdUntil){ st.reserved = []; await this.save(); }

    const waitedSince = p => p.a.w ?? p.a.t;
    let list = this.waiting(exclude);
    if (!st.busy && !this.holding(list)){
      // full game right away, or 2+ once the second player in line has waited long enough
      if (list.length >= ROOM_SIZE) await this.startMatch(list.slice(0, ROOM_SIZE));
      else if (list.length >= 2 && Date.now() >= waitedSince(list[1]) + LOBBY_WAIT_MS) await this.startMatch(list);
      list = this.waiting(exclude);
    }

    const hold = this.holding(list);
    list.forEach((p, i) => send(p.ws, {
      type: 'queue', count: list.length, size: ROOM_SIZE, position: i + 1,
      busy: !!st.busy || hold, deciding: !st.busy && hold, champ: !!p.a.champ,
    }));

    const next = st.busy ? st.busy.until
      : hold ? st.holdUntil
      : list.length >= 2 ? waitedSince(list[1]) + LOBBY_WAIT_MS
      : null;
    if (next == null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async alarm(){ await this.update(); }

  // called by the Room over RPC when its game ends; players = everyone still in it
  async gameOver(room, players){
    const queued = this.waiting().length;
    if (this.st.busy?.room === room){
      this.st.busy = null;
      this.st.reserved = players.map(p => ({ token: p.token, name: p.name, champ: !!p.champ }));
      this.st.holdUntil = Date.now() + STAY_MS;
      await this.save();
    }
    await this.update();
    return { queued };
  }

  // called by the Room when a player from the last game leaves instead of staying on
  async decline(token){
    const before = this.st.reserved.length;
    this.st.reserved = this.st.reserved.filter(r => r.token !== token);
    if (this.st.reserved.length !== before){ await this.save(); await this.update(); }
  }

  async startMatch(group){
    // mark synchronously, before any await, so concurrent events can't match them twice
    for (const p of group) p.ws.serializeAttachment({ ...p.a, matched: true });

    const id = this.env.ROOM.newUniqueId();
    this.st.busy = { room: id.toString(), until: Date.now() + MAX_GAME_MS };   // claim the slot before awaiting
    await this.save();
    try {
      await this.env.ROOM.get(id).init(
        group.map(p => ({ pid: p.a.pid, token: p.a.token, name: p.a.name, champ: p.a.champ })),
        randomSetup(),
      );
    } catch (err){
      for (const p of group){ send(p.ws, { type: 'error', msg: 'could not create room' }); try { p.ws.close(1011, 'room error'); } catch {} }
      this.st.busy = null;
      await this.save();
      return;
    }
    for (const p of group){
      send(p.ws, { type: 'matched', room: id.toString(), token: p.a.token });
      try { p.ws.close(1000, 'matched'); } catch {}
    }
  }

  async webSocketMessage(){}   // clients don't send anything to the lobby

  async webSocketClose(ws){
    try { ws.close(1000, 'bye'); } catch {}
    await this.update(ws);
  }

  async webSocketError(ws){ await this.webSocketClose(ws); }
}

// ---------------------------------------------------------------------------
// Room: one instance per match. All state lives in storage + alarms so the object
// can hibernate between events (no setTimeout).
//
// Phases: connecting -> (aim -> reveal) x4 -> done
// ---------------------------------------------------------------------------
export class Room extends DurableObject {
  constructor(ctx, env){
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.s = await ctx.storage.get('s'); });
  }

  // called by the Lobby over RPC
  async init(players, setup){
    this.s = {
      players: players.map(p => ({ ...p, throws: [], status: 'active', connected: false })),
      gMul: setup.gMul, gapFrac: setup.gapFrac,
      round: 0, phase: 'connecting', deadline: Date.now() + CONNECT_MS,
      jumps: {}, results: null, winners: null,
    };
    await this.commit();
  }

  async fetch(req){
    const token = new URL(req.url).searchParams.get('token');
    const [client, server] = Object.values(new WebSocketPair());
    const p = this.s?.players.find(q => q.token === token);

    if (!p || p.connected || p.status !== 'active' || this.s.phase === 'done'){
      server.accept();
      send(server, { type: 'error', msg: 'could not join that room' });
      server.close(1008, 'rejected');
      return new Response(null, { status: 101, webSocket: client });
    }

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ pid: p.pid });
    p.connected = true;
    this.check();
    await this.commit();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw){
    if (!this.s) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const { pid } = ws.deserializeAttachment() || {};
    const p = this.player(pid);
    if (m?.type !== 'jump' || !p || p.status !== 'active' || this.s.phase !== 'aim' || pid in this.s.jumps) return;
    const charge = Number(m.charge);
    if (!Number.isFinite(charge)) return;

    this.s.jumps[pid] = heightRatio(charge, this.s.gMul, this.s.gapFrac);
    this.check();
    await this.commit();
  }

  async webSocketClose(ws){
    try { ws.close(1000, 'bye'); } catch {}
    if (!this.s) return;
    const p = this.player(ws.deserializeAttachment()?.pid);
    if (!p) return;
    p.connected = false;
    if (p.status === 'active' && this.s.phase !== 'done') p.status = 'left';
    // leaving the results screen without staying on frees their reserved spot right away
    // (players who stayed on already used their spot, so the lobby ignores this for them)
    if (this.s.phase === 'done' && this.s.reported){
      try { await this.lobby().decline(p.token); } catch {}
    }
    this.check();
    await this.commit();
  }

  async webSocketError(ws){ await this.webSocketClose(ws); }

  async alarm(){
    const s = this.s;
    if (!s) return;
    if (Date.now() < s.deadline - 50){ await this.ctx.storage.setAlarm(s.deadline); return; }

    if (s.phase === 'connecting'){
      for (const p of this.active()) if (!p.connected) p.status = 'booted';
      this.next();
    } else if (s.phase === 'aim'){
      this.resolve();
    } else if (s.phase === 'reveal'){
      this.next();
    } else if (s.phase === 'done'){
      for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'room closed'); } catch {}
      await this.ctx.storage.deleteAll();
      this.s = null;
      return;
    }
    await this.commit();
  }

  // ---- game logic ----
  player(pid){ return this.s.players.find(p => p.pid === pid); }
  active(){ return this.s.players.filter(p => p.status === 'active'); }

  // advance early when nobody is left to wait for
  check(){
    const s = this.s, act = this.active();
    if (s.phase === 'connecting' && act.every(p => p.connected)) this.next();
    else if (s.phase === 'aim' && act.every(p => p.pid in s.jumps)) this.resolve();
  }

  next(){
    if (this.s.round >= THROWS || this.active().length === 0) this.finish();
    else {
      const s = this.s;
      s.round++; s.phase = 'aim'; s.jumps = {}; s.results = null;
      s.deadline = Date.now() + JUMP_MS;
    }
  }

  resolve(){
    const s = this.s;
    s.results = {};
    for (const p of this.active()){
      if (!(p.pid in s.jumps)){
        p.status = 'booted';
        s.results[p.pid] = { booted: true };
        for (const ws of this.sockets(p.pid)){
          send(ws, { type: 'booted', msg: "you were booted for not jumping within 10 seconds" });
          try { ws.close(1000, 'booted'); } catch {}
        }
        continue;
      }
      const ratio = s.jumps[p.pid];
      if (crashed(ratio)){
        p.status = 'crashed'; p.throws = [];          // ceiling hit wipes your score
        s.results[p.pid] = { ratio, crashed: true };
      } else {
        p.throws.push(toPct(ratio));
        s.results[p.pid] = { ratio };
      }
    }
    s.phase = 'reveal';
    s.deadline = Date.now() + REVEAL_MS;
  }

  finish(){
    const s = this.s;
    s.phase = 'done';
    s.deadline = Date.now() + CLEANUP_MS;
    const score = p => p.status === 'crashed' ? 0 : bestSum(p.throws);
    const contenders = s.players.filter(p => p.status === 'active' || p.status === 'crashed');
    const top = Math.max(0, ...contenders.map(score));
    s.winners = top > 0 ? contenders.filter(p => score(p) === top).map(p => p.pid) : [];
  }

  // ---- persistence + broadcast ----
  sockets(pid){
    return this.ctx.getWebSockets().filter(ws => ws.deserializeAttachment()?.pid === pid);
  }

  async commit(){
    await this.ctx.storage.put('s', this.s);
    await this.ctx.storage.setAlarm(this.s.deadline);
    this.broadcast();

    // free the game slot and reserve spots for everyone still here, so they can stay on
    if (this.s.phase === 'done' && !this.s.reported){
      const s = this.s;
      s.reported = true;
      s.stayUntil = Date.now() + STAY_MS;
      await this.ctx.storage.put('s', s);
      try {
        const stayers = s.players
          .filter(p => p.connected && (p.status === 'active' || p.status === 'crashed'))
          .map(p => ({ token: p.token, name: p.name, champ: s.winners.includes(p.pid) }));
        const r = await this.lobby().gameOver(this.ctx.id.toString(), stayers);
        s.queued = r?.queued ?? 0;
        await this.ctx.storage.put('s', s);
        this.broadcast();
      } catch (err){ console.error('could not notify lobby', err); }   // lobby falls back to MAX_GAME_MS
    }
  }

  lobby(){ return this.env.LOBBY.get(this.env.LOBBY.idFromName(LOBBY_NAME)); }

  broadcast(){
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()){
      const pid = ws.deserializeAttachment()?.pid;
      if (pid) send(ws, this.view(pid, now));
    }
  }

  view(you, now){
    const s = this.s;
    return {
      type: 'state', you,
      phase: s.phase, round: s.round, rounds: THROWS,
      gMul: s.gMul, gapFrac: s.gapFrac,
      remaining: Math.max(0, s.deadline - now),
      players: s.players.map(p => ({
        pid: p.pid, name: p.name, status: p.status, throws: p.throws, champ: !!p.champ,
        score: p.status === 'crashed' ? 0 : bestSum(p.throws),
        jumped: p.pid in s.jumps,
      })),
      // other players' jumps are only sent once everyone has jumped
      results: s.phase === 'reveal' || s.phase === 'done' ? s.results : null,
      winners: s.winners,
      // after the game: how many people were already waiting, and time left to choose stay on / leave
      queued: s.queued ?? null,
      stayRemaining: s.stayUntil ? Math.max(0, s.stayUntil - now) : null,
    };
  }
}
