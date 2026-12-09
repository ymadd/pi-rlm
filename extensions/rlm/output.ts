/**
 * Turns a kernel `ExecResult` into the text the model sees. Pure functions, no pi imports.
 *
 * The text is the cell's output (stdout, stderr, displayed value, traceback) clipped to a
 * character limit, plus bracketed notes for anything the model has to know that the output
 * itself does not say: truncation, interrupts, a dead or restarted kernel.
 */
import type { ExecResult, KernelLang } from "./kernel.ts";

/** Wording that depends on the REPL language. */
const WORDS: Record<KernelLang, { kernel: string; tool: string; slices: string; interrupt: string; afterInterrupt: string }> = {
  python: {
    kernel: "Python",
    tool: "python",
    slices: "print(text[:2000]), len(rows), rows[:5]",
    interrupt: " (KeyboardInterrupt)",
    afterInterrupt: "",
  },
  js: {
    kernel: "JavaScript",
    tool: "js",
    slices: "console.log(text.slice(0, 2000)), rows.length, rows.slice(0, 5)",
    interrupt: "",
    afterInterrupt: " Timers, requests and promises the interrupted code had started may still be running.",
  },
};

export interface FormattedResult {
  text: string;
  /** Characters of output the model does not see. */
  omittedChars: number;
}

/** Share of the limit given to the start of the output; the rest shows its end. */
const HEAD_SHARE = 0.6;

/**
 * Clip `output` to `limit` characters, keeping its start and its end.
 *
 * `kernelOmitted` is what the kernel already dropped from the middle. The kernel keeps `limit`
 * leading and `limit` trailing characters, so its gap always falls inside the part cut here and
 * the result has exactly one gap.
 */
export function clipOutput(output: string, kernelOmitted: number, limit: number, lang: KernelLang = "python"): FormattedResult {
  if (kernelOmitted <= 0 && output.length <= limit) return { text: output, omittedChars: 0 };
  const head = Math.min(output.length, Math.floor(limit * HEAD_SHARE));
  const tail = Math.min(output.length - head, limit - head);
  const omittedChars = output.length - head - tail + Math.max(0, kernelOmitted);
  const total = output.length + Math.max(0, kernelOmitted);
  const text =
    `${output.slice(0, head)}\n\n[... ${omittedChars} characters omitted ...]\n\n${output.slice(output.length - tail)}` +
    `${output.endsWith("\n") ? "" : "\n"}\n[Output truncated: showing the first ${head} and last ${tail} of ${total} characters. ` +
    "Nothing is lost in the kernel: keep large data in variables and print only slices or summaries of it " +
    `(e.g. ${WORDS[lang].slices}, a filtered or aggregated result) instead of whole values.]`;
  return { text, omittedChars };
}

export function formatExecResult(result: ExecResult, options: { limit: number; timeoutS?: number; lang?: KernelLang }): FormattedResult {
  const words = WORDS[options.lang ?? "python"];
  const parts: string[] = [];
  if (result.restartNotice) {
    parts.push(
      `[Fresh ${words.kernel} kernel: ${result.restartNotice}. Variables, imports and definitions from earlier ${words.tool} calls no longer exist; re-create what you still need.]\n`,
    );
  }
  const clipped = clipOutput(result.output, result.omittedChars, options.limit, options.lang);
  if (clipped.text) parts.push(clipped.text.endsWith("\n") ? clipped.text : `${clipped.text}\n`);

  if (result.status === "interrupted") {
    const why =
      result.interruptReason === "timeout"
        ? `Timed out after ${options.timeoutS ?? "?"}s and was interrupted${words.interrupt}. Pass a larger timeout_s if the work needs longer.`
        : "Interrupted because the tool call was cancelled.";
    parts.push(`[${why} The kernel is still running; variables assigned before the interrupt are kept.${words.afterInterrupt}]`);
  } else if (result.status === "died") {
    const during = result.interruptReason === "timeout" ? ` after timing out (${options.timeoutS ?? "?"}s)` : "";
    parts.push(
      `[The ${words.kernel} kernel died during this call${during}: it ${result.diedReason ?? "exited"}. ` +
        `All variables, imports and definitions are lost; the next ${words.tool} call starts a fresh kernel.]`,
    );
  } else if (!clipped.text) {
    parts.push("(no output)");
  }
  return { text: parts.join("").replace(/\n+$/, ""), omittedChars: clipped.omittedChars };
}

/**
 * Add up usage records (pi-ai `Usage` objects: numbers, with a nested `cost` object) that host
 * functions attached to a cell. Returns undefined when there is nothing to report.
 */
export function sumUsage(records: unknown[] | undefined): Record<string, unknown> | undefined {
  if (!records?.length) return undefined;
  const add = (into: Record<string, unknown>, from: unknown) => {
    if (!from || typeof from !== "object") return;
    for (const [key, value] of Object.entries(from)) {
      if (typeof value === "number") into[key] = (typeof into[key] === "number" ? (into[key] as number) : 0) + value;
      else if (value && typeof value === "object") add((into[key] ??= {}) as Record<string, unknown>, value);
    }
  };
  const total: Record<string, unknown> = {};
  for (const record of records) add(total, record);
  return total;
}

/** Parse a positive number from an environment variable, or fall back. */
export function envNumber(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
}
