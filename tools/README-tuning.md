# Tuning record

Everything here was measured with `tools/sweep*.mjs` against real solves on small
intervals, not taken from a paper. Cost is quoted as a multiple of sqrt(W), the floor.
For reference: RetiredCoder's RCKangaroo reaches ~1.15, textbook Pollard ~2.

## The bug that mattered: `spacing`

First implementation used `spacing = mean jump`, spreading a herd of N kangaroos across
`N * mean`. Their trails almost never overlapped.

| meanMul | spacing = mean | spacing = mean/N |
|--------:|---------------:|-----------------:|
|   0.125 |          124.9 |                — |
|   0.25  |           67.5 |                — |
|   0.5   |           38.4 |                — |
|   0.75  |           20.7 |                — |
|   1.0   |           14.5 |                — |
|   2.0   |            7.8 |              3.8 |
|   8.0   |              — |              3.5 |
|  32.0   |              — |              2.9 |

Fixing spacing moved the constant from ~20-125x down to ~3x. After the fix the result is
only weakly sensitive to the jump size, which is what you want: the pool does not degrade
when the live kangaroo count drifts away from `KANGAROOS_GLOBAL`.

Derivation that matches the data: with N kangaroos each doing j jumps of mean m, the herd
must span the interval (j*m >~ W) and the birthday condition needs (N*j)^2/W ~ 1. Solving
both gives spacing = sqrt(W)/4, independent of N. That is what `params.js` uses.

## Remaining gap to state of the art

~2.5x, almost all of it the endomorphism/symmetry trick, which folds a point and its
negation into one and halves the space. It is a v2 item because it needs careful cycle
handling and is easy to get subtly wrong in a way that silently produces no collisions.

## Reproducing

    node tools/test-field.mjs      # 50,445 differential checks vs BigInt
    node tools/test-ec.mjs         # group law, batch inversion, puzzle 140 pubkey
    node tools/test-kangaroo.mjs   # real solves, 22/26/30-bit intervals, multi-client
    node worker/test-claim.mjs     # claim transaction construction
    node tools/smoke.mjs           # loads the real site in Chromium and runs the engine
