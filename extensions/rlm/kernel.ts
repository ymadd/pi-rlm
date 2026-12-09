/**
 * Host side of the persistent REPL kernel: kernel.py (Python) or kernel.mjs (JavaScript on Node or
 * Bun), chosen by `KernelOptions.lang`. See docs/rlm.md and docs/rlm-languages.md.
 *
 * One `Kernel` owns at most one kernel process, started lazily on the first `execute()`.
 * The two talk in JSON lines over dedicated pipes (child fds 3 and 4), so nothing the user
 * code prints can corrupt the protocol. Cells run one at a time. While a cell runs, kernel
 * code may call host functions registered here (`registerHostFunction`), also concurrently.
 *
 * This module imports only Node built-ins, so `node --test` can load it without pi.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Language of the REPL. */
export type KernelLang = "python" | "js";

/** What differs between the kernel processes; everything else in this file is shared. */
interface Backend {
  /** Name used in messages the model reads: "the Python kernel". */
  label: string;
  script: string;
  executable(options: KernelOptions): string;
  /** Appended to a failed start. */
  hint: string;
  /** How a running cell is interrupted: SIGINT, or an `interrupt` message on the request pipe. */
  interrupt: "signal" | "message";
  /**
   * The kernel leaves fds 1 and 2 to child processes (it captures its own output itself); the host
   * collects what arrives there and appends it to the cell's output.
   */
  rawOutput: boolean;
}

const BACKENDS: Record<KernelLang, Backend> = {
  python: {
    label: "Python",
    script: join(HERE, "kernel.py"),
    executable: (o) => o.executable ?? o.python ?? process.env.PI_RLM_PYTHON ?? "python3",
    hint: "Set PI_RLM_PYTHON to a Python >= 3.9 interpreter.",
    interrupt: "signal",
    rawOutput: false,
  },
  js: {
    label: "JavaScript",
    script: join(HERE, "kernel.mjs"),
    executable: (o) => o.executable ?? process.env.PI_RLM_JS_RUNTIME ?? "node",
    hint: "Set PI_RLM_JS_RUNTIME to a Node.js >= 22 (or Bun) executable.",
    interrupt: "message",
    rawOutput: true,
  },
};

/** Resolve the value of `PI_RLM_LANG`; undefined for a value that names no language. */
export function parseLang(raw: string | undefined): KernelLang | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "python" || value === "py") return "python";
  if (value === "js" || value === "javascript" || value === "node") return "js";
  return undefined;
}

/** How long a finished cell waits for the end marker of its raw fd 1/2 output. */
const RAW_BARRIER_WAIT_MS = 500;

export const DEFAULT_MAX_OUTPUT_CHARS = 20_000;

/** Passed to host functions; ties a call to the cell that made it. */
export interface HostCallContext {
  /**
   * Attach a value to the result of the cell that is running (`ExecResult.attachments[key]`).
   * Host functions that spend tokens attach their usage under "usage" so the tool can report it.
   */
  attach(key: string, value: unknown): void;
  /**
   * `ExecOptions.hostContext` of the cell that made the call (for example the pi tool context of
   * the `python` call that runs it). Undefined when the cell passed none, when no cell is running,
   * or when the call is `stale`.
   */
  hostContext?: unknown;
  /**
   * The call came from code of an earlier cell that is still running in the background (an
   * asyncio task or a promise the cell did not await), not from the cell that runs now.
   */
  stale: boolean;
}

/**
 * A function kernel code can call: Python `host_call(name, **params)` / `await ahost_call(...)`,
 * JavaScript `await hostCall(name, params)` / `hostCallSync(name, params)`.
 * The result must be JSON-serializable; a thrown error becomes a `HostCallError` in the kernel.
 * `signal` aborts when the caller in the kernel stops waiting (interrupt, cancellation) or the kernel dies.
 */
export type HostFunction = (params: Record<string, unknown>, signal: AbortSignal, call: HostCallContext) => unknown | Promise<unknown>;

export interface KernelOptions {
  /** Working directory of the kernel process; a function is read when the process starts. */
  cwd: string | (() => string);
  /** Language of the kernel. Default: python. */
  lang?: KernelLang;
  /** Python interpreter. Default: `$PI_RLM_PYTHON`, else `python3` on PATH. */
  python?: string;
  /** Program that runs the kernel script, for either language. Default for js: `$PI_RLM_JS_RUNTIME`, else `node` on PATH. */
  executable?: string;
  env?: NodeJS.ProcessEnv;
  /** How long to wait for the kernel to report ready. */
  startTimeoutMs?: number;
  /** After an interrupt: the interrupt is repeated after this long, and the kernel is killed after twice this long. */
  interruptGraceMs?: number;
}

