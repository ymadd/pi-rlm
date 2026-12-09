/**
 * Feature flags of the rlm extension. No pi imports at runtime, so tests can load it.
 *
 * `PI_RLM_FEATURES` is a comma-separated list of feature names. Unset or empty enables nothing,
 * and the extension then registers nothing. `all` enables every feature that is not a variant;
 * variants (such as `repl-only`) change how an existing feature behaves and are named explicitly.
 */
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Kernel, KernelLang } from "./kernel.ts";

/** Language of the REPL (`PI_RLM_LANG`). Helpers a feature adds to the REPL are declared once per language. */
export type Lang = KernelLang;

/** Name of the REPL tool for each language; guidance text refers to the tool by this name. */
export const TOOL_NAMES: Record<Lang, string> = { python: "python", js: "js" };

/** What a feature module gets to work with. */
export interface RlmRuntime {
  pi: ExtensionAPI;
  /** Language of the REPL. Host functions are shared; preludes and guidance are chosen by it. */
  lang: Lang;
  /** The session's kernel (process starts on first use). Features register host functions and preludes on it. */
  kernel: Kernel;
  /** Names of the enabled features, including variants. */
  enabled: ReadonlySet<string>;
  /** Context of the latest session/tool event, for host functions that need the model registry or session. */
  context(): ExtensionContext | undefined;
  /**
   * Extra guideline bullets for the REPL tool's system-prompt section, written for `lang`. Features
   * that add helpers push here in setup(); `repl` registers the tool after them (see FEATURES order).
   */
  replGuidelines: string[];
  /**
   * Hooks of the REPL tool that other features fill in setup() before `repl` registers the tool
   * (the `tools` feature: nested pi tool calls from REPL code).
   */
  replTool: ReplToolHooks;
}

/** One record per nested tool call a REPL cell made, for the TUI row. */
export interface NestedCall {
  name: string;
  args: string;
  status: "running" | "ok" | "error" | "cancelled";
  durationMs?: number;
  error?: string;
}

export interface ReplToolHooks {
  /** Extra fields of the REPL tool definition (exposure, reachesTools). */
  definition?: Pick<ToolDefinition, "exposure" | "reachesTools">;
  /** Model-facing description of the REPL tool for a loadout, given its base description, and declarations to hide. */
  loadout?(base: string, loadout: Parameters<NonNullable<ToolDefinition["prepareLoadout"]>>[0]): { description: string; hiddenDeclarations?: string[] };
  /** Turn values host functions attached to a cell (`ExecResult.attachments`) into extra content of the REPL result. */
  extraContent?(attachments: Record<string, unknown[]>): ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  /**
   * Host context for one REPL tool call: the kernel hands it to host functions the cell calls.
   * `onCalls` is told whenever the list of nested calls changes.
   */
  cellContext?(ctx: ExtensionToolContext, signal: AbortSignal | undefined, onCalls: (calls: NestedCall[]) => void): {
    hostContext: unknown;
    calls(): NestedCall[];
    /** The REPL call returned: abort nested calls still running and stop reporting. */
    finish(): void;
  };
}

export interface Feature {
  name: string;
  summary: string;
  /** Variants are not part of `all`. */
  variant?: boolean;
  /** Features this one needs; they are enabled along with it. */
  requires?: string[];
  /** Register tools, handlers, host functions and preludes. Called once per extension instance. */
  setup(runtime: RlmRuntime): void;
}

export interface FeatureSelection {
  /** Enabled feature names in registry order. */
  enabled: string[];
  /** Names in the flag that match no feature. */
  unknown: string[];
}

/** Resolve the value of `PI_RLM_FEATURES` against the known features. */
export function selectFeatures(raw: string | undefined, known: Pick<Feature, "name" | "variant" | "requires">[]): FeatureSelection {
  const wanted = new Set<string>();
  const unknown: string[] = [];
  const byName = new Map(known.map((f) => [f.name, f]));
  const enable = (name: string) => {
    if (wanted.has(name)) return;
    wanted.add(name);
    for (const dep of byName.get(name)?.requires ?? []) enable(dep);
  };
  for (const token of (raw ?? "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean)) {
    if (token === "all") known.filter((f) => !f.variant).forEach((f) => enable(f.name));
    else if (byName.has(token)) enable(token);
    else unknown.push(token);
  }
  return { enabled: known.map((f) => f.name).filter((name) => wanted.has(name)), unknown };
}
