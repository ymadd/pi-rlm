/**
 * Feature `summary`: better compaction summaries (Prime Agent's recent-state anchor and more).
 *
 * Replaces pi's compaction summary through `session_before_compact`, still using pi's own
 * summarizer (`compact()` from pi-coding-agent) and cut point, with three changes:
 *
 * 1. Recent-state anchor: the newest assistant text in the kept tail (the part that stays verbatim
 *    after the summary) is given to the summarizer, so the summary agrees with where the work
 *    actually is instead of restating stale plans as pending.
 * 2. Specifics: the summarizer is told to keep exact identifiers, numbers, paths, names and
 *    user-stated facts verbatim, including incidental ones, which default summaries tend to drop.
 * 3. Recovery pointers appended to the summary: with `repl`, the REPL variables that are still
 *    defined (they survive compaction; listed by a snippet in the kernel's language); with
 *    `history`, a reminder that session.search() reaches the compacted messages.
 *
 *   PI_RLM_SUMMARY_MODEL   provider/id for summaries (default: the session model)
 */
import { TOOL_NAMES, type Feature, type Lang, type RlmRuntime } from "../features.ts";

const ANCHOR_MAX_CHARS = 2000;
const MAX_VARIABLES = 60;

/** Newest non-empty assistant text among `entries` (newest last), tail-truncated. */
export function recentStateAnchor(entries: any[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i]?.type === "message" ? entries[i].message : undefined;
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    const text = m.content
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text)
      .join("\n")
      .trim();
    if (text) return text.length > ANCHOR_MAX_CHARS ? text.slice(text.length - ANCHOR_MAX_CHARS) : text;
  }
  return undefined;
}

/** Target summary size in words: ~8% of the context window (tokens ≈ words × 1.33), clamped. */
export function summaryWordBudget(contextWindow: number | undefined): number {
  const tokens = Math.round((contextWindow ?? 200_000) * 0.08);
  return Math.max(1200, Math.min(9000, Math.round(tokens * 0.75)));
}

export function summaryInstructions(
  anchor: string | undefined,
  user: string | undefined,
  options: { wordBudget?: number; searchable?: boolean } = {},
): string {
  const parts = [
    "Keep exact specifics verbatim rather than paraphrased: identifiers, codes, IDs, numbers and measurements, file paths, names, dates, " +
      "commands and their key results, and facts, constraints or preferences the user stated. " +
      "Values that appeared only in tool output and are likely to be needed later belong under Critical Context.",
    "Under Constraints & Preferences, always record the language the user writes in and expects replies in (e.g. 'Reply in Japanese'), " +
      "and any stated style preferences for replies, even if the rest of the context is in another language.",
  ];
  if (options.wordBudget) {
    parts.push(
      `Length limit: the whole summary must stay under about ${options.wordBudget} words, also when updating a previous summary ` +
        "(merge, deduplicate and drop what is no longer relevant instead of only appending).",
    );
  }
  if (options.searchable) {
    parts.push(
      "The full transcript stays searchable verbatim (session.search), so do not copy bulky material such as long lists, logs, " +
        "chat histories or file contents into the summary: for those, note briefly what exists and a distinctive keyword to search for. " +
        "Spend the space on the task, its constraints, decisions, current state and next steps.",
    );
  }
  if (anchor) {
    parts.push(
      "The following is the newest assistant message, which stays in the context verbatim right after your summary. " +
        "Make Progress and Next Steps consistent with it (do not list as pending what it reports as done):\n<newest-state>\n" +
        anchor +
        "\n</newest-state>",
    );
  }
  if (user?.trim()) parts.push(user.trim());
  return parts.join("\n\n");
}

export const RECOVERABLE_HEADING = "## Recoverable state";

/** Drop the section this feature appends, so it is not carried into the next summary. */
export function stripRecoverable(summary: string | undefined): string | undefined {
  if (!summary) return summary;
  const i = summary.indexOf(`\n${RECOVERABLE_HEADING}\n`);
  return i >= 0 ? summary.slice(0, i).trimEnd() : summary;
}

const PYTHON_LIST_VARIABLES = String.raw`
def _rlm_list_vars():
    import types as _t
    skip = set(globals().get("_rlm_prelude_names", ()))
    out = []
    for k, v in list(globals().items()):
        if k.startswith("_") or k in skip or isinstance(v, _t.ModuleType) or k in ("In", "Out", "exit", "quit"):
            continue
        d = type(v).__name__
        try:
            if hasattr(v, "__len__") and not isinstance(v, type):
                d += f", len {len(v)}"
        except Exception:
            pass
        out.append(f"{k} ({d})")
    return out
print("\n".join(_rlm_list_vars()[:${MAX_VARIABLES}]))
`;

