/**
 * Feature `tools`: REPL code calls pi tools, as codemode scripts do.
 *
 * Python gets `tools.<name>(**args)` (sync), `await atools.<name>(**args)` (async, for
 * asyncio.gather), `tools.call(name, args)`, `tools.list()`, `tools.search(query)`,
 * `tools.describe(name)` and `tools.namespace(name)`; JavaScript gets the same on one `tools`
 * object whose calls resolve to Promises.
 *
 * Every call goes through `ctx.executeTool()` of the `python`/`js` tool call that runs the cell, so
 * validation, `tool_call`/`tool_result` hooks (guard, jev-permission-gate) and permission checks
 * apply exactly as for calls the model makes, and the calls are recorded as nested calls of the
 * REPL call. The context is bound to the cell by the kernel (`ExecOptions.hostContext`): code of
 * other cells (background tasks of finished cells) and cells run without a tool call (the agy MCP
 * bridge) cannot call tools.
 *
 * Results follow codemode: a tool that declares an output schema returns its `structuredContent`
 * (also for an error result that carries one, such as bash with a non-zero exit code), any other
 * tool returns its text output as one string, an image result returns an image block, and a
 * failed, blocked or invalid call raises `ToolError`.
 *
 * The REPL tool itself is `model-only` (not callable through `executeTool`), so a cell cannot call
 * the REPL that runs it.
 *
 *   PI_RLM_TOOLS_INLINE_BUDGET   estimated tokens of tool sections listed in the REPL tool's description (default 3000)
 *   PI_RLM_TOOLS_RESULT_LIMIT    characters of one text result handed to the REPL; longer text is cut and saved to a file (default 4000000)
 */
import type { ExtensionToolContext, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_NAMES, type Feature, type Lang, type NestedCall, type RlmRuntime } from "../features.ts";
import { envNumber } from "../output.ts";
import { addRecord, GUIDELINES as EXTRA_GUIDELINES, imageContent, PRELUDES as EXTRA_PRELUDES, registerExtras } from "./tools-extras.ts";

// ---- names, signatures ------------------------------------------------------------------------------------

/** Attribute name of a tool in the REPL: characters that are not valid in an identifier become `_`. */
export function toIdentifier(name: string): string {
  const id = name.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[0-9]/.test(id) ? `_${id}` : id;
}

/** A callable tool by its name or its identifier. */
export function findTool<T extends { name: string }>(tools: readonly T[], name: string): T | undefined {
  return tools.find((t) => t.name === name) ?? tools.find((t) => toIdentifier(t.name) === name);
}

type Schema = Record<string, any>;

