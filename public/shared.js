// Game rules + physics shared by the browser client and the Cloudflare Worker.
// Physics is screen-independent: a jump is described by its height as a fraction of
// the max safe height (1.0 = ball touches the ceiling, >= 1.0 = crash).

export const THROWS = 4;            // throws per game
export const COUNT = 3;             // best N throws count
export const CHARGE_TIME = 1.5;     // seconds to full charge
export const ROOM_SIZE = 4;         // max players; only one multiplayer game runs at a time
export const JUMP_MS = 10_000;      // time each player has to jump per round
export const LOBBY_WAIT_MS = 20_000;// start with fewer players after this long (min 2)
export const REVEAL_MS = 4_000;     // time to show everyone's jumps before next round
export const STAY_MS = 15_000;      // after a game: time players have to choose stay on / leave

export const G_MIN = 1.0, G_MAX = 3.2;      // gravity, screen-heights per second^2
export const GAP_MIN = 0.35, GAP_MAX = 0.9; // ceiling distance, fraction of usable height

export function randomSetup(){
  return {
    gMul: G_MIN + Math.random() * (G_MAX - G_MIN),
    gapFrac: GAP_MIN + Math.random() * (GAP_MAX - GAP_MIN),
  };
}

// Charge (0..1) -> jump height as a fraction of the safe height.
// Charge sets launch speed, so height ~ charge^2 / gravity. A full charge overshoots
// the ceiling even in the strongest-gravity, highest-ceiling setup.
export function heightRatio(charge, gMul, gapFrac){
  const c = Math.min(1, Math.max(0.05, Number(charge) || 0));
  return c * c * 1.25 * G_MAX * GAP_MAX / (gMul * gapFrac);
}

export const round1 = n => Math.round(n * 10) / 10;
export const toPct = ratio => round1(ratio * 100);
export const crashed = ratio => ratio >= 1;

const best = throws => [...throws].sort((a, b) => b - a).slice(0, COUNT);
export const bestSum = throws => round1(best(throws).reduce((a, b) => a + b, 0));
export const bestAvg = throws => round1(bestSum(throws) / COUNT);