export interface ExecOptions {
  /** Interrupt the cell after this long. */
  timeoutMs?: number;
  /** Interrupt the cell when aborted. */
  signal?: AbortSignal;
  /** The kernel keeps this many leading and this many trailing characters of output. */
  maxOutputChars?: number;
  /**
   * Value host functions see as `call.hostContext` while this cell runs. Bound to the cell, so
   * calls from other cells (queued ones, or background tasks of finished ones) never see it.
   */
  hostContext?: unknown;
}

export interface ExecResult {
  /**
   * ok: ran to the end. error: raised an exception. interrupted: stopped by timeout/abort, the
   * kernel and its variables survive. died: the kernel process is gone, variables are lost.
   */
  status: "ok" | "error" | "interrupted" | "died";
  /** stdout, stderr, the displayed value and the traceback, in the order they were written. */
  output: string;
  /** Characters the kernel dropped from the middle of `output` (it keeps the head and the tail). */
  omittedChars: number;
  error?: { name: string; message: string };
  interruptReason?: "timeout" | "aborted";
  diedReason?: string;
  /** Set when this cell ran in a fresh kernel after earlier state was lost. */
  restartNotice?: string;
  durationMs: number;
  /** Values host functions attached during this cell, by key. */
  attachments: Record<string, unknown[]>;
}

interface Cell {
  id: number;
  settle: (reply: KernelReply | { died: string }) => void;
  interruptReason?: "timeout" | "aborted";
  timers: NodeJS.Timeout[];
  attachments: Record<string, unknown[]>;
  maxOutput: number;
  hostContext?: unknown;
}

interface KernelReply {
  status: "ok" | "error" | "interrupted";
  output: string;
  omitted: number;
  error: { name: string; message: string } | null;
}

export class Kernel {
  private readonly options: KernelOptions;
  private readonly backend: Backend;
  /** Language of this kernel. */
  readonly lang: KernelLang;
  /** Raw fd 1/2 output of the kernel process not yet assigned to a cell (backends with `rawOutput`). */
  private raw = [
    { text: "", dropped: 0 },
    { text: "", dropped: 0 },
  ];
  /** A result that waits for the end marker of the cell's raw output. */
  private finishing: { cell: Cell; reply: KernelReply; barrier: string; timer: NodeJS.Timeout } | null = null;
  private readonly hostFunctions = new Map<string, HostFunction>();
  private readonly preludes = new Map<string, string>();
  private readonly hostCalls = new Map<number, AbortController>();
  private proc: ChildProcess | null = null;
  private requests: Writable | null = null;
  private onReady: (() => void) | null = null;
  private current: Cell | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Cells handed to execute() that have not finished yet (running or queued). */
  private inFlight = 0;
  private nextId = 1;
  private lostReason: string | null = null;
  private killReason: string | null = null;
  private stderrTail = "";
  private closed = false;
  /** The running process has executed user code, so it holds state worth mentioning when lost. */
  private dirty = false;
  private readonly killOnExit = () => this.killGroup(this.proc?.pid);

  constructor(options: KernelOptions) {
    this.options = options;
    this.lang = options.lang ?? "python";
    this.backend = BACKENDS[this.lang];
    this.registerHostFunction("ping", (params) => ({ pong: true, ...params }));
  }

  /** Pid of the running kernel process, if any. */
  get pid(): number | undefined {
    return this.proc?.pid;
  }

  /** Expose `fn` to kernel code as `host_call(name, ...)` / `await ahost_call(name, ...)` (JavaScript: `hostCall`, `hostCallSync`). */
  registerHostFunction(name: string, fn: HostFunction): void {
    this.hostFunctions.set(name, fn);
  }

  /**
   * Source (in the kernel's language) run in the user namespace every time a kernel process starts,
   * before any cell. Features use it to define wrappers around their host functions (e.g. `llm()`).
   */
  addPrelude(name: string, source: string): void {
    this.preludes.set(name, source);
  }

