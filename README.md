# gravitas

Hold space to charge, release to jump. Get as close to the ceiling as you can without touching it.

- **Practice**: single player, 4 throws, score is the average of your best 3 (as % of the gap to the ceiling).
- **Play**: one game at a time, up to 4 players; everyone else waits in line. A game starts with 4, or with
  2+ once the second person in line has waited 20s. Everyone jumps each round, then everyone's jumps are shown.
  10 seconds to jump or you're booted. Hitting the ceiling wipes your score. 4 rounds, best 3 summed, highest wins.
- **After a game**: the winner (or tied winners) stays on automatically, at the front of the line. Everyone
  else gets 15s to choose **stay on** (go after anyone already waiting) or **leave**. If there are free seats,
  the next game starts as soon as everyone has decided, with no extra wait.

## Layout

```
public/index.html   game client (canvas + menu)
public/shared.js    rules + physics, used by client and server
src/index.js        Cloudflare Worker: Lobby + Room Durable Objects
wrangler.jsonc      Cloudflare config
```

## Deploy (Cloudflare, free plan)

1. Push this repo to GitHub.
2. Cloudflare dashboard → **Workers & Pages** → **Create** → **Import a repository** → pick the repo.
3. Keep the defaults (deploy command `npx wrangler deploy`). The Worker name must be `gravitas` to match `wrangler.jsonc`.
4. Every push to the main branch redeploys.

Or from your machine: `npm install && npx wrangler login && npx wrangler deploy`.

## Local dev

```
npm install
npm run dev:local     # http://localhost:8787
```

`dev:local` is a small Node server (`dev/server.mjs`) that serves `public/` and runs `src/index.js` with an
in-memory stand-in for Durable Objects. Use it where `npm run dev` (real Cloudflare runtime, `wrangler dev`)
won't run, e.g. macOS below 13.5.

To test multiplayer, open 2+ browser windows side by side and press **play** in each. With fewer than 4
players a game starts after 20 seconds. Open a 5th window to see the line. Click into a window before holding space.
