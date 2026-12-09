/**
 * Feature `history`: the full transcript of the active branch, readable from the REPL.
 *
 * Compaction removes old messages from the model's context but not from the session file. This
 * feature exposes every message of the active branch (including those that compaction summarized
 * away, with each compaction in place as a `compactionSummary` row) to the REPL. Python:
 *
 *   session.count(role="*")
 *   session.messages(start=-10, limit=10, role="*")     -> list[Message] (Python slice semantics)
 *   session.search(pattern, role="*", limit=20, context=300, regex=False, case=False) -> list[Hit]
 *
 * JavaScript (synchronous as well, through hostCallSync; an `await` in front does no harm):
 *
 *   session.count(role = "*")
 *   session.messages(start = -10, limit = 10, { role = "*" })    -> Message[] (rows.slice(start).slice(0, limit))
 *   session.search(pattern, { role = "*", limit = 20, context = 300, regex = false, caseSensitive = false }) -> Hit[]
 *
 * Both sit on one host function, `history_rows`.
 *
 * Roles: user, assistant, toolResult, compactionSummary, branchSummary, custom, bashExecution.
 * Assistant rows include their tool calls as `[tool call <name>] <json args>` lines.
 */
import type { Feature, Lang, RlmRuntime } from "../features.ts";

export interface HistoryRow {
  index: number;
  id: string;
  role: string;
  text: string;
  toolName?: string;
  timestamp?: number;
  /** True when the row is no longer in the model's context (summarized by compaction or omitted). */
  compacted: boolean;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as any[]) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") parts.push(String(block.text ?? ""));
    else if (block.type === "toolCall") parts.push(`[tool call ${block.name}] ${JSON.stringify(block.arguments ?? {})}`);
    else if (block.type === "image") parts.push("[image]");
  }
  return parts.join("\n");
}

/** Rows of the branch entries, oldest first. Pure: tests feed it plain entry objects. */
export function historyRows(entries: any[]): HistoryRow[] {
  // Entries before the latest compaction's firstKeptEntryId are out of the model's context.
  let keptFrom = -1;
  entries.forEach((e, i) => {
    if (e?.type === "compaction") {
      const k = entries.findIndex((x) => x?.id === e.firstKeptEntryId);
      keptFrom = k >= 0 ? k : i;
    }
  });
  const rows: HistoryRow[] = [];
  entries.forEach((e, i) => {
    if (!e) return;
    const compacted = i < keptFrom;
    const ts = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : undefined;
    if (e.type === "message" && e.message) {
      const m = e.message;
      if (m.role === "system") return;
      let text = textOf(m.content);
      if (m.role === "bashExecution") text = `$ ${m.command ?? ""}\n${m.output ?? ""}`;
      rows.push({
        index: rows.length,
        id: e.id,
        role: m.role,
        text,
        ...(m.toolName ? { toolName: m.toolName } : {}),
        ...(ts ? { timestamp: ts } : {}),
        compacted,
      });
    } else if (e.type === "compaction") {
      rows.push({ index: rows.length, id: e.id, role: "compactionSummary", text: String(e.summary ?? ""), ...(ts ? { timestamp: ts } : {}), compacted });
    } else if (e.type === "branch_summary") {
      rows.push({ index: rows.length, id: e.id, role: "branchSummary", text: String(e.summary ?? ""), ...(ts ? { timestamp: ts } : {}), compacted });
    } else if (e.type === "custom_message") {
      rows.push({ index: rows.length, id: e.id, role: "custom", text: textOf(e.content), ...(ts ? { timestamp: ts } : {}), compacted });
    }
  });
  return rows;
}