function resolveRef(schema: Schema | undefined, root: Schema | undefined): Schema | undefined {
  let current = schema;
  for (let i = 0; i < 8 && current && typeof current.$ref === "string"; i++) {
    const path = String(current.$ref).replace(/^#\/?/, "").split("/").filter(Boolean);
    let target: any = root;
    for (const part of path) target = target?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    if (!target || typeof target !== "object") break;
    current = target;
  }
  return current;
}

/** A one-line type of a JSON schema in the REPL's language. */
export function typeOf(schema: Schema | undefined, lang: Lang, root: Schema | undefined = schema, depth = 0): string {
  const py = lang === "python";
  const any = py ? "Any" : "any";
  const s = resolveRef(schema, root);
  // Depth bound: schemas may refer to themselves ($defs of MCP tools).
  if (!s || typeof s !== "object" || depth > 3) return any;
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (Array.isArray(s.enum)) return s.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
  const union = s.anyOf ?? s.oneOf;
  if (Array.isArray(union)) return [...new Set(union.map((u: Schema) => typeOf(u, lang, root, depth + 1)))].join(" | ");
  const type = Array.isArray(s.type) ? s.type : [s.type];
  const parts = type.map((t: unknown) => {
    switch (t) {
      case "string":
        return py ? "str" : "string";
      case "integer":
        return py ? "int" : "number";
      case "number":
        return py ? "float" : "number";
      case "boolean":
        return py ? "bool" : "boolean";
      case "null":
        return py ? "None" : "null";
      case "array": {
        const item = typeOf(s.items, lang, root, depth + 1);
        return py ? `list[${item}]` : item.includes(" ") ? `(${item})[]` : `${item}[]`;
      }
      case "object": {
        if (depth > 0 || !s.properties) return py ? "dict" : "object";
        const required = new Set<string>(Array.isArray(s.required) ? s.required : []);
        const fields = Object.keys(s.properties).map((k) => `${k}${required.has(k) ? "" : "?"}`);
        return `{${fields.join(", ")}}`;
      }
      default:
        return any;
    }
  });
  return parts.join(" | ");
}

/** How the REPL calls a tool and what the call returns, in one line. */
export function signature(tool: { name: string; parameters?: unknown; outputSchema?: unknown }, lang: Lang): string {
  const id = toIdentifier(tool.name);
  const params = resolveRef(tool.parameters as Schema, tool.parameters as Schema) ?? {};
  const required = new Set<string>(Array.isArray(params.required) ? params.required : []);
  const props: [string, Schema][] = Object.entries(params.properties ?? {});
  const returns = tool.outputSchema ? typeOf(tool.outputSchema as Schema, lang) : lang === "python" ? "str" : "string";
  if (lang === "python") {
    const args = props.map(([k, v]) => `${k}: ${typeOf(v, lang, params as Schema, 1)}${required.has(k) ? "" : " = ..."}`);
    return `tools.${id}(${args.join(", ")}) -> ${returns}`;
  }
  const args = props.map(([k, v]) => `${k}${required.has(k) ? "" : "?"}: ${typeOf(v, lang, params as Schema, 1)}`);
  return `await tools.${id}({ ${args.join(", ")} }) → ${returns}`;
}

/** Description, prompt guidelines and signature of one tool. */
export function declaration(tool: { name: string; description?: string; parameters?: unknown; outputSchema?: unknown }, lang: Lang, guidelines: readonly string[] = []): string {
  const bullets = guidelines.filter((g) => g.trim()).map((g) => `- ${g.trim()}`);
  const id = toIdentifier(tool.name);
  const heading = id === tool.name ? `### ${id}` : `### ${id} (\`${tool.name}\`)`;
  return [heading, signature(tool, lang), (tool.description ?? "").trim(), bullets.join("\n")].filter(Boolean).join("\n");
}

// ---- search ---------------------------------------------------------------------------------------------------

const words = (text: string) =>
  text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);

/** BM25 over name (weighted), namespace and description. */
export function rankTools<T extends { name: string; description?: string; namespace?: string }>(query: string, tools: readonly T[], limit: number): T[] {
  const terms = [...new Set(words(query))];
  if (!terms.length) return tools.slice(0, limit);
  const docs = tools.map((t) => {
    const name = words(`${t.name} ${t.namespace ?? ""}`);
    return { tool: t, tokens: [...name, ...name, ...name, ...words(t.description ?? "")] };
  });
  const avg = docs.reduce((n, d) => n + d.tokens.length, 0) / Math.max(1, docs.length);
  const df = new Map(terms.map((term) => [term, docs.filter((d) => d.tokens.includes(term)).length]));
  const scored = docs.map((d) => {
    let score = 0;
    for (const term of terms) {
      const tf = d.tokens.filter((w) => w === term).length;
      if (!tf) continue;
      const n = df.get(term)!;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * d.tokens.length) / avg));
    }
    return { tool: d.tool, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.tool);
}

// ---- results --------------------------------------------------------------------------------------------------

interface Outcome {
  result: { content?: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent?: unknown };
  isError: boolean;
}

