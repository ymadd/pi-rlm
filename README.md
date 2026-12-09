# pi-rlm

A persistent REPL for [pi](https://pi.dev), with the context management of [Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent).

The idea is *context as a variable*. The model works in a persistent Python REPL. It keeps file contents, search results and command output in variables, and prints only the slices or summaries it needs. The data stays out of the context window, and because it lives in a process, it survives compaction.

On top of the REPL, pi-rlm adds:

- `bg(cmd)`: run a command in the background; when it ends, a message wakes the agent
- `llm()` / `llm_batch()`: sub-LLM calls from code
- `session.search()`: search the full transcript, including messages that compaction removed
- `tools.<name>()`: call any pi tool from code, including MCP tools
- Better compaction summaries

The REPL can also be JavaScript on Node or Bun.

## Requirements

- pi
- Node.js 22.18 or newer
- Python 3.9 or newer on `PATH` as `python3`, for the default Python REPL. The kernel uses the standard library only.
- macOS or Linux. The kernel uses process groups, SIGINT and extra pipe file descriptors.

## Install

pi-rlm is published on npm as [`@ymadd/pi-rlm`](https://www.npmjs.com/package/@ymadd/pi-rlm). Install it with pi, not with `npm install`. pi installs npm packages into its own directory and supplies the pi libraries the extension needs.

```bash
# Install for your user (written to ~/.pi/agent/settings.json)
pi install npm:@ymadd/pi-rlm

# Or pin a version
pi install npm:@ymadd/pi-rlm@0.1.3

# Or install for the current project only (written to .pi/settings.json)
pi install -l npm:@ymadd/pi-rlm
```

You can also add it to `settings.json` by hand:

```json
{
  "packages": ["npm:@ymadd/pi-rlm"]
}
```

To try it for one run without changing your settings:

```bash
pi -e npm:@ymadd/pi-rlm
```

Restart pi or run `/reload`. The model now has a `python` tool.

Update or remove it:

```bash
pi update --extensions
pi remove npm:@ymadd/pi-rlm
```

## Features

All features except the `repl-only` variant are on by default. `PI_RLM_FEATURES` picks a different set (comma-separated). `all` enables every feature that is not a variant, and `none` turns the extension off.

| Feature | What it adds |
|---|---|
| `repl` | The `python` tool: a persistent Python REPL with `bash()`, plus short guidance in the system prompt. With `PI_RLM_LANG=js` it is the `js` tool instead, a persistent Node.js REPL with `await bash()`. |
| `repl-only` | Variant; enables `repl`. Turns off the built-in `read`, `bash`, `grep`, `find` and `ls` tools, so the REPL is the main tool, as in Prime Agent. `edit` and `write` stay. |
| `llm` | `llm()`, `allm()`, `llm_batch()` and `allm_batch()` in Python, or `await llm()` / `await llmBatch()` in JavaScript. These are fresh, tool-less sub-LLM calls through pi's model registry. They are retried on transient errors, and at most 16 run at once. Their usage is added to the REPL call's usage. |
| `history` | `session.search(pattern)`, `session.messages(start, limit, role=...)` and `session.count()` over the active branch's full transcript. This includes messages that compaction removed (flag `compacted`) and each compaction summary in its place. |
| `jobs` | `bg(cmd)` runs a shell command in the background and returns at once; `await bg(cmd)` in JavaScript. When the command ends, pi-rlm posts a message into the conversation with its exit status and the last lines of its output. If the agent is idle, the message starts a new turn, so the agent picks up from the result. If the agent is busy, it gets the message at its next step. The agent starts long builds, test suites, benchmarks or servers and keeps working instead of waiting with `sleep`. `jobs()` lists jobs, and a job has `status`, `tail()`, `wait()` and `kill()`. Output goes to a log file. Running jobs stop when the pi session ends. |
| `tools` | Lets REPL code call pi tools: `tools.<name>(**args)`, `await atools.<name>(**args)`, `tools.call(name, args)`, `tools.list()`, `tools.search(query)`, `tools.describe(name)` and `tools.namespace(name)`. Calls go through pi's normal tool execution, so hooks and permission gates apply as they do for the model's own calls. Also adds `pi_models` (decision and image models), `show_image()` and `pi_store`. |
| `summary` | Takes over compaction but still uses pi's summarizer and cut point. It anchors the summary on the newest kept assistant text, tells the summarizer to keep specifics verbatim, and appends a "Recoverable state" section (REPL variables still defined, and a reminder of `session.search`). |

## Settings

| Variable | Meaning | Default |
|---|---|---|
| `PI_RLM_FEATURES` | Comma-separated feature names, `all` or `none` | `repl,llm,history,jobs,tools,summary` |
| `PI_RLM_LANG` | `python` (tool `python`) or `js` (tool `js`) | `python` |
| `PI_RLM_PYTHON` | Interpreter for the Python kernel | `python3` |
| `PI_RLM_JS_RUNTIME` | `node` (22 or later), `bun`, or a path to either | `node` |
| `PI_RLM_OUTPUT_LIMIT` | Characters of output per REPL call shown to the model | `20000` |
| `PI_RLM_TIMEOUT_S` | Default timeout of a REPL call in seconds | `300` |
| `PI_RLM_SUB_MODEL` | `provider/id` for `llm()` calls | the session model |
| `PI_RLM_SUB_THINKING` | Thinking level for `llm()` calls | off |
| `PI_RLM_LLM_CONCURRENCY` | Sub-LLM calls in flight at most | `16` |
| `PI_RLM_LLM_MAX_TOKENS` | Default output token cap of an `llm()` call | `8192` |
| `PI_RLM_TOOLS_MODE` | `only`: the declarations of the built-in tools move into the REPL tool's description, so the model reaches them from code. `on`: they stay declared. | `on` |
| `PI_RLM_TOOLS_INLINE_BUDGET` | Estimated tokens of tool declarations listed in the REPL tool's description | `3000` |
| `PI_RLM_TOOLS_RESULT_LIMIT` | Characters of a tool result returned to code. The rest goes to a temp file. | `4000000` |
| `PI_RLM_SUMMARY_MODEL` | `provider/id` for compaction summaries | the session model |
| `PI_RLM_JOBS_TAIL_LINES` | Output lines included in the message when a background job ends | `20` |

## How the REPL behaves

- **One persistent namespace.** In Python, top-level `await` works, and a trailing expression is displayed as in IPython (end the line with `;` to hide it). In JavaScript, top-level `const`, `let`, functions, classes and imports become globals.
- **Shell commands.** `bash(cmd, timeout=300)` runs a command in a fresh shell. It returns `.stdout`, `.stderr`, `.returncode`, `.timed_out`, `.ok` and `.output`. Its `repr` shows clipped output, while the variable keeps the full text.
- **Output limit.** Output over `PI_RLM_OUTPUT_LIMIT` is clipped to its head and tail. A note tells the model to keep data in variables and print slices.
- **Timeouts and aborts.** These interrupt the running cell (`KeyboardInterrupt`), and the namespace survives. If the kernel crashes, the next call starts a fresh one, and the model is told that its variables are gone.
- **Lifetime.** The kernel starts on the first call and stops with the pi session. Variables survive compaction, but not `/resume`, `/reload`, `/fork` or a pi restart. The model is told when that happens.

## Safety

REPL cells can do anything a shell can. pi-rlm does not gate cells itself. Nested `tools.<name>()` calls go through pi's tool hooks, so permission extensions that gate tool calls also gate those calls. If you rely on a permission gate for the built-in `bash` tool, add one that also understands `python` / `js` tool calls, or turn the REPL off with `PI_RLM_FEATURES=none`.

## Use with pi-agy

[`@ymadd/pi-agy`](https://www.npmjs.com/package/@ymadd/pi-agy) (Google Antigravity models in pi) gives agy a `python` tool through its MCP bridge. When pi-rlm is installed as well (with the default Python REPL), agy's `python` calls run in the same interpreter as the model's `python` tool. The two then share variables, imports and the `llm()` and `session.*` helpers. `tools.*` is not available to agy's cells, because they do not run inside a pi tool call. Without pi-rlm, pi-agy starts a private Python REPL for its bridge.

## For extension authors

Other extensions can use rlm without importing its files:

```ts
const rlm = (globalThis as any)[Symbol.for("pi.rlm.api")];
if (rlm?.protocol === 1) {
  rlm.extension;    // rlm's extension factory: pass it to a child session's resource loader to give the child the REPL
  rlm.toolNames();  // the tool names it registers, e.g. ["python"]
}
```

## Development

```bash
npm test          # node:test; needs python3 (and bun for the optional Bun test)
npm run build     # writes the npm package to dist/
```

To release, bump `version` in `package.json`, add a `CHANGELOG.md` entry, then push a tag `v<version>`. The `Publish` workflow tests, builds `dist/` and publishes it to npm through Trusted Publishing. Keep `SHARED_REPL_PROTOCOL` in `extensions/rlm/shared.ts` in step with pi-agy.

## License

MIT. Includes [acorn](https://github.com/acornjs/acorn) (MIT, `extensions/rlm/vendor/acorn.LICENSE`).