const PYTHON_PRELUDE = String.raw`
import re as _rlm_re
import fnmatch as _rlm_fnmatch
from dataclasses import dataclass as _rlm_dataclass

@_rlm_dataclass
class Message:
    index: int          # position in the full transcript (all roles)
    id: str
    role: str           # user | assistant | toolResult | compactionSummary | branchSummary | custom | bashExecution
    text: str
    tool_name: str | None
    compacted: bool     # True: no longer in your context (summarized away by compaction)
    def __repr__(self):
        t = self.text if len(self.text) <= 300 else self.text[:300] + f"... [{len(self.text)} chars]"
        tool = f" {self.tool_name}" if self.tool_name else ""
        flag = " (compacted)" if self.compacted else ""
        return f"<#{self.index} {self.role}{tool}{flag}: {t!r}>"

@_rlm_dataclass
class Hit:
    index: int
    role: str
    tool_name: str | None
    compacted: bool
    snippet: str
    def __repr__(self):
        tool = f" {self.tool_name}" if self.tool_name else ""
        return f"<hit #{self.index} {self.role}{tool}{' (compacted)' if self.compacted else ''}: {self.snippet!r}>"

class _RlmSession:
    """The full transcript of this session's active branch, including messages that compaction
    removed from your context. Read-only."""

    def _rows(self, role="*"):
        rows = host_call("history_rows")
        pats = (role,) if isinstance(role, str) else tuple(role)
        return [Message(r["index"], r["id"], r["role"], r["text"], r.get("toolName"), r["compacted"])
                for r in rows if any(_rlm_fnmatch.fnmatch(r["role"], p) for p in pats)]

    def count(self, role="*"):
        return len(self._rows(role))

    def messages(self, start=-10, limit=10, role="*"):
        """rows[start:][:limit] of the messages whose role matches (fnmatch pattern or tuple), oldest first."""
        return self._rows(role)[start:][:limit]

    def search(self, pattern, role="*", limit=20, context=300, regex=False, case=False):
        """Find pattern (substring, or regex with regex=True) in the transcript; newest hits last.
        Returns Hit objects with a snippet of 'context' chars around each match; read the whole
        message with session.messages(hit.index, 1)[0].text."""
        flags = 0 if case else _rlm_re.IGNORECASE
        rx = _rlm_re.compile(pattern if regex else _rlm_re.escape(pattern), flags)
        hits = []
        for m in self._rows(role):
            for mt in rx.finditer(m.text):
                a, b = max(0, mt.start() - context // 2), min(len(m.text), mt.end() + context // 2)
                hits.append(Hit(m.index, m.role, m.tool_name, m.compacted, m.text[a:b]))
        return hits[-limit:] if limit else hits

session = _RlmSession()
`;