const textOf = (outcome: Outcome) =>
  (outcome.result.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");

let spillDir: string | undefined;

/** Text over `limit` keeps its head and tail; the full text goes to a temp file named in the cut. */
export function capText(text: string, limit: number, name: string): string {
  if (text.length <= limit) return text;
  spillDir ??= mkdtempSync(join(tmpdir(), "pi-rlm-tools-"));
  const file = join(spillDir, `${toIdentifier(name)}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  let saved = `the full text is in ${file}`;
  try {
    writeFileSync(file, text);
  } catch (e) {
    saved = `the full text could not be saved: ${e instanceof Error ? e.message : String(e)}`;
  }
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters cut; ${saved} ...]\n${text.slice(-half)}`;
}

/** What REPL code gets for a nested call (see the module comment). Throws for failures. */
export function toReplValue(tool: { name: string; outputSchema?: unknown }, outcome: Outcome, limit: number): unknown {
  if (tool.outputSchema && outcome.result.structuredContent !== undefined) return outcome.result.structuredContent;
  const text = textOf(outcome);
  if (outcome.isError) throw new Error(text || `tool ${tool.name} failed`);
  const images = (outcome.result.content ?? []).filter((c) => c.type === "image");
  if (images.length === 1) return { type: "image", data: images[0].data, mimeType: images[0].mimeType, note: text };
  if (images.length > 1) return { text, images: images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })) };
  return capText(text, limit, tool.name);
}