  /**
   * Record that variables the model may rely on no longer exist (e.g. the session was resumed in
   * a new pi process). The next `execute()` carries the notice.
   */
  markStateLost(reason: string): void {
    this.lostReason = reason;
  }

  /** Run one cell. Cells are serialized; a call waits for the ones before it. */
  execute(code: string, options: ExecOptions = {}): Promise<ExecResult> {
    this.inFlight++;
    const run = this.queue.then(() => this.executeNow(code, options)).finally(() => this.inFlight--);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * A cell is running or queued. A caller that runs code from inside a host function of this kernel
   * (for example a tool that the running cell called) must not queue behind that cell.
   */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /** Stop the kernel process and everything in its process group. Idempotent. */
  async shutdown(): Promise<void> {
    this.closed = true;
    const child = this.proc;
    if (!child) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    this.killReason = "was shut down";
    this.requests?.end(); // EOF: the kernel kills its bash() children and exits
    const timer = setTimeout(() => this.killGroup(child.pid), 1000);
    await exited;
    clearTimeout(timer);
    this.killGroup(child.pid); // anything the user code left behind in the kernel's group
  }

  // ---- cells -------------------------------------------------------------------------------------------------

  private async executeNow(code: string, options: ExecOptions): Promise<ExecResult> {
    if (this.closed) throw new Error(`The ${this.backend.label} kernel was shut down with its session.`);
    if (options.signal?.aborted) {
      return { status: "interrupted", interruptReason: "aborted", output: "", omittedChars: 0, durationMs: 0, attachments: {} };
    }
    await this.ensureStarted();
    const restartNotice = this.lostReason ?? undefined;
    this.lostReason = null;

    const started = Date.now();
    this.dirty = true;
    const { cell, reply } = this.sendCell(code, options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS, options.hostContext);
    const onAbort = () => this.interrupt(cell, "aborted");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) cell.timers.push(setTimeout(() => this.interrupt(cell, "timeout"), options.timeoutMs));
    let outcome: KernelReply | { died: string };
    try {
      outcome = await reply;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      for (const t of cell.timers) clearTimeout(t);
    }

    const base = { restartNotice, durationMs: Date.now() - started, attachments: cell.attachments };
    if ("died" in outcome) {
      return { ...base, status: "died", output: "", omittedChars: 0, diedReason: outcome.died, interruptReason: cell.interruptReason };
    }
    // "interrupted" only counts when we asked for it; a KeyboardInterrupt raised by the code itself is an error.
    const interrupted = outcome.status === "interrupted" && cell.interruptReason !== undefined;
    return {
      ...base,
      status: interrupted ? "interrupted" : outcome.status === "interrupted" ? "error" : outcome.status,
      output: outcome.output,
      omittedChars: outcome.omitted,
      error: outcome.error ?? undefined,
      interruptReason: interrupted ? cell.interruptReason : undefined,
    };
  }

  private sendCell(code: string, maxOutput: number, hostContext?: unknown): { cell: Cell; reply: Promise<KernelReply | { died: string }> } {
    const cell: Cell = { id: this.nextId++, settle: () => {}, timers: [], attachments: {}, maxOutput, hostContext };
    const reply = new Promise<KernelReply | { died: string }>((resolve) => {
      cell.settle = resolve;
    });
    this.current = cell;
    this.send({ type: "exec", id: cell.id, code, max_output: maxOutput });
    return { cell, reply };
  }

  /** Interrupt the kernel (SIGINT or an interrupt message); repeat once, then give up and kill it if the cell still does not end. */
  private interrupt(cell: Cell, reason: "timeout" | "aborted"): void {
    if (this.current !== cell || cell.interruptReason) return;
    cell.interruptReason = reason;
    const grace = this.options.interruptGraceMs ?? 3000;
    const sigint = () => {
      if (this.current !== cell || !this.proc?.pid) return;
      if (this.backend.interrupt === "message") {
        this.send({ type: "interrupt", id: cell.id });
        return;
      }
      try {
        process.kill(this.proc.pid, "SIGINT");
      } catch {}
    };
    sigint();
    cell.timers.push(setTimeout(sigint, grace));
    cell.timers.push(
      setTimeout(() => {
        if (this.current !== cell) return;
        this.kill(`was killed because the code ignored the interrupt for ${(2 * grace) / 1000}s`);
      }, 2 * grace),
    );
  }

