/**
 * Feature `repl`: the REPL tool, a persistent interpreter whose variables hold the data the model
 * works on ("context as variables"), so only the slices it prints enter the context window.
 * The tool is `python` (kernel.py) or, with PI_RLM_LANG=js, `js` (kernel.mjs on Node or Bun).
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { TOOL_NAMES, type Feature, type Lang, type NestedCall, type RlmRuntime } from "../features.ts";
import { DEFAULT_MAX_OUTPUT_CHARS } from "../kernel.ts";
import { envNumber, formatExecResult, sumUsage } from "../output.ts";

/** Name of the Python tool (the js tool is `TOOL_NAMES.js`). */
export const TOOL_NAME = TOOL_NAMES.python;
const DEFAULT_TIMEOUT_S = 300;
/** Lines of code / output shown in the collapsed TUI row. */
const PREVIEW_LINES = 8;
/** Nested tool calls shown in the collapsed TUI row. */
const CALL_PREVIEW = 5;

interface ReplDetails {
  status: "ok" | "error" | "interrupted" | "died";
  durationMs: number;
  omittedChars: number;
  errorName?: string;
  restarted?: boolean;
  /** Pi tools the cell called (feature `tools`). */
  calls?: NestedCall[];
}

/** Everything the model reads about the tool, per language. */
interface ToolText {
  label: string;
  promptSnippet: string;
  codeDescription: string;
  guidelines(replOnly: boolean): string[];
  description(limit: number): string;
}

const PYTHON: ToolText = {
  label: "Python",
  promptSnippet: "Run Python in a persistent REPL; variables persist across calls, bash(cmd) runs shell commands",
  codeDescription: "Python source to run. May span many lines; top-level await is allowed.",
  guidelines(replOnly) {
    const lines = [
      "The python tool is a persistent REPL: variables, imports and functions stay available in later python calls and after context compaction, so data kept in a variable does not need to be fetched again.",
      "When python reads a file, searches, or runs a command, assign the result to a named variable (e.g. `src = open(path).read()`, `hits = [l for l in src.splitlines() if 'TODO' in l]`) and revisit that variable later instead of re-reading.",
      "For large inputs (long files, logs, datasets, big command output), load them in python and filter, count or aggregate there; print only summaries or slices (e.g. `print(len(rows))`, `print(text[:2000])`), not whole large values, and keep intermediate results in variables.",
      "In python, use Python itself for loops, parsing and state; call `bash(cmd)` (returns an object with .stdout, .stderr, .returncode) only to invoke programs, not to write shell loops.",
    ];
    if (replOnly) {
      lines.push(
        "There are no separate read, bash, grep, find or ls tools in this session: do that work in python (`open()`, `pathlib`, `re`, `bash(cmd)`), and print the exact lines you need before changing a file with edit.",
      );
    }
    return lines;
  },
  description(limit) {
    return [
      "Run Python code in a persistent REPL (one long-lived interpreter per session, started in the session's working directory).",
      "State persists between calls: variables, imports, function and class definitions.",
      "Top-level `await` works (do not call asyncio.run()). The value of the last expression is displayed, as in IPython; end the line with `;` to suppress it.",
      "The result is stdout + stderr + the displayed value, or the traceback if the code raises.",
      `Output beyond ${limit} characters is truncated in the middle, so print slices or summaries of large values and keep the data in variables.`,
      "Built in: `bash(cmd, timeout=300)` runs a shell command in a fresh process and returns a result with .stdout, .stderr, .returncode (its repr shows the output). Shell state does not persist; os.chdir() and os.environ do.",
      `A call is interrupted (KeyboardInterrupt) after timeout_s seconds (default ${DEFAULT_TIMEOUT_S}); variables survive an interrupt.`,
    ].join(" ");
  },
};