const preview = (args: unknown, max = 120) => {
  let text: string;
  try {
    text = JSON.stringify(args) ?? "";
  } catch {
    text = "<unserializable>";
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// ---- host context of one REPL call ------------------------------------------------------------------------------


interface CellTools {
  ctx: ExtensionToolContext;
  calls: NestedCall[];
  dropped: number;
  /** Aborted when the REPL call returns: calls the cell did not await do not outlive it. */
  done: AbortController;
  /** Images the cell showed (`show_image`). */
  images: number;
  changed(): void;
}

const isCellTools = (value: unknown): value is CellTools => !!value && typeof value === "object" && "ctx" in value && "calls" in value;

function cellTools(hostContext: unknown, stale: boolean, what: string): CellTools {
  if (isCellTools(hostContext)) return hostContext;
  if (stale) throw new Error(`${what} was called by code of an earlier cell that still runs in the background (a task or promise it did not await); tools can only be called by the cell that is running`);
  throw new Error(`${what} is only available in cells run by the python/js tool of a pi session (not in cells run through the agy MCP bridge)`);
}

// ---- preludes -------------------------------------------------------------------------------------------------

const PYTHON_PRELUDE = String.raw`
class ToolError(HostCallError):
    """A pi tool call failed, was blocked by a permission check, or got invalid arguments."""

def _rlm_tool_error(e):
    import re as _re
    return ToolError(_re.sub(r"^(tool|models|show|store)_\w+: ", "", str(e)))

def _rlm_tool_args(name, args, kwargs):
    if len(args) > 1 or (args and not isinstance(args[0], dict)):
        raise TypeError(f"tools.{name}() takes keyword arguments or one dict of arguments")
    merged = dict(args[0]) if args else {}
    merged.update(kwargs)
    return merged

def _rlm_tools_host(fn, /, **params):
    try:
        return host_call(fn, **params)
    except ToolError:
        raise
    except HostCallError as e:
        raise _rlm_tool_error(e) from None

class _RlmTool:
    __slots__ = ("_name", "_async")

    def __init__(self, name, is_async):
        self._name = name
        self._async = is_async

    def __call__(self, *args, **kwargs):
        params = {"name": self._name, "args": _rlm_tool_args(self._name, args, kwargs)}
        if self._async:
            return self._acall(params)
        return _rlm_tools_host("tool_call", **params)

    async def _acall(self, params):
        try:
            return await ahost_call("tool_call", **params)
        except HostCallError as e:
            raise _rlm_tool_error(e) from None

    def __repr__(self):
        return f"<pi tool {self._name}; tools.describe({self._name!r}) shows its parameters>"

class _RlmTools:
    """pi tools from Python. tools.<name>(**args) runs a tool and returns its result (a dict for tools
    with structured output such as bash, else the text output); a failure raises ToolError.
    await atools.<name>(**args) is the async form. tools.list(), tools.search(query),
    tools.describe(name) and tools.namespace(name) find and explain tools; tools[name] and
    tools.call(name, args) reach tools by their exact name."""

    def __init__(self, is_async):
        object.__setattr__(self, "_async", is_async)

    def __setattr__(self, name, value):
        raise AttributeError("the tools object is read-only")

    def __delattr__(self, name):
        raise AttributeError("the tools object is read-only")

    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return _RlmTool(name, self._async)

    def __getitem__(self, name):
        return _RlmTool(str(name), self._async)

    def call(self, name, args=None, /, **kwargs):
        tool = _RlmTool(str(name), self._async)
        return tool(args, **kwargs) if args is not None else tool(**kwargs)

    def list(self):
        """Every callable tool: [{name, id, namespace, summary}]."""
        return _rlm_tools_host("tool_list")

    def search(self, query, limit=8, namespace=None):
        """Tools ranked by relevance to 'query': [{name, id, namespace, summary}]."""
        return _rlm_tools_host("tool_search", query=str(query), limit=int(limit), namespace=namespace)

    def describe(self, name):
        """A tool's signature, description and guidelines (print it)."""
        return _RlmText(_rlm_tools_host("tool_describe", name=str(name)))

    def namespace(self, name):
        """A namespace (such as an MCP server): {name, description, instructions, tools}."""
        return _rlm_tools_host("tool_namespace", name=str(name))

    def __dir__(self):
        try:
            return sorted(t["id"] for t in self.list())
        except Exception:
            return []

    def __repr__(self):
        prefix = "await atools" if self._async else "tools"
        return f"<pi tools: {prefix}.<name>(**args); tools.list(), tools.search(query), tools.describe(name)>"

class _RlmText(str):
    def __repr__(self):
        return str(self)

tools = _RlmTools(False)
atools = _RlmTools(True)
pi_tools = tools
`;

// No template literals in the JavaScript preludes: they are embedded in one here.
const JS_PRELUDE = String.raw`
class ToolError extends HostCallError {
  constructor(message) {
    super(message);
    this.name = "ToolError";
  }
}

function _rlmToolsHost(fn, params, label) {
  const promise = __rlm.hostCall(fn, params).catch(function (e) {
    if (e instanceof HostCallError && !(e instanceof ToolError)) throw new ToolError(String(e.message).replace(/^(tool|models|show|store)_\w+: /, ""));
    throw e;
  });
  return __rlm.awaitable(label, promise);
}

const _rlmToolsBase = {
  /** Run a tool by its exact name: await tools.call("mcp__x__y", { ... }). */
  call(name, args) {
    return _rlmToolsHost("tool_call", { name: String(name), args: args ?? {} }, "tools.call");
  },
  /** Every callable tool: [{ name, id, namespace, summary }]. */
  list() {
    return _rlmToolsHost("tool_list", {}, "tools.list");
  },
  /** Tools ranked by relevance: [{ name, id, namespace, summary }]. options: { limit, namespace } */
  search(query, options) {
    const o = options || {};
    return _rlmToolsHost("tool_search", { query: String(query), limit: o.limit ?? 8, namespace: o.namespace ?? null }, "tools.search");
  },
  /** A tool's signature, description and guidelines (a string). */
  describe(name) {
    return _rlmToolsHost("tool_describe", { name: String(name) }, "tools.describe");
  },
  /** A namespace (such as an MCP server): { name, description, instructions, tools }. */
  namespace(name) {
    return _rlmToolsHost("tool_namespace", { name: String(name) }, "tools.namespace");
  },
};

Object.freeze(_rlmToolsBase);
const tools = new Proxy(_rlmToolsBase, {
  set() {
    throw new TypeError("the tools object is read-only");
  },
  defineProperty() {
    throw new TypeError("the tools object is read-only");
  },
  deleteProperty() {
    throw new TypeError("the tools object is read-only");
  },
  get(target, key) {
    if (typeof key !== "string") return target[key];
    if (Object.prototype.hasOwnProperty.call(target, key)) return target[key];
    if (key === "then" || key === "toJSON" || key === "constructor") return undefined;
    return function (args) {
      return _rlmToolsHost("tool_call", { name: key, args: args ?? {} }, "tools." + key);
    };
  },
});
const piTools = tools;
`;

export const PRELUDES: Record<Lang, string> = { python: PYTHON_PRELUDE, js: JS_PRELUDE };

const PYTHON_GUIDELINES = [
  "To batch, chain or filter tool calls (many reads or lookups, paginated APIs, an MCP tool in a loop, big outputs), call the tools from python with `tools.<name>(...)` / `await atools.<name>(...)` (see the python tool description), keep the results in variables and print only what you need.",
  "MCP servers listed in the `mcp_servers` section are reached from python: `tools.namespace(\"mcp__<server>\")` returns a server's instructions and tool names, `tools.search(query)` finds tools, `tools.describe(name)` shows a tool's parameters, and `tools.mcp__<server>__<tool>(...)` calls one. Where that section says codemode scripts or searchTools(), use these instead.",
];

const JS_GUIDELINES = [
  "To batch, chain or filter tool calls (many reads or lookups, paginated APIs, an MCP tool in a loop, big outputs), call the tools from js with `await tools.<name>({...})` (see the js tool description), keep the results in variables and print only what you need.",
  "MCP servers listed in the `mcp_servers` section are reached from js: `await tools.namespace(\"mcp__<server>\")` returns a server's instructions and tool names, `await tools.search(query)` finds tools, `await tools.describe(name)` shows a tool's parameters, and `await tools.mcp__<server>__<tool>({...})` calls one. Where that section says codemode scripts or searchTools(), use these instead.",
];

export const GUIDELINES: Record<Lang, string[]> = { python: PYTHON_GUIDELINES, js: JS_GUIDELINES };

// ---- description -------------------------------------------------------------------------------------------------

const CHARS_PER_TOKEN = 4;

/**
 * The tools section of the REPL tool's description: how to call tools, the declared tools by name
 * (their parameters are in their own declarations), and the declarations of callable tools that are
 * not declared to the model, within `budget` estimated tokens. Deferred tools are only counted.
 */
export function describeTools(loadout: ToolLoadout, lang: Lang, selfName: string, budget: number, mode: ToolsMode = "on"): string {
  const callable = loadout.callable.filter((t) => t.name !== selfName);
  const hiddenNames = new Set(mode === "only" ? hiddenInOnlyMode(loadout, selfName) : []);
  const declared = new Set(loadout.declared.map((t) => t.name).filter((name) => !hiddenNames.has(name)));
  const direct = callable.filter((t) => declared.has(t.name));
  // mode "only": the hidden direct tools are declared here instead, in full and outside the budget.
  const moved = callable.filter((t) => hiddenNames.has(t.name));
  const rest = callable.filter((t) => !declared.has(t.name) && !hiddenNames.has(t.name));
  const others = rest.filter((t) => loadout.getExposure(t.name) !== "deferred");
  const deferred = rest.filter((t) => loadout.getExposure(t.name) === "deferred");
  const py = lang === "python";
  const lines: string[] = [];
  lines.push(
    py
      ? "Pi tools from Python: `tools.<name>(**args)` runs a tool (same validation and permission checks as a direct call) and returns a dict for tools with structured output, else the text output as a str; failures raise ToolError. `await atools.<name>(**args)` is the async form (asyncio.gather runs several at once). `tools.search(query)`, `tools.list()`, `tools.describe(name)`, `tools.namespace(name)` find tools that are not listed; `tools[name]` / `tools.call(name, args)` reach any tool by its exact name. Do not rebind `tools`, `atools` or `ToolError` (`pi_tools` is an alias). Also: `pi_models.available(type)`, `pi_models.classify(model, {'state': ..., 'questions': ...})`, `pi_models.generate_images(model, {'input': [...]})` (model = 'provider/id'); `show_image(block_or_bytes_or_path)`; `pi_store.get/set/delete/all`."
      : "Pi tools from JavaScript: `await tools.<name>({ ...args })` runs a tool (same validation and permission checks as a direct call) and resolves to an object for tools with structured output, else the text output as a string; failures reject with ToolError. `await tools.search(query)`, `tools.list()`, `tools.describe(name)`, `tools.namespace(name)` find tools that are not listed; `tools.call(name, args)` reaches any tool by its exact name. Do not reassign `tools` or `ToolError` (`piTools` is an alias). Also: `await models.getAvailableOfType(type)`, `await models.classify(model, { state, questions })`, `await models.generateImages(model, { input })` (model = provider/id string or {provider, id}); `await showImage(block)`; `await piStore.get/set/delete/all`.",
  );
  if (direct.length) {
    const names = direct.map((t) => (t.outputSchema ? `${toIdentifier(t.name)} (→ ${typeOf(t.outputSchema as Schema, lang)})` : toIdentifier(t.name)));
    lines.push(`Callable this way with their declared parameters: ${names.join(", ")}.`);
  }
  if (moved.length) {
    lines.push(`These tools are only reachable from ${lang === "python" ? "Python" : "JavaScript"} code:\n\n${moved.map((t) => declaration(t, lang, loadout.getPromptGuidelines(t.name))).join("\n\n")}`);
  }
  let remaining = budget * CHARS_PER_TOKEN;
  const sections: string[] = [];
  let unlisted = 0;
  for (const tool of [...others].sort((a, b) => (loadout.getNamespace(a.name)?.name ?? "").localeCompare(loadout.getNamespace(b.name)?.name ?? "") || a.name.localeCompare(b.name))) {
    const section = declaration(tool, lang, loadout.getPromptGuidelines(tool.name));
    if (section.length > remaining) {
      unlisted++;
      continue;
    }
    remaining -= section.length;
    sections.push(section);
  }
  if (sections.length) lines.push(`Other tools:\n\n${sections.join("\n\n")}`);
  const hidden = unlisted + deferred.length;
  if (hidden) lines.push(`${hidden} more tool${hidden === 1 ? " is" : "s are"} callable but not listed (for example MCP tools): find them with tools.search(query).`);
  return lines.join("\n\n");
}

/** How the REPL presents the other tools (`PI_RLM_TOOLS_MODE`): "on" keeps them declared; "only" hides the declared direct tools, which are then reached from REPL code. */
export type ToolsMode = "on" | "only";

export function parseToolsMode(raw: string | undefined): ToolsMode {
  return raw?.trim().toLowerCase() === "only" ? "only" : "on";
}

/** Declared tools that mode "only" leaves out of requests: every callable `direct` tool but the REPL itself. */
export function hiddenInOnlyMode(loadout: ToolLoadout, selfName: string): string[] {
  const callable = new Set(loadout.callable.map((t) => t.name));
  return loadout.declared.map((t) => t.name).filter((name) => name !== selfName && callable.has(name) && loadout.getExposure(name) === "direct");
}

// ---- feature ---------------------------------------------------------------------------------------------------

/** Words of a cell that may name a tool, or "all" when the cell looks tools up dynamically. */
export function cellReach(code: unknown): "all" | string[] {
  if (typeof code !== "string") return [];
  if (/\b(a?tools|pi_tools|piTools)\s*(\[|\.(call|search|list|describe|namespace)\b)/.test(code)) return "all";
  return code.match(/\w+/g) ?? [];
}

/** Start of pi's MCP warning that neither codemode nor tool_search is active (pi 1.7 mcp extension). */
export const UNREACHABLE_MCP_WARNING = "MCP tools are only reachable from the codemode or tool_search tool";
const SILENCED = Symbol.for("pi-rlm.silenceUnreachableMcpWarning");

/**
 * Drop pi's "MCP tools are only reachable from codemode or tool_search" warning while `replActive()`:
 * the REPL's `tools.*` reaches MCP tools, so the warning is wrong for rlm setups (autoEnableCodemode: false).
 * ctx.ui is the runner's shared UI object, and user extensions load before pi's built-in MCP extension,
 * so wrapping it in rlm's session_start takes effect before the MCP extension's session_start warns.
 */
export function silenceUnreachableMcpWarning(ui: { notify: (message: string, type?: any) => void }, replActive: () => boolean): void {
  const target = ui as typeof ui & { [SILENCED]?: boolean };
  if (target[SILENCED]) return;
  const notify = ui.notify.bind(ui);
  try {
    target.notify = (message, type) => {
      if (typeof message === "string" && message.startsWith(UNREACHABLE_MCP_WARNING) && replActive()) return;
      notify(message, type);
    };
    target[SILENCED] = true;
  } catch {
    // A frozen UI object: leave the warning as it is.
  }
}

export const tools: Feature = {
  name: "tools",
  summary: "tools.<name>(...) inside the REPL: call pi tools from code (as codemode does)",
  requires: ["repl"],
  setup({ pi, kernel, lang, replGuidelines, replTool }: RlmRuntime) {
    const selfName = TOOL_NAMES[lang];
    const budget = Math.floor(envNumber(process.env.PI_RLM_TOOLS_INLINE_BUDGET, 3000));
    const resultLimit = Math.floor(envNumber(process.env.PI_RLM_TOOLS_RESULT_LIMIT, 4_000_000));
    const mode = parseToolsMode(process.env.PI_RLM_TOOLS_MODE);
    replGuidelines.push(...GUIDELINES[lang], ...EXTRA_GUIDELINES[lang]);
    kernel.addPrelude("tools", PRELUDES[lang]);
    kernel.addPrelude("tools-extras", EXTRA_PRELUDES[lang]);

    replTool.definition = {
      // Not callable through executeTool: a cell must not call the REPL that runs it.
      exposure: "model-only",
      reachesTools: (input) => cellReach(input.code),
    };
    replTool.loadout = (base, loadout) => ({
      description: `${base}\n\n${describeTools(loadout, lang, selfName, budget, mode)}`,
      hiddenDeclarations: mode === "only" ? hiddenInOnlyMode(loadout, selfName) : [],
    });
    replTool.extraContent = imageContent;
    replTool.cellContext = (ctx, _signal, onCalls) => {
      const state: CellTools = { ctx, calls: [], dropped: 0, images: 0, done: new AbortController(), changed: () => !state.done.signal.aborted && onCalls(state.calls) };
      return {
        hostContext: state,
        calls: () => state.calls,
        finish: () => state.done.abort(new Error("the cell ended")),
      };
    };

    const info = () => new Map(pi.getAllTools().map((t) => [t.name, t]));
    pi.on("session_start", (_event, ctx) => {
      silenceUnreachableMcpWarning(ctx.ui, () => pi.getActiveTools().includes(selfName));
    });
    registerExtras(pi, kernel, cellTools);
    const callable = (state: CellTools) => state.ctx.tools.filter((t) => t.name !== selfName);
    const entry = (t: { name: string; description?: string }, meta = info()) => ({
      name: t.name,
      id: toIdentifier(t.name),
      namespace: meta.get(t.name)?.namespace?.name ?? null,
      summary: (t.description ?? "").trim().split("\n")[0].slice(0, 200),
    });

    kernel.registerHostFunction("tool_call", async (params, hostSignal, call) => {
      const state = cellTools(call.hostContext, call.stale, "tools");
      const name = String(params.name ?? "");
      if (state.done.signal.aborted) throw new Error("the cell that made this call has ended");
      const tool = findTool(callable(state), name);
      if (!tool) {
        const close = rankTools(name, callable(state), 5).map((t) => toIdentifier(t.name));
        throw new Error(`no callable tool '${name}'${close.length ? ` (similar: ${close.join(", ")})` : ""}; tools.search(query) finds tools`);
      }
      const args = params.args && typeof params.args === "object" ? params.args : {};
      const record = addRecord(state, { name: tool.name, args: preview(args), status: "running" });
      const started = performance.now();
      // The host-call signal aborts when the cell stops waiting: an interrupt (timeout, or the REPL
      // call's own signal, which interrupts the cell), a cancelled call, or a dead kernel. The REPL
      // call's signal is not added directly: the interrupt must reach the cell first, so the cell
      // reports "interrupted". `done` ends calls the cell left running when it finished.
      const signal = AbortSignal.any([hostSignal, state.done.signal]);
      try {
        const outcome = (await state.ctx.executeTool(tool.name, args, { signal })) as Outcome;
        record.status = outcome.isError ? (signal.aborted ? "cancelled" : "error") : "ok";
        if (outcome.isError) record.error = textOf(outcome).slice(0, 300);
        return toReplValue(tool, outcome, resultLimit);
      } catch (e) {
        if (record.status === "running") {
          record.status = signal.aborted ? "cancelled" : "error";
          record.error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        }
        throw e;
      } finally {
        record.durationMs = performance.now() - started;
        state.changed();
      }
    });

    kernel.registerHostFunction("tool_list", (_params, _signal, call) => {
      const state = cellTools(call.hostContext, call.stale, "tools.list()");
      const meta = info();
      return callable(state).map((t) => entry(t, meta));
    });

    kernel.registerHostFunction("tool_search", (params, _signal, call) => {
      const state = cellTools(call.hostContext, call.stale, "tools.search()");
      const meta = info();
      const limit = typeof params.limit === "number" && params.limit > 0 ? Math.floor(params.limit) : 8;
      const namespace = typeof params.namespace === "string" && params.namespace ? params.namespace : undefined;
      const docs = callable(state)
        .map((t) => {
          const ns = meta.get(t.name)?.namespace;
          return { name: t.name, description: t.description, namespace: ns ? [ns.name, ...(ns.aliases ?? [])].join(" ") : undefined, ns };
        })
        .filter((d) => !namespace || (d.ns && [d.ns.name, ...(d.ns.aliases ?? [])].some((n) => n === namespace || toIdentifier(n) === toIdentifier(namespace))));
      return rankTools(String(params.query ?? ""), docs, limit).map((d) => entry(d, meta));
    });

    kernel.registerHostFunction("tool_describe", (params, _signal, call) => {
      const state = cellTools(call.hostContext, call.stale, "tools.describe()");
      const name = String(params.name ?? "");
      const tool = findTool(callable(state), name);
      if (!tool) throw new Error(`no callable tool '${name}'; tools.search(query) finds tools`);
      const meta = info().get(tool.name);
      let text = declaration(tool, lang, meta?.promptGuidelines ?? []);
      if (meta?.namespace) text += `\n(namespace ${meta.namespace.name}; tools.namespace(${JSON.stringify(meta.namespace.name)}) shows its instructions)`;
      return text;
    });

    kernel.registerHostFunction("tool_namespace", (params, _signal, call) => {
      const state = cellTools(call.hostContext, call.stale, "tools.namespace()");
      const name = String(params.name ?? "");
      const meta = info();
      let found: { name: string; description?: string; instructions?: string } | undefined;
      const members: string[] = [];
      for (const t of callable(state)) {
        const ns = meta.get(t.name)?.namespace;
        if (!ns || ![ns.name, ...(ns.aliases ?? [])].some((n) => n === name || toIdentifier(n) === toIdentifier(name))) continue;
        found ??= ns;
        members.push(toIdentifier(t.name));
      }
      if (!found) return null;
      return { name: found.name, description: found.description ?? null, instructions: found.instructions ?? null, tools: members };
    });
  },
};
