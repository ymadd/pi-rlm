/**
 * Variant `repl-only`: the REPL is the main tool, as in Prime Agent. The built-in read, bash,
 * grep, find and ls tools are deactivated; edit and write stay. The tools remain registered, so
 * `/tools`-style extensions or `pi.setActiveTools()` can bring them back.
 */
import type { Feature, RlmRuntime } from "../features.ts";

export const REPLACED_TOOLS = ["read", "bash", "grep", "find", "ls"];

export const replOnly: Feature = {
  name: "repl-only",
  summary: "variant of repl: deactivate the built-in read/bash/grep/find/ls tools",
  variant: true,
  requires: ["repl"],
  setup({ pi }: RlmRuntime) {
    // session_start is the first point where the session's tool set exists (the factory runs before it).
    pi.on("session_start", () => {
      const active = pi.getActiveTools();
      const kept = active.filter((name) => !REPLACED_TOOLS.includes(name));
      if (kept.length !== active.length) pi.setActiveTools(kept);
    });
  },
};
