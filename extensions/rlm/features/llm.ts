/**
 * Feature `llm`: sub-LLM calls from inside the REPL (the "recursive" part of an RLM).
 *
 * Python gets `llm(prompt)`, `await allm(prompt)`, `llm_batch(prompts)` and `await allm_batch(prompts)`;
 * JavaScript gets `await llm(prompt, options)` and `await llmBatch(prompts, options)`.
 * Each call is a fresh, tool-less completion that sees only the prompt it is given, so the model
 * can map a question over chunks of data that would never fit (or should not sit) in its own
 * context, then aggregate the answers in code.
 *
 * Calls run in the host through pi's model registry (configured providers and auth): one host
 * function, `llm`, serves both languages. Their usage is attached to the running cell, so the REPL
 * tool result reports the tokens they cost.
 *
 *   PI_RLM_SUB_MODEL         provider/id for sub-calls (default: the session's current model)
 *   PI_RLM_SUB_THINKING      thinking level for sub-calls (default: off)
 *   PI_RLM_LLM_CONCURRENCY   max sub-calls in flight per session (default 16)
 *   PI_RLM_LLM_MAX_TOKENS    default max output tokens per sub-call (default 8192)
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Feature, Lang, RlmRuntime } from "../features.ts";
import { envNumber } from "../output.ts";

const RETRIES = 4;

/** Directive prepended when an RLM sub-call targets an `agy/*` ACP model so agy runs in read-only plan mode without calling tools. */
export const AGY_TOOL_LESS_SYSTEM =
  "This run is read-only. This call is tool-less: answer directly from the prompt without calling tools, reading extra files, modifying files, or running commands.";

export function withAgyReadOnlySystem(model: { provider?: string; api?: string }, system?: string): string | undefined {
  if (model.provider !== "agy" && model.api !== "agy-acp") return system;
  return system ? `${AGY_TOOL_LESS_SYSTEM}\n\n${system}` : AGY_TOOL_LESS_SYSTEM;
}

/** Counting semaphore: limits concurrent sub-calls across all cells of the session. */
export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    }, { once: true });
  });
}

/** Errors worth retrying: rate limits, overload, transient network/server failures. */
export function isTransient(message: string): boolean {
  return /\b(429|500|502|503|504|529)\b|rate.?limit|overload|timeout|timed out|ECONNRESET|socket hang up|network|temporar/i.test(message);
}

const PYTHON_PRELUDE = String.raw`
import asyncio as _rlm_asyncio
from concurrent.futures import ThreadPoolExecutor as _RlmPool

def llm(prompt, *, system=None, model=None, max_tokens=None, thinking=None):
    """Ask a language model one question and return its text answer.

    A fresh call with no tools that sees ONLY 'prompt' (and 'system'): put the instructions,
    the data and the exact answer format into the prompt. Runs in the host; usage is reported.
    model: 'provider/id' (default: the session model); thinking: off|low|medium|high.
    """
    return host_call("llm", prompt=str(prompt), system=system, model=model, max_tokens=max_tokens, thinking=thinking)

async def allm(prompt, *, system=None, model=None, max_tokens=None, thinking=None):
    """Async llm(): await several at once with asyncio.gather."""
    return await ahost_call("llm", prompt=str(prompt), system=system, model=model, max_tokens=max_tokens, thinking=thinking)

def llm_batch(prompts, *, system=None, model=None, max_tokens=None, thinking=None, concurrency=16):
    """Run llm() over a list of prompts in parallel; returns the answers in the same order."""
    prompts = [str(p) for p in prompts]
    if not prompts:
        return []
    with _RlmPool(max_workers=max(1, min(int(concurrency), len(prompts)))) as pool:
        return list(pool.map(lambda p: llm(p, system=system, model=model, max_tokens=max_tokens, thinking=thinking), prompts))

async def allm_batch(prompts, *, system=None, model=None, max_tokens=None, thinking=None):
    """Async llm_batch()."""
    return list(await _rlm_asyncio.gather(*(allm(p, system=system, model=model, max_tokens=max_tokens, thinking=thinking) for p in prompts)))
`;

// No template literals in the JavaScript preludes: they are embedded in one here.
const JS_PRELUDE = String.raw`
/**
 * Ask a language model one question; resolves to its text answer.
 * A fresh call with no tools that sees ONLY 'prompt' (and options.system): put the instructions,
 * the data and the exact answer format into the prompt. Runs in the host; usage is reported.
 * options: { system, model: "provider/id" (default: the session model), maxTokens, thinking: off|low|medium|high }
 */
function llm(prompt, options) {
  return __rlm.awaitable("llm", __rlm.hostCall("llm", _rlmLlmParams(prompt, options)));
}

/** Run llm() over an array of prompts in parallel; resolves to the answers in the same order. */
function llmBatch(prompts, options) {
  const calls = Array.from(prompts, function (p) { return __rlm.hostCall("llm", _rlmLlmParams(p, options)); });
  return __rlm.awaitable("llmBatch", Promise.all(calls), ["length", "map", "forEach", "join"]);
}

function _rlmLlmParams(prompt, options) {
  const o = options || {};
  return { prompt: String(prompt), system: o.system, model: o.model, max_tokens: o.maxTokens ?? o.max_tokens, thinking: o.thinking };
}
`;