  // ---- process -----------------------------------------------------------------------------------------------

  private async ensureStarted(): Promise<void> {
    if (this.proc) return;
    const backend = this.backend;
    const executable = backend.executable(this.options);
    const cwd = typeof this.options.cwd === "function" ? this.options.cwd() : this.options.cwd;
    this.stderrTail = "";
    this.killReason = null;
    this.dirty = false;
    this.raw = [
      { text: "", dropped: 0 },
      { text: "", dropped: 0 },
    ];
    // detached: its own session and process group, so shutdown can kill the whole tree and a
    // terminal Ctrl+C aimed at pi does not reach the kernel.
    const child = spawn(executable, [backend.script], {
      cwd,
      env: this.options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    });
    const fail = (why: string) => new Error(`Could not start the ${backend.label} kernel (${executable}): ${why}. ${backend.hint}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.killGroup(child.pid);
        reject(fail("it did not report ready in time"));
      }, this.options.startTimeoutMs ?? 20_000);
      const done = (error?: Error) => {
        clearTimeout(timer);
        this.onReady = null;
        error ? reject(error) : resolve();
      };
      child.once("error", (e) => done(fail(e.message)));
      child.once("exit", (code, signal) => done(fail(`it exited (${signal ?? `code ${code}`})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`)));
      this.onReady = () => done();
      if (child.pid === undefined) return; // spawn failed; "error" follows
      this.proc = child;
      this.requests = child.stdio[3] as Writable;
      this.requests.on("error", () => {}); // EPIPE when the kernel dies; the exit handler reports it
      child.once("exit", (code, signal) => this.onExit(child, code, signal));
      child.stderr?.on("data", (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000);
      });
      if (backend.rawOutput) {
        [child.stdout, child.stderr].forEach((stream, index) => {
          const decoder = new StringDecoder("utf8");
          stream?.on("data", (chunk: Buffer) => this.onRaw(child, index, decoder.write(chunk)));
        });
      } else {
        child.stdout?.resume();
      }
      readLines(child.stdio[4] as Readable, (line) => this.onLine(child, line));
      process.on("exit", this.killOnExit); // last resort if pi exits without session_shutdown
    });
    for (const [name, source] of this.preludes) {
      const { reply } = this.sendCell(source, DEFAULT_MAX_OUTPUT_CHARS);
      const outcome = await reply;
      if ("died" in outcome || outcome.status !== "ok") {
        this.kill("was stopped because a prelude failed");
        throw new Error(`${backend.label} kernel prelude '${name}' failed: ${"died" in outcome ? outcome.died : outcome.output}`);
      }
    }
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.proc !== child) return;
    this.proc = null;
    this.requests = null;
    process.off("exit", this.killOnExit);
    this.killGroup(child.pid); // stragglers in its process group
    for (const controller of this.hostCalls.values()) controller.abort();
    this.hostCalls.clear();
    const reason = this.killReason ?? (signal ? `was killed by ${signal}` : `exited with code ${code}`);
    this.killReason = null;
    if (!this.closed && this.dirty) this.lostReason = `the previous ${this.backend.label} kernel ${reason}`;
    if (this.finishing) clearTimeout(this.finishing.timer);
    this.finishing = null;
    const cell = this.current;
    this.current = null;
    cell?.settle({ died: reason });
  }

  /** Kill the running kernel; `reason` completes "the kernel ..." in what the model is told. */
  private kill(reason: string): void {
    this.killReason = reason;
    this.killGroup(this.proc?.pid);
  }

  private killGroup(pid: number | undefined): void {
    if (!pid) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }

  // ---- protocol ----------------------------------------------------------------------------------------------

  private send(message: unknown): void {
    this.requests?.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(child: ChildProcess, line: string): void {
    if (this.proc !== child || !line) return;
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    switch (message.type) {
      case "ready":
        this.onReady?.();
        break;
      case "result": {
        const cell = this.current;
        if (!cell || cell.id !== message.id) break;
        const reply: KernelReply = { status: message.status, output: message.output ?? "", omitted: message.omitted ?? 0, error: message.error ?? null };
        if (this.backend.rawOutput && typeof message.barrier === "string" && message.barrier) {
          // Raw output travels on other pipes than this frame: wait (briefly) until its end marker is in.
          const timer = setTimeout(() => this.finishRaw(true), RAW_BARRIER_WAIT_MS);
          this.finishing = { cell, reply, barrier: `${message.barrier}\n`, timer };
          this.finishRaw(false);
          break;
        }
        this.current = null;
        cell.settle(reply);
        break;
      }
      case "host_call":
        void this.runHostCall(message.id, String(message.name), message.params ?? {}, typeof message.cell === "number" ? message.cell : undefined);
        break;
      case "host_cancel":
        this.hostCalls.get(message.id)?.abort();
        break;
    }
  }

  // ---- raw output (fds 1 and 2 of the kernel process) ----------------------------------------------------------

  private onRaw(child: ChildProcess, index: number, text: string): void {
    if (this.proc !== child || !text) return;
    const raw = this.raw[index];
    raw.text += text;
    // Bounded memory: only the end is kept (the end marker of a cell is always at the end).
    const keep = Math.max(this.current?.maxOutput ?? DEFAULT_MAX_OUTPUT_CHARS, 1000);
    if (raw.text.length > 4 * keep) {
      raw.dropped += raw.text.length - keep;
      raw.text = raw.text.slice(-keep);
    }
    if (this.finishing) this.finishRaw(false);
  }

  /** Settle the finishing cell once both streams carry its end marker (or `force`), with the raw text before it appended. */
  private finishRaw(force: boolean): void {
    const finishing = this.finishing;
    if (!finishing) return;
    const ends = this.raw.map((raw) => raw.text.indexOf(finishing.barrier));
    if (!force && ends.some((end) => end < 0)) return;
    clearTimeout(finishing.timer);
    this.finishing = null;
    let text = "";
    let dropped = 0;
    this.raw.forEach((raw, i) => {
      const end = ends[i] < 0 ? raw.text.length : ends[i];
      text += raw.text.slice(0, end);
      dropped += raw.dropped;
      raw.text = ends[i] < 0 ? "" : raw.text.slice(end + finishing.barrier.length);
      raw.dropped = 0;
    });
    // Markers of earlier cells that were settled by the timeout.
    text = text.replace(/\x1e rlm-end [\d-]+ \x1e\n/g, "");
    const { cell, reply } = finishing;
    if (text.length > cell.maxOutput) {
      dropped += text.length - cell.maxOutput;
      text = text.slice(-cell.maxOutput);
    }
    if (this.current !== cell) return;
    this.current = null;
    cell.settle({ ...reply, output: reply.output + text, omitted: reply.omitted + dropped });
  }

  /**
   * `origin` is the id of the cell whose code made the call, when the kernel knows it (Python:
   * a context variable, so asyncio tasks inherit it; JavaScript: AsyncLocalStorage). Calls from
   * plain threads carry none and count as calls of the running cell.
   */
  private async runHostCall(id: number, name: string, params: Record<string, unknown>, origin?: number): Promise<void> {
    const fn = this.hostFunctions.get(name);
    if (!fn) {
      this.send({ type: "host_result", id, ok: false, error: { message: `unknown host function '${name}'` } });
      return;
    }
    const controller = new AbortController();
    this.hostCalls.set(id, controller);
    const child = this.proc;
    const running = this.current;
    const stale = origin !== undefined && running?.id !== origin;
    const cell = stale ? null : running;
    const call: HostCallContext = {
      attach: (key, value) => {
        if (cell) (cell.attachments[key] ??= []).push(value);
      },
      hostContext: cell?.hostContext,
      stale,
    };
    let reply: string;
    try {
      const value = await fn(params, controller.signal, call);
      reply = JSON.stringify({ type: "host_result", id, ok: true, value: value === undefined ? null : value });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      reply = JSON.stringify({ type: "host_result", id, ok: false, error: { message: `${name}: ${message}` } });
    } finally {
      this.hostCalls.delete(id);
    }
    if (this.proc === child) this.requests?.write(`${reply}\n`); // a restarted kernel reuses call ids
  }
}

/** Call `onLine` for every newline-terminated line of `stream`; lines may be megabytes long. */
function readLines(stream: Readable, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  stream.on("data", (chunk: Buffer) => {
    let text = decoder.write(chunk);
    for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n")) {
      parts.push(text.slice(0, nl));
      onLine(parts.join(""));
      parts = [];
      text = text.slice(nl + 1);
    }
    if (text) parts.push(text);
  });
  stream.on("error", () => {});
}
