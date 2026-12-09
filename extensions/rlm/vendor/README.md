# Vendored code

| File | Source | License |
|---|---|---|
| `acorn.mjs` | [acorn](https://github.com/acornjs/acorn) 8.19.0, `dist/acorn.mjs`, unmodified | MIT (`acorn.LICENSE`) |

`kernel.mjs` uses acorn to parse each cell (top-level declarations become globals, the trailing
expression is displayed). It is vendored so that the kernel has no install step and runs the same
under Node and Bun.
