// Game rules + physics shared by the browser client and the Cloudflare Worker.
// Physics is screen-independent: a jump is described by its height as a fraction of
// the max safe height (1.0 = ball touches the ceiling, >= 1.0 = crash).

export const THROWS = 4;            // throws per game
export const COUNT = 3;             // best N throws count
export const CHARGE_TIME = 3;       // seconds to full charge
export const ROOM_SIZE = 4;         // max players; only one multiplayer game runs at a time
export const JUMP_MS = 10_000;      // time each player has to jump per round
export const LOBBY_WAIT_MS = 20_000;// start with fewer players after this long (min 2)
export const REVEAL_MS = 4_000;     // time to show everyone's jumps before next round
export const STAY_MS = 15_000;      // after a game: time players have to choose stay on / leave

export const G_MIN = 1.0, G_MAX = 3.2;      // gravity, screen-heights per second^2
export const GAP_MIN = 0.35, GAP_MAX = 0.9; // ceiling distance, fraction of usable height
export const TOUCH_MIN = 0.5, TOUCH_MAX = 2.9; // seconds of holding that reach the ceiling, per game

// Charge sets launch energy, so height ~ charge / gravity. Tuned so a full charge
// would just reach the ceiling in the strongest-gravity, highest-ceiling setup.
const ENERGY = G_MAX * GAP_MAX;

// Each game picks how long a hold reaches the ceiling (evenly spread from TOUCH_MIN to
// TOUCH_MAX), then a ceiling height and gravity that give exactly that. A full charge
// always overshoots, since TOUCH_MAX < CHARGE_TIME.
export function randomSetup(){
  const touch = TOUCH_MIN + Math.random() * (TOUCH_MAX - TOUCH_MIN);
  const product = (touch / CHARGE_TIME) * ENERGY;          // gMul * gapFrac that gives it
  const lo = Math.max(GAP_MIN, product / G_MAX), hi = Math.min(GAP_MAX, product / G_MIN);
  const gapFrac = lo + Math.random() * (hi - lo);
  return { gMul: product / gapFrac, gapFrac };
}

// Charge (0..1) -> jump height as a fraction of the safe height (1 = touches the ceiling).
export function heightRatio(charge, gMul, gapFrac){
  const c = Math.min(1, Math.max(0.01, Number(charge) || 0));
  return c * ENERGY / (gMul * gapFrac);
}

export const round1 = n => Math.round(n * 10) / 10;
export const toPct = ratio => round1(ratio * 100);
export const crashed = ratio => ratio >= 1;

const best = throws => [...throws].sort((a, b) => b - a).slice(0, COUNT);
export const bestSum = throws => round1(best(throws).reduce((a, b) => a + b, 0));
export const bestAvg = throws => round1(bestSum(throws) / COUNT);
