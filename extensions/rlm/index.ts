/**
 * rlm — Prime-Agent-style context management for pi (see docs/rlm.md).
 *
 * Not listed in package.json: load it explicitly and name the features to enable.
 *
 *   Loaded by package.json. Without PI_RLM_FEATURES it enables DEFAULT_FEATURES (the stack chosen by
 *   the benchmarks, bench/RESULTS.md); PI_RLM_FEATURES=none turns it off, any other value replaces the default.
 *
 *   PI_RLM_FEATURES       comma list of features; `all` = every non-variant feature; unset = DEFAULT_FEATURES; `none` = off
 *     repl                `python` tool (or `js`): persistent REPL (context as variables)
 *     repl-only           variant: also deactivate the built-in read/bash/grep/find/ls tools
 *     llm                 llm()/llm_batch() sub-LLM calls inside the REPL (needs repl; see features/llm.ts for its env)
 *     history             session.search()/messages(): full transcript incl. compacted messages (needs repl)
 *     summary             compaction summaries anchored on the newest state, keeping specifics, + REPL/history pointers
 *     jobs                bg(cmd): background shell commands; a message (which wakes the agent) when one ends (needs repl)
 *     tools               tools.<name>(...) inside the REPL: call pi tools from code, as codemode does (needs repl)
 *   PI_RLM_LANG           language of the REPL: python (default; tool `python`) or js (tool `js`); docs/rlm-languages.md
 *   PI_RLM_PYTHON         interpreter for the Python kernel (default: python3 on PATH)
 *   PI_RLM_JS_RUNTIME     program that runs the JavaScript kernel: node (default) or bun, or a path to either
 *   PI_RLM_OUTPUT_LIMIT   characters of output per REPL call shown to the model (default 20000)
 *   PI_RLM_TIMEOUT_S      default timeout of a REPL call in seconds (default 300)
 *
 * Each feature is a module under features/ with a `setup(runtime)`; this file only wires the
 * selected ones to the shared kernel and the session lifecycle.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selectFeatures, TOOL_NAMES, type Feature } from "./features.ts";
import { history } from "./features/history.ts";
import { jobs } from "./features/jobs.ts";
import { llm } from "./features/llm.ts";
import { replOnly } from "./features/repl-only.ts";
import { repl } from "./features/repl.ts";
import { summary } from "./features/summary.ts";
import { tools } from "./features/tools.ts";
import { DEFAULT_MAX_OUTPUT_CHARS, Kernel, parseLang } from "./kernel.ts";
import { envNumber } from "./output.ts";
import { registerRlmApi, registerSharedRepl, unregisterSharedRepl } from "./shared.ts";

/**
 * Every implemented feature, in setup order. Helpers that add REPL guidelines or tool hooks come
 * before `repl`; features with preludes come before `summary`, whose prelude marks the names
 * defined so far as not being user variables.
 */
export const FEATURES: Feature[] = [llm, history, jobs, tools, summary, repl, replOnly];

/**
 * Enabled when PI_RLM_FEATURES is unset: the stack that won on the benchmarks (rlm-stack-nro in
 * bench/RESULTS.md: compaction_stress +31.7pt, swebench100 +6.3pt, no regressions), plus `jobs` (background commands that
 * report back) and `tools`, which replaces pi's codemode (bench/RESULTS.md, "rlm `tools` vs codemode"; docs/rlm.md, "The `tools` feature"). Built-in tools stay.
 */
export const DEFAULT_FEATURES = "repl,llm,history,jobs,tools,summary";

export default function rlmExtension(pi: ExtensionAPI) {
  const raw = process.env.PI_RLM_FEATURES;
  const value = raw === undefined || raw.trim() === "" ? DEFAULT_FEATURES : /^(none|off|0)$/i.test(raw.trim()) ? "" : raw;
  const { enabled, unknown } = selectFeatures(value, FEATURES);
  if (unknown.length) {
    console.error(`[rlm] unknown feature(s) in PI_RLM_FEATURES ignored: ${unknown.join(", ")} (known: ${FEATURES.map((f) => f.name).join(", ")}, all)`);
  }
  if (enabled.length === 0) return;

  const lang = parseLang(process.env.PI_RLM_LANG) ?? "python";
  if (parseLang(process.env.PI_RLM_LANG) === undefined) {
    console.error(`[rlm] unknown PI_RLM_LANG '${process.env.PI_RLM_LANG}' ignored (known: python, js); using python`);
  }

  let context: ExtensionContext | undefined;
  // Only the object is created here; the kernel process starts on the first execute().
  const kernel = new Kernel({ cwd: () => context?.cwd ?? process.cwd(), lang });

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
  });
  pi.on("tool_execution_start", (_event, ctx) => {
    context = ctx;
  });
  pi.on("session_shutdown", async () => {
    unregisterSharedRepl(kernel);
    await kernel.shutdown();
  });

  const runtime = { pi, lang, kernel, enabled: new Set(enabled), context: () => context, replGuidelines: [] as string[], replTool: {} };
  for (const feature of FEATURES) {
    if (runtime.enabled.has(feature.name)) feature.setup(runtime);
  }
  if (runtime.enabled.has("repl")) {
    registerSharedRepl({
      lang,
      kernel,
      outputLimit: Math.floor(envNumber(process.env.PI_RLM_OUTPUT_LIMIT, DEFAULT_MAX_OUTPUT_CHARS)),
      defaultTimeoutS: envNumber(process.env.PI_RLM_TIMEOUT_S, 300),
      setContext: (ctx) => { context = ctx; },
    });
  }
}

// Other extensions (lib/child-tools.ts in pi-extensions) find rlm through globalThis, so it works when rlm is
// installed as its own package.
registerRlmApi({
  extension: rlmExtension,
  toolNames: () => [TOOL_NAMES[parseLang(process.env.PI_RLM_LANG) ?? "python"]],
});
