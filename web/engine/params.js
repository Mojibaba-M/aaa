// Global, frozen parameters for the puzzle 140 hunt.
//
// EVERY CLIENT MUST USE IDENTICAL VALUES. The kangaroo only works because the walk is a
// deterministic function of position: two kangaroos that land on the same point follow
// the same path from then on and eventually report the same distinguished point. Change
// the jump table or the DP rule and your client's work becomes worthless to the pool.
//
// ---------------------------------------------------------------------------
// TUNING RECORD (measured, not guessed - see tools/README-tuning.md)
//
// Cost is reported as a multiple of sqrt(W), the theoretical floor. State of the art
// (RetiredCoder's RCKangaroo) reaches about 1.15. Textbook Pollard is about 2.
//
//   spacing = mean            <- first attempt, herd spread over N*mean
//     meanMul 0.125 -> 124.9      0.25 -> 67.5      0.5 -> 38.4
//     meanMul 0.75  ->  20.7      1.0  -> 14.5      2.0 ->  7.8
//
//   spacing = mean / N        <- corrected: herd spread equals one mean jump
//     meanMul 2 -> 3.8          8 -> 3.5          32 -> 2.9
//
// The dominant error was `spacing`, not the jump size: spreading the herd across N mean
// jumps instead of one scattered the kangaroos so far apart that their trails rarely
// overlapped. After the fix the result is only weakly sensitive to meanMul, which is a
// good sign for robustness - the pool does not fall apart when the live kangaroo count
// drifts away from KANGAROOS_GLOBAL.
//
// Remaining gap to SOTA (about 2.5x) is mostly the endomorphism/symmetry trick, which
// halves the search space by treating a point and its negation as one. That is a v2 item:
// it needs careful cycle handling and is easy to get subtly wrong.
// ---------------------------------------------------------------------------

export const PUZZLE = 140;

// The target. Public key has been on chain since 2017, when the creator spent 1000 sat
// from the address; that spend is what exposed it and what makes kangaroo possible here.
export const TARGET_PUBKEY =
  '031f6a332d3c5c4f2de2378c012f429cd109ba07d69690c6c701b6bb87860d6640';
export const TARGET_ADDRESS = '1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo';

// Interval: puzzle n has its key in [2^(n-1), 2^n).
export const A = 1n << 139n;               // interval start
export const W = 1n << 139n;               // interval width
// floor(sqrt(W)) computed exactly. A hardcoded 2^69 is 1.41x low for W = 2^139, which
// silently shifted SPACING and MEAN_JUMP away from the tuned values.
function isqrt(n) { let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; }
export const SQRT_W = isqrt(W);            // = floor(2^69.5)

// Expected number of kangaroos alive across the whole pool. Only affects efficiency,
// never correctness: if the real count is far off, the pool just runs a bit slower.
export const KANGAROOS_GLOBAL = 1n << 18n;

// spacing = sqrt(W)/4 falls out of the tuning above and is independent of the pool size.
export const SPACING = SQRT_W / 4n;
export const MEAN_JUMP = KANGAROOS_GLOBAL * SPACING;

// A point is distinguished when the low DP_BITS bits of x are zero.
//
// This is the one parameter that must track the pool's real speed, and it is a runtime
// value the server hands out - NOT part of the config fingerprint. Mixing thresholds
// across clients is safe: a point with 32 zero bits also has 26, so a client reporting at
// 26 reports a superset of what a client at 32 reports. Two merged kangaroos still both
// report the first point that clears the HIGHER of their two thresholds, so the collision
// is still caught. Only efficiency changes, never correctness.
//
// Why 26 and not 32: a browser on the CPU engine does about 46k jumps/s, so at 32 bits it
// would surface one point every 26 HOURS - the site would look dead and no one would leave
// a tab open. At 26 bits it is roughly 24 minutes on CPU and about a second on a GPU.
//
// Raise this when DP inflow passes ~1M/day, which is the point where D1's free 5 GB starts
// to look finite. Raising it never invalidates points already collected.
export const DP_BITS = 26;

// Kangaroos per client. Large enough that one batched modular inverse is amortised to
// nothing, small enough that herd setup stays about a second in plain JavaScript.
export const HERD_SIZE = 1024;

export const JUMP_SEED = 'puzzle140.com/jumptable/v1';

// Sanity: HERD_SIZE must be even so the herd splits evenly into tame and wild.
if (HERD_SIZE % 2 !== 0) throw new Error('HERD_SIZE must be even');

export const CONFIG_FINGERPRINT =
  `p${PUZZLE}|h${HERD_SIZE}|sp${SPACING}|mj${MEAN_JUMP}|${JUMP_SEED}`;