/** Per language: what marks the names defined so far as "not user variables", and what prints the user variables. */
export const VARIABLES: Record<Lang, { markPrelude: string; list: string; label: string }> = {
  python: {
    markPrelude: "_rlm_prelude_names = set(k for k in globals() if not k.startswith('_'))",
    list: PYTHON_LIST_VARIABLES,
    label: "Python REPL variables",
  },
  js: {
    markPrelude: "__rlm.markBaseline();",
    list: `console.log(__rlm.listVariables(${MAX_VARIABLES}).join("\\n"));`,
    label: "JavaScript REPL globals",
  },
};

export const summary: Feature = {
  name: "summary",
  summary: "compaction summaries anchored on the newest state, keeping specifics, with REPL/history pointers",
  setup({ pi, kernel, lang, enabled }: RlmRuntime) {
    const variables = VARIABLES[lang];
    // Names defined by preludes (llm, session, bash, ...) are not user variables.
    kernel.addPrelude("zz-prelude-names", variables.markPrelude);

    pi.on("session_before_compact", async (event, ctx) => {
      const { preparation, branchEntries, customInstructions, signal } = event;
      const spec = process.env.PI_RLM_SUMMARY_MODEL;
      let model = ctx.model;
      if (spec) {
        const [provider, ...rest] = spec.split("/");
        model = ctx.modelRegistry.find(provider, rest.join("/")) ?? model;
      }
      if (!model) return;
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) return; // fall back to pi's default compaction

      const keptIndex = branchEntries.findIndex((e: any) => e.id === preparation.firstKeptEntryId);
      const anchor = recentStateAnchor(keptIndex >= 0 ? branchEntries.slice(keptIndex) : []);
      let result;
      try {
        // Imported lazily so the pure helpers above load without pi (unit tests).
        const { compact } = await import("@earendil-works/pi-coding-agent");
        const wordBudget = summaryWordBudget(ctx.model?.contextWindow);
        const prepared = { ...preparation, previousSummary: stripRecoverable(preparation.previousSummary) };
        const instructions = summaryInstructions(anchor, customInstructions, { wordBudget, searchable: enabled.has("history") });
        result = await compact(prepared, model, auth.apiKey, auth.headers as Record<string, string> | undefined, instructions, signal);
        // Over budget (summaries tend to grow across many compactions): condense once.
        const maxChars = wordBudget * 6 * 1.5;
        if (result.summary.length > maxChars) {
          const condensed = await condense(ctx, model, result.summary, wordBudget, signal);
          if (condensed) {
            result = { ...result, summary: condensed.text, usage: addUsage(result.usage, condensed.usage) };
          }
        }
      } catch (error) {
        if (signal.aborted) throw error;
        return; // default compaction
      }

      const pointers: string[] = [];
      if (enabled.has("history")) {
        pointers.push(
          `The messages summarized above are not lost: \`session.search(pattern)\` / \`session.messages(...)\` in ${TOOL_NAMES[lang]} return them verbatim, including tool outputs.`,
        );
      }
      if (enabled.has("repl") && kernel.pid !== undefined) {
        try {
          const listed = await kernel.execute(variables.list, { timeoutMs: 5000, signal, maxOutputChars: 6000 });
          const vars = listed.status === "ok" ? listed.output.trim() : "";
          if (vars) pointers.push(`${variables.label} still defined (they survive compaction):\n${vars}`);
        } catch {
          // listing is best effort
        }
      }
      const text = pointers.length ? `${result.summary}\n\n${RECOVERABLE_HEADING}\n${pointers.map((p) => `- ${p}`).join("\n")}` : result.summary;
      return { compaction: { ...result, summary: text, details: { ...(result.details as object), rlmSummary: { anchor: !!anchor } } } };
    });
  },
};

async function condense(ctx: any, model: any, summary: string, wordBudget: number, signal: AbortSignal): Promise<{ text: string; usage: any } | undefined> {
  const prompt =
    `Condense the following context-checkpoint summary to under ${wordBudget} words. Keep its section structure, the goal, ` +
    "user constraints and preferences, decisions, current state, next steps, and exact identifiers/values that are still needed; " +
    "merge duplicates and drop stale or bulky detail. Output only the condensed summary.\n\n<summary>\n" + summary + "\n</summary>";
  try {
    const message = await ctx.modelRegistry
      .streamSimple(model, { messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] }, { maxTokens: Math.round(wordBudget * 2), signal, cacheRetention: "none" })
      .result();
    if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
    const text = message.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
    return text ? { text, usage: message.usage } : undefined;
  } catch {
    return undefined;
  }
}

function addUsage(a: any, b: any): any {
  if (!a) return b;
  if (!b) return a;
  const out: any = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === "number") out[k] = (typeof out[k] === "number" ? out[k] : 0) + v;
    else if (v && typeof v === "object") out[k] = addUsage(out[k], v);
  }
  return out;
}