const JS: ToolText = {
  label: "JavaScript",
  promptSnippet: "Run JavaScript (Node.js) in a persistent REPL; variables persist across calls, await bash(cmd) runs shell commands",
  codeDescription: "JavaScript source to run (plain JavaScript, not TypeScript). May span many lines; top-level await is allowed.",
  guidelines(replOnly) {
    const lines = [
      "The js tool is a persistent Node.js REPL: variables, imports and functions stay available in later js calls and after context compaction, so data kept in a variable does not need to be fetched again.",
      "When js reads a file, searches, or runs a command, assign the result to a named variable (e.g. `const src = fs.readFileSync(path, 'utf8')`, `const hits = src.split('\\n').filter(l => l.includes('TODO'))`) and revisit that variable later instead of re-reading.",
      "For large inputs (long files, logs, datasets, big command output), load them in js and filter, count or aggregate there; print only summaries or slices (e.g. `console.log(rows.length)`, `console.log(text.slice(0, 2000))`), not whole large values, and keep intermediate results in variables.",
      "In js, use JavaScript itself for loops, parsing and state; call `await bash(cmd)` (resolves to an object with .stdout, .stderr, .code) only to invoke programs, not to write shell loops.",
    ];
    if (replOnly) {
      lines.push(
        "There are no separate read, bash, grep, find or ls tools in this session: do that work in js (`fs.readFileSync`, `fs.readdirSync`, regular expressions, `await bash(cmd)`), and print the exact lines you need before changing a file with edit.",
      );
    }
    return lines;
  },
  description(limit) {
    return [
      "Run JavaScript code in a persistent Node.js REPL (one long-lived process per session, started in the session's working directory).",
      "State persists between calls: top-level const/let/var, function and class declarations and imports become globals, and a later call may redeclare them.",
      "Top-level `await` works. Both `require()` and `import` work, and the Node built-in modules are already available as globals (`fs`, `path`, `os`, `child_process`, ...).",
      "The value of the last expression is displayed with util.inspect (a Promise is awaited first; an assignment or `undefined` displays nothing).",
      "The result is the console output + the displayed value, or the error with its stack if the code throws.",
      `Output beyond ${limit} characters is truncated in the middle, so print slices or summaries of large values and keep the data in variables.`,
      "Built in: `await bash(cmd, {timeout: 300})` runs a shell command in a fresh process and resolves to a result with .stdout, .stderr, .code (displaying it shows the output). Shell state does not persist; process.chdir() and process.env do.",
      `A call is interrupted after timeout_s seconds (default ${DEFAULT_TIMEOUT_S}); variables survive an interrupt.`,
    ].join(" ");
  },
};

const TEXT: Record<Lang, ToolText> = { python: PYTHON, js: JS };

/** Rows of the pi tools a cell called: all when expanded, else the last few. */
function renderCalls(calls: NestedCall[] | undefined, expanded: boolean, theme: any): string[] {
  if (!calls?.length) return [];
  const icon = (c: NestedCall) =>
    c.status === "running" ? theme.fg("warning", "…") : c.status === "ok" ? theme.fg("success", "✓") : c.status === "error" ? theme.fg("error", "✗") : theme.fg("muted", "⊘");
  const shown = expanded ? calls : calls.slice(-CALL_PREVIEW);
  const rows = shown.map((c) => {
    const args = !expanded && c.args.length > 80 ? `${c.args.slice(0, 77)}...` : c.args;
    let row = `${icon(c)} ${theme.fg("toolTitle", c.name)} ${theme.fg("muted", args)}`;
    if (c.durationMs !== undefined) row += theme.fg("dim", ` ${c.durationMs < 1000 ? `${Math.round(c.durationMs)}ms` : `${(c.durationMs / 1000).toFixed(1)}s`}`);
    if (expanded && c.error) row += `\n    ${theme.fg("error", c.error.split("\n").join("\n    "))}`;
    return row;
  });
  if (shown.length < calls.length) rows.unshift(theme.fg("dim", `… ${calls.length - shown.length} earlier tool calls`));
  return rows;
}

/** True when the active branch already holds results of the REPL tool, i.e. the model may expect variables. */
function branchUsedRepl(ctx: ExtensionContext, toolName: string): boolean {
  try {
    return ctx.sessionManager.getBranch().some((entry: any) => entry.type === "message" && entry.message?.role === "toolResult" && entry.message?.toolName === toolName);
  } catch {
    return false;
  }
}