/** Source that defines the helpers in the REPL, per language. */
export const PRELUDES: Record<Lang, string> = { python: PYTHON_PRELUDE, js: JS_PRELUDE };

const PYTHON_GUIDELINES = [
  "Inside python, `llm(prompt)` asks a language model and returns its answer as a string, and `llm_batch(prompts)` runs many such calls in parallel (same order as the prompts). Each call is fresh and sees only the prompt you pass: include the instructions, the data, and the exact answer format.",
  "When an answer depends on understanding every item of a large input (classifying, labelling, extracting or judging hundreds or thousands of records, or a question about a document too long to read), do not estimate from a sample, from keywords, or from prior knowledge: process all of it with llm_batch. Split the data in python into chunks (e.g. 50-200 records or 10-30k characters each), ask every chunk the same precise question with a machine-parsable answer format (e.g. one `id: label` line per record), parse the answers in python and aggregate there (counts, comparisons, joins). This is cheap and fast: dozens of parallel calls finish in well under a minute. Check the parse (e.g. that every record got exactly one answer) before reporting.",
];

const JS_GUIDELINES = [
  "Inside js, `await llm(prompt)` asks a language model and resolves to its answer as a string, and `await llmBatch(prompts)` runs many such calls in parallel (answers in the same order as the prompts). Each call is fresh and sees only the prompt you pass: include the instructions, the data, and the exact answer format.",
  "When an answer depends on understanding every item of a large input (classifying, labelling, extracting or judging hundreds or thousands of records, or a question about a document too long to read), do not estimate from a sample, from keywords, or from prior knowledge: process all of it with llmBatch. Split the data in js into chunks (e.g. 50-200 records or 10-30k characters each), ask every chunk the same precise question with a machine-parsable answer format (e.g. one `id: label` line per record), parse the answers in js and aggregate there (counts, comparisons, joins). This is cheap and fast: dozens of parallel calls finish in well under a minute. Check the parse (e.g. that every record got exactly one answer) before reporting.",
];

/** Guideline bullets for the REPL tool, per language. */
export const GUIDELINES: Record<Lang, string[]> = { python: PYTHON_GUIDELINES, js: JS_GUIDELINES };

export const llm: Feature = {
  name: "llm",
  summary: "llm()/llm_batch() sub-LLM calls inside the REPL (js: await llm()/llmBatch())",
  requires: ["repl"],
  setup({ kernel, lang, context, replGuidelines }: RlmRuntime) {
    const semaphore = new Semaphore(Math.floor(envNumber(process.env.PI_RLM_LLM_CONCURRENCY, 16)));
    const defaultMaxTokens = Math.floor(envNumber(process.env.PI_RLM_LLM_MAX_TOKENS, 8192));
    replGuidelines.push(...GUIDELINES[lang]);
    kernel.addPrelude("llm", PRELUDES[lang]);

    kernel.registerHostFunction("llm", async (params, signal, call) => {
      const ctx = context();
      if (!ctx) throw new Error("llm(): no active pi session");
      const spec = (params.model as string | null | undefined) || process.env.PI_RLM_SUB_MODEL;
      let model: Model<Api> | undefined = ctx.model;
      if (spec) {
        const [provider, ...rest] = spec.split("/");
        model = ctx.modelRegistry.find(provider, rest.join("/"));
        if (!model) throw new Error(`llm(): unknown model ${spec}`);
      }
      if (!model) throw new Error("llm(): the session has no model");
      const thinking = (params.thinking as string | null | undefined) || process.env.PI_RLM_SUB_THINKING || undefined;
      const maxTokens = typeof params.max_tokens === "number" && params.max_tokens > 0 ? Math.floor(params.max_tokens) : defaultMaxTokens;
      const prompt = String(params.prompt ?? "");
      const rawSystem = typeof params.system === "string" && params.system ? params.system : undefined;
      const system = withAgyReadOnlySystem(model, rawSystem);

      return semaphore.run(async () => {
        let lastError = "";
        for (let attempt = 0; attempt <= RETRIES; attempt++) {
          if (attempt > 0) await sleep(Math.min(30_000, 1000 * 2 ** attempt) * (0.5 + Math.random()), signal);
          const stream = ctx.modelRegistry.streamSimple(
            model!,
            {
              ...(system ? { systemPrompt: system } : {}),
              messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
            } as any,
            {
              maxTokens,
              signal,
              cacheRetention: "none",
              ...(thinking && thinking !== "off" ? { reasoning: thinking } : {}),
            } as any,
          );
          const message = await stream.result();
          if (message.usage) call.attach("usage", message.usage);
          if (message.stopReason === "error" || message.stopReason === "aborted") {
            lastError = message.errorMessage ?? message.stopReason;
            if (signal.aborted || message.stopReason === "aborted") throw new Error("llm(): aborted");
            if (isTransient(lastError)) continue;
            throw new Error(`llm(): ${lastError}`);
          }
          return message.content
            .filter((c: any) => c.type === "text")
            .map((c: any) => c.text)
            .join("");
        }
        throw new Error(`llm(): failed after ${RETRIES + 1} attempts: ${lastError}`);
      });
    });
  },
};
