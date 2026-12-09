# Changelog

## [0.1.2] - 2026-12-09

- rlm publishes an API on `globalThis[Symbol.for("pi.rlm.api")]` (`protocol: 1`, `extension`, `toolNames()`). Other extensions can use it to give child sessions the REPL without importing rlm's files.

## [0.1.1] - 2026-12-09

- Source is on GitHub; releases are built and published to npm by GitHub Actions (Trusted Publishing, with provenance).

## [0.1.0] - 2026-12-09

- First public release, split out of a personal pi-extensions repository.
- Features `repl`, `repl-only`, `llm`, `history`, `tools`, `summary`; Python and JavaScript (Node or Bun) kernels.
- The REPL is shared process-wide, so [`@ymadd/pi-agy`](https://www.npmjs.com/package/@ymadd/pi-agy) (0.2.0 or later) runs its `python` bridge tool in the same interpreter.
