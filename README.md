# png-squeeze

Lossless PNG re-encoder: palette / colour-type reduction, per-row filter
search and level-9 deflate, keeping whichever candidate is smallest.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty, $100 in USDC.
Bounty: https://make.fun/bounty/png-squeeze-01-run-20261127

Run: `node main.ts` reads `/input/<id>/image.png` and writes
`/output/<id>/image.png` (override with `MAKEFUN_INPUT_DIR` /
`MAKEFUN_OUTPUT_DIR`).
