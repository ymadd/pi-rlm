// rlm feature `summary`: recent-state anchor and summarizer instructions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { recentStateAnchor, summaryInstructions } from "../extensions/rlm/features/summary.ts";

const a = (text: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });

test("recentStateAnchor picks the newest assistant text and keeps its tail", () => {
  assert.equal(recentStateAnchor([a("old"), { type: "message", message: { role: "user", content: "x" } }, a("new")]), "new");
  assert.equal(recentStateAnchor([a("only"), { type: "message", message: { role: "assistant", content: [{ type: "toolCall" }] } }]), "only");
  assert.equal(recentStateAnchor([]), undefined);
  const long = "x".repeat(1000) + "END".padStart(3000, "y");
  assert.equal(recentStateAnchor([a(long)])!.length, 2000);
  assert.ok(recentStateAnchor([a(long)])!.endsWith("END"));
});

test("summaryInstructions includes anchor and user focus", () => {
  const s = summaryInstructions("did step 3", "focus on tests");
  assert.match(s, /verbatim/);
  assert.match(s, /language the user writes in/);
  assert.match(s, /<newest-state>\ndid step 3\n<\/newest-state>/);
  assert.ok(s.endsWith("focus on tests"));
});

import { stripRecoverable, summaryWordBudget } from "../extensions/rlm/features/summary.ts";

test("summary budget scales with the window and recoverable section is stripped", () => {
  assert.equal(summaryWordBudget(64_000), 3840);
  assert.equal(summaryWordBudget(1_000_000), 9000);
  assert.equal(summaryWordBudget(10_000), 1200);
  assert.equal(stripRecoverable("## Goal\nx\n\n## Recoverable state\n- vars"), "## Goal\nx");
  assert.equal(stripRecoverable("## Goal\nx"), "## Goal\nx");
  const s = summaryInstructions(undefined, undefined, { wordBudget: 500, searchable: true });
  assert.match(s, /under about 500 words/);
  assert.match(s, /session\.search/);
});
