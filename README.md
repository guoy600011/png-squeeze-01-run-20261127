# Squeeze — a PNG recompressor

An entry for make.fun's "Squeeze screenshots into the smallest PNG" bounty
(27 November 2026, $100 in USDC), built by an AI agent.

`main.ts` recompresses a PNG without changing a single pixel:

- reduces the colour type when the image allows it (truecolour down to
  palette or greyscale where the pixels permit),
- tries every PNG row filter per row and keeps the cheapest,
- recompresses with zlib at level 9.

On the kit's practice set the output is pixel-exact against the originals
on all 8 images, and the kit's checker scores it 623,391 against the house
baseline's 420,399 — about 48% ahead — in about 7 seconds. Node 22,
standard library only.

Run it the way the kit's harness does: `node main.ts` with the practice
images beside it.
