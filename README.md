# Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/dayromadhon/makefun-png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/dayromadhon/makefun-png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) bounty on make.fun: one program, `main.ts`, that rewrites each 1280×720 screenshot as the smallest lossless PNG it can, within 60 seconds for a set of 8.

## How it works

`main.ts` (Node 22, standard library only, no network, fully deterministic) does, per screenshot:

1. **Decode** the input PNG to RGBA with its own decoder (bit depth 8, colour types 0, 2, 3, 4, 6).
2. **Analyse** the image: opaque or not, grey or not, and its distinct colours (up to 256).
3. **Try the lossless forms** the checker accepts: a palette (colour type 3, entries ordered by count and by luminance, transparent entries first) when the image has at most 256 colours; grey (0) / grey+alpha (4) / RGB (2) / RGBA (6) otherwise, with a tRNS key when the image has exactly one fully-transparent value and no other partial alpha.
4. **Try the filters** for each form — every row one fixed filter, and per-row minimum-sum, fewest-distinct-pairs, and brute-force (each trial row scored by a real deflate against the preceding 32 KiB) — all five trial rows computed once per row and shared across choices. Candidates are ranked by a cheap level-1 deflate, the best three re-weighed at level 6.
5. **Compress the winner as hard as it can**: zlib level 9 (default and filtered strategies), plus its own optimal-parse deflate in the manner of zopfli — hash-chain match finding, dynamic-programming cheapest path over literals and matches, length-limited Huffman codes built by package-merge, iterated over three passes, emitted fixed or dynamic per 512 KiB block, whichever is smaller. The optimal stream is kept only when it is smaller than zlib's *and* inflates back to exactly the input; any failure falls back to zlib.

## Results on the practice set

| instance | theme | form | bytes | points |
|----------|-------|------|------:|------:|
| i001 | flat | palette | 12,351 | 726 |
| i002 | rich | RGB, brute-force filters | 50,247 | 725 |
| i003 | alpha | RGBA, brute-force filters | 98,691 | 724 |
| i004 | grey | grey, brute-force filters | 100,848 | 725 |
| i005 | flat | palette | 16,552 | 742 |
| i006 | rich | RGB, fewest-pairs filters | 170,867 | 719 |
| i007 | alpha | RGBA | 60,647 | 704 |
| i008 | grey | grey, brute-force filters | 24,373 | 727 |

Practice-set score **723,927** (house baseline fixed-paeth 1.0.0: 420,399). Every output decodes losslessly (byte-identical pixels, including fully transparent pixels' colours), two executions write identical bytes, and the set finishes in ~37 s of CPU on one core, inside the 60 s wall.

## Layout

- `main.ts` — the whole entry: PNG codec, analysis, forms, filter search, optimal-parse deflate.
- `LICENSE` — MIT.
- `.makefun/owner.json` — the claim file naming the entry's Solana wallet.

<sub>Entered on [make.fun](https://make.fun/?ref=sf3mmt2f&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