// No template literals in the JavaScript preludes: they are embedded in one here.
const JS_PRELUDE = String.raw`
function _rlmClip(text) {
  return JSON.stringify(text.length <= 300 ? text : text.slice(0, 300)) + (text.length <= 300 ? "" : "... [" + text.length + " chars]");
}

class Message {
  constructor(row) {
    this.index = row.index;          // position in the full transcript (all roles)
    this.id = row.id;
    this.role = row.role;            // user | assistant | toolResult | compactionSummary | branchSummary | custom | bashExecution
    this.text = row.text;
    this.toolName = row.toolName ?? null;
    this.compacted = row.compacted;  // true: no longer in your context (summarized away by compaction)
  }
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return "<#" + this.index + " " + this.role + (this.toolName ? " " + this.toolName : "") + (this.compacted ? " (compacted)" : "") + ": " + _rlmClip(this.text) + ">";
  }
}

class Hit {
  constructor(message, snippet) {
    this.index = message.index;
    this.role = message.role;
    this.toolName = message.toolName;
    this.compacted = message.compacted;
    this.snippet = snippet;
  }
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return "<hit #" + this.index + " " + this.role + (this.toolName ? " " + this.toolName : "") + (this.compacted ? " (compacted)" : "") + ": " + JSON.stringify(this.snippet) + ">";
  }
}

/** The full transcript of this session's active branch, including messages that compaction
 * removed from your context. Read-only. All methods are synchronous. */
const session = {
  _rows(role) {
    const patterns = (Array.isArray(role) ? role : [role ?? "*"]).map(function (p) {
      return new RegExp("^" + String(p).replace(/[.+^$(){}|\[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
    });
    return __rlm.hostCallSync("history_rows")
      .filter(function (r) { return patterns.some(function (p) { return p.test(r.role); }); })
      .map(function (r) { return new Message(r); });
  },

  count(role) {
    return this._rows(role && typeof role === "object" && !Array.isArray(role) ? role.role : role).length;
  },

  /** rows.slice(start).slice(0, limit) of the messages whose role matches (glob pattern or array), oldest first. */
  messages(start, limit, options) {
    let o = options;
    if (start && typeof start === "object") { o = start; start = o.start; limit = o.limit; }
    else if (limit && typeof limit === "object") { o = limit; limit = o.limit; }
    const role = typeof o === "string" || Array.isArray(o) ? o : (o || {}).role;
    return this._rows(role).slice(start ?? -10).slice(0, limit ?? 10);
  },

  /** Find pattern (substring; a RegExp, or a regex source with {regex: true}) in the transcript; newest hits last.
   * Returns Hit objects with a snippet of 'context' chars around each match; read the whole
   * message with session.messages(hit.index, 1)[0].text. */
  search(pattern, options) {
    const o = options || {};
    const limit = o.limit ?? 20, context = o.context ?? 300;
    const isRegExp = pattern instanceof RegExp;
    const source = isRegExp ? pattern.source : o.regex ? String(pattern) : String(pattern).replace(/[.*+?^$(){}|\[\]\\]/g, "\\$&");
    const ignoreCase = isRegExp ? pattern.flags.includes("i") : !(o.caseSensitive ?? o.case ?? false);
    const rx = new RegExp(source, "g" + (ignoreCase ? "i" : "") + (isRegExp ? pattern.flags.replace(/[gi]/g, "") : ""));
    const hits = [];
    for (const m of this._rows(o.role)) {
      for (const match of m.text.matchAll(rx)) {
        const a = Math.max(0, match.index - Math.floor(context / 2));
        const b = Math.min(m.text.length, match.index + match[0].length + Math.floor(context / 2));
        hits.push(new Hit(m, m.text.slice(a, b)));
        if (match[0].length === 0) break; // an empty match says nothing more about this message
      }
    }
    return limit ? hits.slice(-limit) : hits;
  },
};
`;

/** Source that defines the helpers in the REPL, per language. */
export const PRELUDES: Record<Lang, string> = { python: PYTHON_PRELUDE, js: JS_PRELUDE };

const rest =
  "When you need an exact detail from earlier (a value, an ID, a command output, what the user asked for), look it up there instead of guessing or redoing the work.";

/** Guideline bullets for the REPL tool, per language. */
export const GUIDELINES: Record<Lang, string[]> = {
  python: [
    "Compaction summarizes old messages, but nothing is lost: in python, `session.search(pattern)` finds text anywhere in this session's full transcript (your messages, the user's messages, and every tool output, including parts that were compacted away), and `session.messages(start, limit, role=...)` returns whole messages (`.text`). " +
      rest,
  ],
  js: [
    "Compaction summarizes old messages, but nothing is lost: in js, `session.search(pattern)` finds text anywhere in this session's full transcript (your messages, the user's messages, and every tool output, including parts that were compacted away), and `session.messages(start, limit, {role})` returns whole messages (`.text`); both are synchronous and return arrays. " +
      rest,
  ],
};

export const history: Feature = {
  name: "history",
  summary: "session.search()/messages(): full transcript (incl. compacted messages) inside the REPL",
  requires: ["repl"],
  setup({ kernel, lang, context, replGuidelines }: RlmRuntime) {
    replGuidelines.push(...GUIDELINES[lang]);
    kernel.addPrelude("history", PRELUDES[lang]);
    kernel.registerHostFunction("history_rows", () => {
      const ctx = context();
      if (!ctx) throw new Error("session: no active pi session");
      return historyRows(ctx.sessionManager.getBranch() as any[]);
    });
  },
};