export const repl: Feature = {
  name: "repl",
  summary: "python tool (js with PI_RLM_LANG=js): persistent REPL (context as variables)",
  setup({ pi, kernel, lang, enabled, replGuidelines, replTool }: RlmRuntime) {
    const toolName = TOOL_NAMES[lang];
    const text = TEXT[lang];
    const limit = Math.floor(envNumber(process.env.PI_RLM_OUTPUT_LIMIT, DEFAULT_MAX_OUTPUT_CHARS));
    const defaultTimeoutS = envNumber(process.env.PI_RLM_TIMEOUT_S, DEFAULT_TIMEOUT_S);

    // The kernel belongs to this pi process. A resumed, forked or reloaded session starts without it.
    pi.on("session_start", (event, ctx) => {
      if (!branchUsedRepl(ctx, toolName)) return;
      const how = event.reason === "reload" ? "reloaded" : event.reason === "fork" ? "forked" : "resumed";
      kernel.markStateLost(`the session was ${how} and the ${text.label} kernel does not outlive its pi session`);
    });

    const parameters = Type.Object({
      code: Type.String({ description: text.codeDescription }),
      timeout_s: Type.Optional(Type.Number({ description: `Seconds before the call is interrupted (default ${defaultTimeoutS}).` })),
    });

    const description = text.description(limit);
    pi.registerTool<typeof parameters, ReplDetails>({
      name: toolName,
      label: text.label,
      description,
      ...replTool.definition,
      ...(replTool.loadout
        ? {
            prepareLoadout: (loadout) => {
              const { description: text, hiddenDeclarations } = replTool.loadout!(description, loadout);
              return { descriptions: { [toolName]: text }, ...(hiddenDeclarations?.length ? { hiddenDeclarations } : {}) };
            },
          }
        : {}),
      promptSnippet: text.promptSnippet,
      promptGuidelines: [...text.guidelines(enabled.has("repl-only")), ...replGuidelines],
      parameters,
      // One interpreter, one cell at a time; cells in one message run in the order written.
      executionMode: "sequential",

      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const timeoutS = typeof params.timeout_s === "number" && params.timeout_s > 0 ? params.timeout_s : defaultTimeoutS;
        const started = Date.now();
        // Nested pi tool calls (feature `tools`): show them in the row while the cell runs.
        const cell = ctx && replTool.cellContext
          ? replTool.cellContext(ctx, signal, (calls) =>
              onUpdate?.({ content: [{ type: "text", text: "" }], details: { status: "ok", durationMs: Date.now() - started, omittedChars: 0, calls: calls.map((c) => ({ ...c })) } }),
            )
          : undefined;
        let result;
        try {
          result = await kernel.execute(params.code, { timeoutMs: timeoutS * 1000, signal, maxOutputChars: limit, hostContext: cell?.hostContext });
        } finally {
          cell?.finish();
        }
        const formatted = formatExecResult(result, { limit, timeoutS, lang });
        const calls = cell?.calls() ?? [];
        for (const call of calls) if (call.status === "running") call.status = "cancelled";
        const details: ReplDetails = {
          status: result.status,
          durationMs: result.durationMs,
          omittedChars: formatted.omittedChars,
          ...(result.error ? { errorName: result.error.name } : {}),
          ...(result.restartNotice ? { restarted: true } : {}),
          ...(calls.length ? { calls: calls.map((c) => ({ ...c })) } : {}),
        };
        // Tokens spent by host functions called from this cell (sub-LLM calls of the llm feature).
        const usage = sumUsage(result.attachments.usage) as any;
        return {
          content: [{ type: "text", text: formatted.text }, ...(replTool.extraContent?.(result.attachments) ?? [])],
          details,
          ...(usage ? { usage } : {}),
          ...(result.status === "ok" ? {} : { isError: true }),
        };
      },

      renderCall(args, theme, context) {
        const lines = (args?.code ?? "").replace(/\s+$/, "").split("\n");
        const shown = context.expanded ? lines : lines.slice(0, PREVIEW_LINES);
        let row = theme.fg("toolTitle", theme.bold(toolName));
        if (typeof args?.timeout_s === "number") row += theme.fg("dim", ` (timeout ${args.timeout_s}s)`);
        row += `\n${shown.map((line) => theme.fg("muted", line)).join("\n")}`;
        if (shown.length < lines.length) row += `\n${theme.fg("dim", `… ${lines.length - shown.length} more lines`)}`;
        const component = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        component.setText(row);
        return component;
      },

      renderResult(result, { expanded, isPartial }, theme, context) {
        const details = result.details as ReplDetails | undefined;
        const callRows = renderCalls(details?.calls, expanded, theme);
        if (isPartial) return new Text([theme.fg("warning", "running…"), ...callRows].join("\n"), 0, 0);
        const body = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
        const lines = body.split("\n");
        const shown = expanded ? lines : lines.slice(0, PREVIEW_LINES);
        const color = details && details.status !== "ok" ? "error" : "toolOutput";
        let row = [...callRows, ...shown.map((line) => theme.fg(color, line))].join("\n");
        const notes: string[] = [];
        if (shown.length < lines.length) notes.push(`… ${lines.length - shown.length} more lines (${context.keyHint("app.tools.expand", "to expand")})`);
        if (details) {
          notes.push(`${(details.durationMs / 1000).toFixed(1)}s`);
          if (details.omittedChars > 0) notes.push(`${details.omittedChars} chars not shown to the model`);
          if (details.restarted) notes.push("kernel restarted");
        }
        if (notes.length) row += `\n${theme.fg("dim", notes.join(" · "))}`;
        return new Text(row, 0, 0);
      },
    });
  },
};
