/**
 * Process-wide handle to the active RLM REPL kernel so sibling extensions (such as agy's MCP bridge)
 * can run cells in the exact same interpreter and share variables, imports, and host functions.
 *
 * The handle lives on globalThis, not in this module: separately installed packages (`@ymadd/pi-rlm` and
 * `@ymadd/pi-agy`, which bundles its own copy of this file) load separate module instances, and they must still
 * find each other. `protocol` guards against an incompatible copy: a consumer ignores a handle whose protocol
 * differs from its own.
 * No Pi runtime imports so plain `node --test` can load it directly.
 */
import type { Kernel, KernelLang } from "./kernel.ts";

/** Bump when SharedRepl or the parts of Kernel that consumers call (execute, busy) change incompatibly. */
export const SHARED_REPL_PROTOCOL = 1;

export interface SharedRepl {
  lang: KernelLang;
  kernel: Kernel;
  outputLimit: number;
  defaultTimeoutS: number;
  /** Keep the host context aligned with the active caller turn (for llm()/session.* host calls). */
  setContext(ctx: any): void;
}

const KEY = Symbol.for("pi.rlm.sharedRepl");

interface Slot {
  protocol: number;
  repl: SharedRepl;
}

export function registerSharedRepl(repl: SharedRepl | undefined) {
  const g = globalThis as any;
  if (repl) g[KEY] = { protocol: SHARED_REPL_PROTOCOL, repl } satisfies Slot;
  else delete g[KEY];
}

export function getSharedRepl(): SharedRepl | undefined {
  const slot = (globalThis as any)[KEY] as Slot | undefined;
  return slot?.protocol === SHARED_REPL_PROTOCOL ? slot.repl : undefined;
}

/** Remove the handle only if it still points at `kernel`, so one instance's shutdown cannot clear another's. */
export function unregisterSharedRepl(kernel: Kernel) {
  const slot = (globalThis as any)[KEY] as Slot | undefined;
  if (slot?.repl.kernel === kernel) delete (globalThis as any)[KEY];
}

// ---- rlm's public API for other extensions -------------------------------------------------------------------

/** Bump when RlmApi changes incompatibly. */
export const RLM_API_PROTOCOL = 1;

/**
 * What rlm offers to other extensions without importing its files (they may come from another package): the
 * extension factory, so hosts of child sessions (fleet, swarm, loop, strata workers) can give children the REPL,
 * and the tool names that factory registers. Read it with
 * `globalThis[Symbol.for("pi.rlm.api")]` and check `protocol === 1`.
 */
export interface RlmApi {
  protocol: number;
  extension: (pi: any) => void;
  toolNames(): string[];
}

const API_KEY = Symbol.for("pi.rlm.api");

export function registerRlmApi(api: Omit<RlmApi, "protocol">) {
  (globalThis as any)[API_KEY] = { protocol: RLM_API_PROTOCOL, ...api } satisfies RlmApi;
}
