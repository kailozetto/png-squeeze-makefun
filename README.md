# png-squeeze

Re-encodes each screenshot PNG losslessly in as few bytes as possible,
quickly enough to finish well inside the sandbox's limits.

## v5 (this version)

v4 scored higher than v3 (728,892 vs 718,418 locally) but was rejected:
the grader's single CPU timed it out. v5 keeps v4's distance-banded
parse — each candidate length priced at the cheapest distance that
actually achieves it — and trims the two knobs whose marginal bytes
were small against their cost:

- Cost-model iterations: 6/5/4 by stream size -> 3/3/2.
- Block-split search: small streams 6 splits -> [0, 128 KiB, 512 KiB],
  large streams 4 splits -> [0, 256 KiB].

Measured on the official grade-local (process driver, practice set):

- **Score 726,420** (v3: 718,418, v4: 728,892), 8/8 answered, passed,
  L1 regrade reproduced byte for byte.
- taskset -c 0 (1 CPU) full-set wall: **29.2 s** in a fast window;
  in a slow window 55.3-57.3 s, faster than v3's 58.8-59.0 s measured
  in the same window (v4: 74 s). Peak child RSS **300-321 MB**
  (limit 512 MB).
- A further cut to splits [0, 512 KiB] / [0] was measured at
  721,125 (-5,295 for ~3% time) and rejected: the 256 KiB split on
  large streams buys real bytes.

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
