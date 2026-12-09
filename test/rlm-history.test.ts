// rlm feature `history`: transcript rows from session entries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { historyRows } from "../extensions/rlm/features/history.ts";

const msg = (id: string, message: any) => ({ type: "message", id, timestamp: "2026-01-01T00:00:00Z", message });

test("historyRows keeps every message, marks compacted ones, renders tool calls", () => {
  const entries = [
    { type: "session", id: "h" },
    msg("u1", { role: "user", content: [{ type: "text", text: "the code is X-7" }] }),
    msg("a1", { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "toolCall", name: "bash", arguments: { command: "ls" } }] }),
    msg("t1", { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "a.txt" }] }),
    msg("u2", { role: "user", content: "next" }),
    { type: "compaction", id: "c1", summary: "S", firstKeptEntryId: "u2" },
    msg("a2", { role: "assistant", content: [{ type: "text", text: "done" }] }),
  ];
  const rows = historyRows(entries);
  assert.deepEqual(rows.map((r) => [r.role, r.compacted]), [
    ["user", true], ["assistant", true], ["toolResult", true], ["user", false], ["compactionSummary", false], ["assistant", false],
  ]);
  assert.match(rows[1].text, /\[tool call bash\] \{"command":"ls"\}/);
  assert.equal(rows[2].toolName, "bash");
  assert.deepEqual(rows.map((r) => r.index), [0, 1, 2, 3, 4, 5]);
});
