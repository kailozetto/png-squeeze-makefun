# png-squeeze

Re-encodes each screenshot PNG losslessly in as few bytes as possible,
quickly enough to finish well inside the sandbox's limits.

For every instance the program decodes the stored RGBA PNG, then screens
the lossless layouts the checker accepts (palette, grey, grey+alpha, RGB,
RGBA, and tRNS-keyed forms when the image has exactly one transparent
colour) with several filtered streams — unfiltered, per-row minimum-sum,
per-row histogram-modelled, and, for the leading layouts, a brute-force
stream whose per-row filter is chosen by its actual zlib cost. The winning
stream is then written with the smallest of zlib level 9 and a built-in
optimal-parse deflater (hash-chain match finding, an iterated
dynamic-programming parse under a bit-cost model, and length-limited
Huffman blocks at several split points, verified to round-trip before
use). The parse prices each match length at the cheapest distance that
actually achieves it — the longest match's distance, or the nearer
distance of the closest match of at least eight, or of at least three,
bytes — which is where a single-distance parse systematically overpays.

Two properties are engineered in, because the sandbox gives the program
one CPU, 512 MB and 60 seconds for the whole set:

- **Bounded work, budgeted in bytes.** The deflater's costliest knobs are
  tiered by stream size alone: hash chains are capped with early cutoffs
  for long matches, and the dynamic-programming parse prices only a
  pruned set of candidate lengths (the smallest, both ends of each length
  band, and the longest). An instance's allowance therefore depends only
  on its own bytes — never on the clock, and never on what other
  instances consumed — and both executions of an entry choose identically.
- **Bounded memory.** Each instance is squeezed by a short-lived worker
  process (this same file, re-run per instance), so the resident peak is
  one instance's working set and all of it is returned to the OS when the
  worker exits; if a worker cannot be spawned, the instance is squeezed
  in-process instead, writing the same bytes. Inside an instance, only
  the winning stream survives the screen (the runners-up are finalised on
  the spot and only their PNG bytes are kept), the layouts' pixel rows
  are blanked once the streams are built, and the parse's working arrays
  live in a reused scratch pool.

Everything is a pure function of the input bytes, so two executions
write the same bytes.

MIT licensed (see LICENSE).
