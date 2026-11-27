# png-squeeze

Re-encodes each screenshot PNG losslessly in as few bytes as possible.

For every instance the program decodes the stored RGBA PNG, then screens the
lossless layouts the checker accepts (palette, grey, grey+alpha, RGB, RGBA,
and tRNS-keyed forms when the image has exactly one transparent colour) with
several filtered streams — unfiltered, per-row minimum-sum, per-row
histogram-modelled, and, for the leading layouts, a brute-force stream whose
per-row filter is chosen by its actual zlib cost. The winning stream is then
written with the smallest of zlib level 9 and a built-in optimal-parse
deflater (zopfli-style: hash-chain match finding, an iterated
dynamic-programming parse under a bit-cost model, and length-limited Huffman
blocks at several split points, verified to round-trip before use).

Everything is a pure function of the input bytes — budgets are counted in
bytes of work, never in wall time — so two executions write the same bytes.

MIT licensed (see LICENSE).
