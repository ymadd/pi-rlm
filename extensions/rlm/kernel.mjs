#!/usr/bin/env node
/**
 * Persistent JavaScript kernel for the pi `rlm` extension (see docs/rlm.md, docs/rlm-languages.md).
 * The JavaScript counterpart of kernel.py; runs under Node (>= 22) and, with limits, under Bun.
 *
 * One long-lived process per pi session. The host (extensions/rlm/kernel.ts) talks to it in JSON
 * lines over two dedicated pipes, never over stdout:
 *
 *   fd 3  host -> kernel   {"type": "exec", "id", "code", "max_output"}
 *                          {"type": "host_result", "id", "ok", "value" | "error"}
 *                          {"type": "interrupt", "id"}            (instead of the SIGINT kernel.py gets)
 *   fd 4  kernel -> host   {"type": "ready", "pid", "runtime"}
 *                          {"type": "result", "id", "status", "output", "omitted", "error", "duration_s", "barrier"}
 *                          {"type": "host_call", "id", "name", "params"}
 *                          {"type": "host_cancel", "id"}
 *
 * Execution semantics follow the Node REPL: every cell runs in the process's global scope with
 * top-level `await`; top-level const/let/var/function/class/import declarations become globals, so
 * they persist (and may be redeclared); the value of a trailing expression is displayed with
 * util.inspect; console output is captured per exec.
 *
 * Threads:
 *   main    the event loop; cells run here
 *   reader  a worker that reads fd 3 and forwards messages to main. Because it does not depend on
 *           main, it can (a) wake a main thread that waits synchronously for a host-call reply
 *           (hostCallSync) and (b) act as the interrupt watchdog: when main does not acknowledge an
 *           interrupt it is stuck in synchronous code, and the worker terminates that code through
 *           the inspector (Runtime.terminateExecution), which keeps the globals.
 *
 * Node built-ins only, plus the vendored acorn parser.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { Console } from "node:console";
import fs from "node:fs";
import { builtinModules, createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";
import vm from "node:vm";
import { isMainThread, MessageChannel, receiveMessageOnPort, Worker, workerData } from "node:worker_threads";

const REQUEST_FD = 3;
const RESPONSE_FD = 4;
const DEFAULT_MAX_OUTPUT = 20000;
const KERNEL_URL = import.meta.url;
const KERNEL_PATH = fileURLToPath(KERNEL_URL);
const KERNEL_DIR = path.dirname(KERNEL_PATH);
/** Slots of the Int32Array shared by the two threads. */
const SEQ = 0; // bumped by the reader for every message it posts (wakes a synchronous wait in main)
const CELL = 1; // id of the cell that is running, 0 when none
const ACK = 2; // bumped by main when it has seen an interrupt
const TERMINATED = 3; // id of the cell whose synchronous code the reader terminated
/** How long the reader waits for main to acknowledge an interrupt before it terminates the running code. */
const WATCHDOG_MS = 300;
const IS_BUN = typeof process.versions.bun === "string";

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => void Atomics.wait(sleepCell, 0, 0, ms);

/** Pids of all descendants of `pid` (Linux /proc; empty elsewhere). */
function descendants(pid) {
  const out = [];
  try {
    for (const task of fs.readdirSync(`/proc/${pid}/task`)) {
      const kids = fs.readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").split(/\s+/).filter(Boolean).map(Number);
      for (const kid of kids) out.push(kid, ...descendants(kid));
    }
  } catch {}
  return out;
}

function killDescendants() {
  for (const pid of descendants(process.pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

// ============================================================================================== reader thread

function reader() {
  const { shared, port } = workerData;
  const flag = new Int32Array(shared);
  const post = (message) => {
    port.postMessage(message);
    Atomics.add(flag, SEQ, 1);
    Atomics.notify(flag, SEQ);
  };

  let session = null;
  /** An inspector session to the main thread, or null where there is none (Bun). */
  const connect = async () => {
    if (IS_BUN) return null;
    try {
      if (!session) {
        const inspector = await import("node:inspector");
        const s = new inspector.Session();
        s.connectToMainThread();
        session = s;
      }
    } catch {}
    return session;
  };

  const onInterrupt = (id) => {
    const ackBefore = Atomics.load(flag, ACK);
    post({ type: "interrupt", id });
    setTimeout(async () => {
      const stuck = () => Atomics.load(flag, ACK) === ackBefore && Atomics.load(flag, CELL) === id;
      if (!stuck()) return; // main saw the interrupt, or the cell ended
      // Main is stuck in synchronous code, or in a blocking native call such as execSync.
      killDescendants(); // lets a blocking child-process call return
      const inspector = await connect(); // without one, the host kills the kernel after its grace period
      if (!inspector || !stuck()) return;
      // Stop whatever JavaScript the main thread is running right now; its globals are untouched.
      Atomics.store(flag, TERMINATED, id);
      inspector.post("Runtime.terminateExecution", () => {});
      post({ type: "terminated", id });
    }, WATCHDOG_MS);
  };

  const exit = () => {
    post({ type: "eof" }); // main kills its bash() process groups and exits, if it is responsive
    setTimeout(() => {
      killDescendants();
      process.kill(process.pid, "SIGKILL");
    }, 500);
  };

  const decoder = new StringDecoder("utf8");
  let parts = [];
  const onLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "interrupt") onInterrupt(message.id);
    else if (message.type === "shutdown") exit();
    else post(message);
  };
  // Node: a socket, not fs.createReadStream, because a thread-pool thread blocked in read() would keep
  // the process from exiting when user code ends it. Bun cannot wrap an inherited pipe in a socket.
  const stream = IS_BUN ? fs.createReadStream(null, { fd: REQUEST_FD, highWaterMark: 1 << 16 }) : new net.Socket({ fd: REQUEST_FD, readable: true, writable: false });
  stream.on("data", (chunk) => {
    let text = decoder.write(chunk);
    for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n")) {
      parts.push(text.slice(0, nl));
      onLine(parts.join(""));
      parts = [];
      text = text.slice(nl + 1);
    }
    if (text) parts.push(text);
  });
  stream.on("end", exit); // the host closed the pipe or died
  stream.on("error", exit);
}

// ============================================================================================== main thread

async function main() {
  const acorn = await import("./vendor/acorn.mjs");
  const realExit = process.exit.bind(process);
  const shared = new SharedArrayBuffer(16);
  const flag = new Int32Array(shared);
  const { port1: port, port2: readerPort } = new MessageChannel();

  // ---- protocol out ----------------------------------------------------------------------------------------

  /** Write one frame to the host, synchronously and whole, so frames are never torn. */
  const send = (message) => {
    const data = Buffer.from(`${JSON.stringify(message)}\n`); // throws here for values JSON cannot express
    let offset = 0;
    while (offset < data.length) {
      try {
        offset += fs.writeSync(RESPONSE_FD, data, offset);
      } catch (error) {
        if (error?.code === "EAGAIN") sleepSync(2);
        else shutdown(); // the host is gone
      }
    }
  };
  const realStderr = (text) => {
    try {
      fs.writeSync(2, text);
    } catch {}
  };

  // ---- output capture --------------------------------------------------------------------------------------

  /** Output of the current exec in arrival order: keeps the first `limit` and the last `limit` characters. */
  const capture = {
    limit: DEFAULT_MAX_OUTPUT,
    head: [],
    headLen: 0,
    tail: [],
    tailLen: 0,
    total: 0,
    write(text) {
      if (!text) return;
      this.total += text.length;
      const room = this.limit - this.headLen;
      if (room > 0) {
        const part = text.slice(0, room);
        this.head.push(part);
        this.headLen += part.length;
        text = text.slice(room);
      }
      if (text) {
        this.tail.push(text);
        this.tailLen += text.length;
        while (this.tailLen - this.tail[0].length >= this.limit) this.tailLen -= this.tail.shift().length;
      }
    },
    take() {
      const head = this.head.join("");
      const tail = this.tail.length ? this.tail.join("").slice(-this.limit) : "";
      const omitted = this.total - head.length - tail.length;
      this.head = [];
      this.tail = [];
      this.headLen = this.tailLen = this.total = 0;
      return { output: head + tail, omitted };
    },
  };

  const captureStream = () => {
    const decoder = new StringDecoder("utf8");
    const stream = new Writable({
      decodeStrings: false,
      write(chunk, _encoding, callback) {
        capture.write(typeof chunk === "string" ? chunk : decoder.write(chunk));
        callback();
      },
    });
    stream.isTTY = false;
    stream.columns = 120;
    stream.on("error", () => {});
    return stream;
  };
  const stdout = captureStream();
  const stderr = captureStream();
  // console.* and process.stdout/stderr write into the capture. The real fds 1 and 2 stay pipes to the
  // host, which collects what child processes with inherited stdio write there.
  try {
    Object.defineProperty(process, "stdout", { value: stdout, configurable: true, writable: true, enumerable: true });
    Object.defineProperty(process, "stderr", { value: stderr, configurable: true, writable: true, enumerable: true });
  } catch {}
  const INSPECT = { depth: 4, maxArrayLength: 200, maxStringLength: 20000, breakLength: 120 };
  try {
    globalThis.console = new Console({ stdout, stderr, inspectOptions: INSPECT });
  } catch {
    const format = (args) => `${args.map((a) => (typeof a === "string" ? a : inspect(a, INSPECT))).join(" ")}\n`;
    for (const name of ["log", "info", "debug", "warn", "error", "trace", "dir"]) console[name] = (...args) => capture.write(format(args));
  }

  // ---- host calls ------------------------------------------------------------------------------------------

  class HostCallError extends Error {
    constructor(message) {
      super(message);
      this.name = "HostCallError";
    }
  }
  class Interrupted extends Error {
    constructor(message = "the cell was interrupted") {
      super(message);
      this.name = "Interrupted";
    }
  }

  let nextCallId = 1;
  /** call id -> { resolve, reject } of host calls without a reply yet */
  const pending = new Map();
  const state = { current: null, queue: [], running: false, cellNumber: 0, cellLines: 0, closing: false };
  /**
   * Id of the cell whose code runs. Promises and callbacks a cell starts keep it after the cell
   * ended, so host calls send it along and the host treats calls from earlier cells as stale.
   */
  const cellScope = new AsyncLocalStorage();
  const callMessage = (id, name, params) => {
    const message = { type: "host_call", id, name: String(name), params };
    const cell = cellScope.getStore();
    if (typeof cell === "number") message.cell = cell;
    return message;
  };

  /** Call a host (TypeScript) function; resolves to its JSON result. Many may be in flight at once. */
  const hostCall = (name, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextCallId++;
      pending.set(id, { resolve, reject });
      try {
        send(callMessage(id, name, params));
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });

  /**
   * Call a host function and block until it returns (for cheap lookups such as the transcript, so
   * helpers built on it need no `await`). The reader thread wakes this thread when the reply is in.
   */
  const hostCallSync = (name, params = {}) => {
    const id = nextCallId++;
    let reply = null;
    pending.set(id, { resolve: (value) => (reply = { value }), reject: (error) => (reply = { error }) });
    try {
      send(callMessage(id, name, params));
      while (!reply) {
        const seen = Atomics.load(flag, SEQ);
        drainPort();
        if (reply) break;
        if (state.current?.interruptRequested) {
          send({ type: "host_cancel", id });
          throw new Interrupted();
        }
        Atomics.wait(flag, SEQ, seen, 1000);
      }
    } finally {
      pending.delete(id);
    }
    if (reply.error) throw reply.error;
    return reply.value;
  };

  const onHostResult = (message) => {
    const call = pending.get(message.id);
    if (!call) return; // the caller was interrupted and no longer waits
    pending.delete(message.id);
    if (message.ok) call.resolve(message.value ?? null);
    else call.reject(new HostCallError(String(message.error?.message ?? "host call failed")));
  };

  const cancelHostCalls = () => {
    for (const [id, call] of [...pending]) {
      pending.delete(id);
      try {
        send({ type: "host_cancel", id });
      } catch {}
      call.reject(new Interrupted());
    }
  };

  // ---- bash() ----------------------------------------------------------------------------------------------

  const children = new Set(); // pids (= process group ids) of running bash() commands
  const PREVIEW_CHARS = 4000;
  const SHELL = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"].find((p) => fs.existsSync(p)) ?? "/bin/sh";
  const killGroup = (pid) => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  };
  const preview = (text, attr) => {
    if (text.length <= PREVIEW_CHARS) return text;
    const half = PREVIEW_CHARS / 2;
    return `${text.slice(0, half)}\n... [${text.length - 2 * half} more chars; full text in .${attr}] ...\n${text.slice(-half)}`;
  };

  /** Result of `await bash(cmd)`. Displaying it shows the output (clipped); the full text stays in the fields. */
  class BashResult {
    constructor(command, out, err, code, timedOut, duration) {
      this.command = command;
      this.stdout = out;
      this.stderr = err;
      this.code = code;
      this.timedOut = timedOut;
      this.duration = duration;
    }
    get ok() {
      return this.code === 0 && !this.timedOut;
    }
    /** stdout followed by stderr */
    get output() {
      return this.stdout + this.stderr;
    }
    [inspect.custom]() {
      const status = this.timedOut ? `timed out after ${this.duration.toFixed(0)}s` : `code=${this.code}`;
      const parts = [`<BashResult ${status} stdout=${this.stdout.length} chars stderr=${this.stderr.length} chars>`];
      if (this.stdout) parts.push(preview(this.stdout, "stdout").replace(/\n+$/, ""));
      if (this.stderr) parts.push("--- stderr ---", preview(this.stderr, "stderr").replace(/\n+$/, ""));
      return parts.join("\n");
    }
  }

  /**
   * A promise that explains itself when it is used without `await` (printed, concatenated, or a
   * result field read from it), the usual slip when a helper is asynchronous.
   */
  const awaitable = (name, promise, fields = []) => {
    const hint = `${name}() returns a Promise: write \`await ${name}(...)\``;
    const fail = () => {
      throw new TypeError(hint);
    };
    const define = (key, descriptor) => Object.defineProperty(promise, key, { configurable: true, enumerable: false, ...descriptor });
    define("toString", { value: fail });
    define("toJSON", { value: fail });
    define(inspect.custom, { value: () => `<pending Promise; ${hint}>` });
    for (const field of fields) define(field, { get: fail });
    return promise;
  };

  /**
   * Run `cmd` in a fresh shell process; resolves to a BashResult ({stdout, stderr, code, ...}).
   * Shell state does not persist between calls; process.chdir() and process.env do. `timeout` is in
   * seconds; on timeout or interrupt the whole process group is killed. No stdin.
   */
  const bash = (cmd, options = {}) => {
    if (typeof cmd !== "string") throw new TypeError("bash() expects the command as a string");
    const timeout = typeof options === "number" ? options : (options?.timeout ?? 300);
    const started = performance.now();
    const promise = new Promise((resolve, reject) => {
      const child = spawn(SHELL, ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"], detached: true }); // own process group
      if (child.pid === undefined) {
        child.once("error", reject);
        return;
      }
      children.add(child.pid);
      const out = [];
      const err = [];
      child.stdout.on("data", (chunk) => out.push(chunk));
      child.stderr.on("data", (chunk) => err.push(chunk));
      let timedOut = false;
      let settled = false;
      let lateTimer;
      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(lateTimer);
        children.delete(child.pid);
        const exit = code ?? -(os.constants.signals[signal] ?? os.constants.signals.SIGKILL);
        const text = (chunks) => Buffer.concat(chunks).toString("utf8");
        resolve(new BashResult(cmd, text(out), text(err), exit, timedOut, (performance.now() - started) / 1000));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid);
        // A detached grandchild may still hold the pipes: do not wait for "close" forever.
        lateTimer = setTimeout(() => finish(child.exitCode, child.signalCode ?? "SIGKILL"), 5000);
      }, Math.max(0, timeout) * 1000);
      child.once("error", (error) => {
        settled = true;
        clearTimeout(timer);
        children.delete(child.pid);
        reject(error);
      });
      child.once("close", finish);
    });
    return awaitable("bash", promise, ["stdout", "stderr", "code", "ok", "output"]);
  };

  // ---- cells: source transform -----------------------------------------------------------------------------

  const walk = (node, visit) => {
    if (!node || typeof node.type !== "string") return;
    visit(node);
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) for (const item of value) walk(item, visit);
      else if (value && typeof value === "object") walk(value, visit);
    }
  };

  /**
   * Rewrite a cell so that it can run as the body of an async arrow function in the global scope
   * and still behave like a script that persists:
   *   - top-level const/let/var and class declarations become assignments to globals,
   *   - top-level function declarations are also assigned to globalThis,
   *   - static imports become `await import()`; every import() resolves relative to the cwd,
   *   - a trailing expression statement is returned (and displayed by the caller), unless it is an assignment.
   * Edits keep every line on its line, so stack traces point at the cell's own line numbers.
   */
  const transform = (source) => {
    const comments = []; // [start, end] of every comment
    const ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, onComment: (_block, _text, start, end) => comments.push([start, end]) });
    const edits = []; // { start, end, text }; non-overlapping
    const replace = (start, end, text) => edits.push({ start, end, text });
    const insert = (at, text) => edits.push({ start: at, end: at, text });
    const blank = (start, end) => replace(start, end, source.slice(start, end).replace(/[^\n]/g, " "));
    const hoisted = [];
    let displays = false;

    const declaration = (node) => {
      if (node.type === "VariableDeclaration" && ["var", "let", "const"].includes(node.kind)) {
        replace(node.start, node.start + node.kind.length, `;${" ".repeat(node.kind.length - 1)}`);
        for (const d of node.declarations) {
          const pattern = d.id.type !== "Identifier";
          if (pattern) insert(d.start, "(");
          if (!d.init) insert(d.end, " = undefined");
          if (pattern) insert(d.end, ")");
        }
        insert(node.end, ";");
      } else if (node.type === "FunctionDeclaration" && node.id) {
        hoisted.push(node.id.name);
      } else if (node.type === "ClassDeclaration" && node.id) {
        insert(node.start, `;${node.id.name} = `);
        insert(node.end, ";");
      }
    };

    const importDeclaration = (node) => {
      const spec = `await __rlm.import(${JSON.stringify(node.source.value)})`;
      const named = [];
      let namespace = null;
      for (const s of node.specifiers) {
        if (s.type === "ImportNamespaceSpecifier") namespace = s.local.name;
        else if (s.type === "ImportDefaultSpecifier") named.push(`default: ${s.local.name}`);
        else named.push(`${s.imported.type === "Identifier" ? s.imported.name : JSON.stringify(s.imported.value)}: ${s.local.name}`);
      }
      let code;
      if (namespace && named.length) code = `;${namespace} = ${spec}; ({ ${named.join(", ")} } = ${namespace});`;
      else if (namespace) code = `;${namespace} = ${spec};`;
      else if (named.length) code = `;({ ${named.join(", ")} } = ${spec});`;
      else code = `;${spec};`;
      const lines = source.slice(node.start, node.end).split("\n").length - 1;
      replace(node.start, node.end, code + "\n".repeat(lines));
    };

    ast.body.forEach((node, i) => {
      if (node.type === "ImportDeclaration") return importDeclaration(node);
      if (node.type === "ExportNamedDeclaration" && node.declaration) {
        blank(node.start, node.declaration.start);
        return declaration(node.declaration);
      }
      if (node.type === "ExportDefaultDeclaration") {
        blank(node.start, node.declaration.start);
        return declaration(node.declaration);
      }
      if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") return blank(node.start, node.end);
      if (node.type === "ExpressionStatement" && i === ast.body.length - 1 && node.expression.type !== "AssignmentExpression") {
        // `return (` goes to the end of the previous line when the expression starts its own line, so
        // that columns in a stack trace stay the cell's (unless that line ends inside a comment).
        const lineStart = source.lastIndexOf("\n", node.start - 1);
        const ownLine = lineStart >= 0 && source.slice(lineStart + 1, node.start).trim() === "" && !comments.some(([start, end]) => start < lineStart && lineStart <= end);
        insert(ownLine ? lineStart : node.start, ownLine ? ";return (" : "return (");
        // The closing parenthesis takes the place of the statement's semicolon, on a line of its own
        // because the expression may end in a line comment.
        if (source[node.end - 1] === ";") replace(node.end - 1, node.end, "\n)");
        else insert(node.end, "\n)");
        displays = true;
        return;
      }
      declaration(node);
    });

    walk(ast, (node) => {
      if (node.type === "ImportExpression") replace(node.start, node.start + "import".length, "__rlm.import");
      else if (node.type === "MetaProperty" && node.meta.name === "import") replace(node.start, node.end, "__rlm.meta");
    });

    // Apply the edits back to front. Insertions at one position keep the order they were made in.
    const ordered = edits.map((e, order) => ({ ...e, order })).sort((a, b) => b.start - a.start || b.end - a.end || b.order - a.order);
    let code = source;
    for (const e of ordered) code = code.slice(0, e.start) + e.text + code.slice(e.end);
    const prefix = hoisted.map((name) => `globalThis.${name} = ${name};`).join(" ");
    // Node: the cell starts on the second line of the script and runCell() compiles it with lineOffset -1,
    // so lines and columns are the cell's. Bun ignores lineOffset: there the cell starts on the first line.
    return { code: `(async () => { void 0; ${prefix}${IS_BUN ? " " : "\n"}${code}\n})`, displays };
  };

  // ---- cells: errors and display ---------------------------------------------------------------------------

  const isKernelFrame = (line) =>
    /^\s+at /.test(line) && (line.includes(KERNEL_URL) || line.includes(KERNEL_PATH) || line.includes(KERNEL_DIR + path.sep + "vendor") || /node:internal\/|node:vm:|\(native\)|\bat native\b/.test(line));

  /** The wrapper's own frame: a position after the last line of the cell that is running. */
  const isWrapperFrame = (line) => {
    const m = /^\s+at (?:async )?<cell (\d+)>:(\d+):\d+$/.exec(line);
    return m !== null && Number(m[1]) === state.cellNumber && Number(m[2]) > state.cellLines;
  };

  const formatError = (error, source) => {
    if (error instanceof SyntaxError && error.loc && typeof error.pos === "number" && source !== undefined) {
      // From the parser: show the offending line, as node does.
      const line = source.split("\n")[error.loc.line - 1] ?? "";
      const message = String(error.message).replace(/ \(\d+:\d+\)$/, "");
      return `<cell ${state.cellNumber}>:${error.loc.line}\n${line}\n${" ".repeat(error.loc.column)}^\nSyntaxError: ${message}\n`;
    }
    if (error === null || (typeof error !== "object" && typeof error !== "function")) return `Uncaught ${inspect(error)}\n`;
    let text;
    try {
      text = error instanceof Error ? inspect(error, { depth: 3, maxStringLength: 2000 }) : `Uncaught ${inspect(error, { depth: 3 })}`;
    } catch {
      text = `${error?.name ?? "Error"}: ${error?.message ?? ""}`;
    }
    return `${text.split("\n").filter((line) => !isKernelFrame(line) && !isWrapperFrame(line)).join("\n")}\n`;
  };

  const display = (value) => {
    if (value === undefined) return;
    try {
      globalThis._ = value;
    } catch {}
    let text;
    try {
      text = inspect(value, typeof value === "string" ? { maxStringLength: Infinity } : INSPECT);
    } catch (error) {
      text = `<${typeof value}; inspect() threw ${error?.name ?? "an error"}: ${error?.message ?? error}>`;
    }
    capture.write(`${text}\n`);
  };

  // ---- cells: run ------------------------------------------------------------------------------------------

  const runCell = async (request) => {
    const started = performance.now();
    const cell = { id: request.id, interruptRequested: false, onInterrupt: null };
    const interrupted = new Promise((resolve) => (cell.onInterrupt = () => resolve({ interrupted: true })));
    state.cellNumber++;
    state.current = cell;
    capture.limit = Math.max(1, Math.floor(request.max_output || DEFAULT_MAX_OUTPUT));
    Atomics.store(flag, CELL, cell.id);

    const source = String(request.code ?? "");
    state.cellLines = source.split("\n").length;
    let status = "ok";
    let error = null;
    const fail = (thrown, src) => {
      status = "error";
      error = { name: String(thrown?.name ?? (thrown === null ? "null" : typeof thrown)), message: String(thrown?.message ?? (typeof thrown === "object" ? "" : thrown)) };
      capture.write(formatError(thrown, src));
    };
    try {
      const { code, displays } = transform(source);
      const script = new vm.Script(code, { filename: `<cell ${state.cellNumber}>`, lineOffset: -1 });
      // The script only evaluates to the cell's function, which is then called from a microtask of
      // its own: outside the vm call and with no kernel frame below it. That is what lets the reader
      // thread terminate synchronous code safely: the termination unwinds just that microtask, and
      // this function is left waiting in the race below.
      const run = script.runInThisContext();
      const settled = new Promise((resolve) => queueMicrotask(() => resolve(cellScope.run(cell.id, run))));
      const outcome = await Promise.race([
        settled.then(
          (value) => ({ value }),
          (thrown) => ({ thrown }),
        ),
        interrupted,
      ]);
      if (outcome.interrupted) {
        status = "interrupted";
        error = { name: "Interrupted", message: "" };
        // What the cell was waiting for is cancelled; code after that `await` does not get its value.
        cancelHostCalls();
        for (const pid of children) killGroup(pid);
        const sync = Atomics.load(flag, TERMINATED) === cell.id;
        capture.write(sync ? "Interrupted: the running synchronous code was terminated.\n" : "Interrupted while the cell was waiting at an `await`.\n");
      } else if ("thrown" in outcome) {
        fail(outcome.thrown);
      } else if (displays) {
        display(outcome.value);
      }
    } catch (thrown) {
      fail(thrown, source); // syntax error, or a throw before the first await of the transform itself
    }

    state.current = null;
    Atomics.store(flag, CELL, 0);
    // What child processes wrote straight to fd 1/2 travels to the host on those pipes; the marker
    // tells the host where this cell's share ends.
    const barrier = `\x1e rlm-end ${process.pid}-${cell.id} \x1e`;
    for (const fd of [1, 2]) {
      try {
        fs.writeSync(fd, `${barrier}\n`);
      } catch {}
    }
    const { output, omitted } = capture.take();
    send({ type: "result", id: cell.id, status, output, omitted, error, duration_s: Math.round(performance.now() - started) / 1000, barrier });
  };

  const pump = async () => {
    if (state.running) return;
    state.running = true;
    try {
      while (state.queue.length) await runCell(state.queue.shift());
    } finally {
      state.running = false;
    }
  };

  // ---- messages from the reader ----------------------------------------------------------------------------

  function shutdown() {
    if (state.closing) return;
    state.closing = true;
    for (const pid of children) killGroup(pid);
    killDescendants();
    realExit(0);
  }

  const dispatch = (message) => {
    switch (message?.type) {
      case "exec":
        state.queue.push(message);
        setImmediate(pump); // never start a cell from inside a synchronous host-call wait
        break;
      case "host_result":
        onHostResult(message);
        break;
      case "interrupt": {
        Atomics.add(flag, ACK, 1);
        const cell = state.current;
        if (cell && cell.id === message.id) {
          cell.interruptRequested = true;
          cell.onInterrupt();
        }
        break;
      }
      case "terminated": {
        const cell = state.current;
        if (cell && cell.id === message.id) cell.onInterrupt();
        break;
      }
      case "eof":
        shutdown();
        break;
    }
  };
  function drainPort() {
    for (let item = receiveMessageOnPort(port); item; item = receiveMessageOnPort(port)) dispatch(item.message);
  }
  port.on("message", dispatch);
  setInterval(() => {}, 1 << 30); // keeps the event loop alive on runtimes where the port alone does not

  // ---- globals of user code --------------------------------------------------------------------------------

  const cwdFile = () => path.join(process.cwd(), "__repl__.js");
  /** import() for cells: relative specifiers and packages resolve from the cwd, not from this file. */
  const rlmImport = async (specifier, options) => {
    const spec = String(specifier);
    if (spec.startsWith("node:") || builtinModules.includes(spec) || /^(bun|file|data|https?):/.test(spec)) return import(spec, options);
    if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec)) return import(pathToFileURL(path.resolve(process.cwd(), spec)).href, options);
    let resolved;
    try {
      resolved = createRequire(cwdFile()).resolve(spec);
    } catch {
      return import(spec, options); // let the loader report it (or find an ESM-only package)
    }
    return import(path.isAbsolute(resolved) ? pathToFileURL(resolved).href : resolved, options);
  };

  let baseline = new Set();
  const describe = (value) => {
    if (value === null) return "null";
    const type = typeof value;
    if (type === "string") return `string, length ${value.length}`;
    if (type === "function") return /^class\b/.test(Function.prototype.toString.call(value)) ? "class" : "function";
    if (type !== "object") return type;
    const name = value.constructor?.name ?? "Object";
    if (Array.isArray(value) || ArrayBuffer.isView(value)) return `${name}, length ${value.length}`;
    if (value instanceof Map || value instanceof Set) return `${name}, size ${value.size}`;
    if (name === "Object") return `Object, ${Object.keys(value).length} keys`;
    return name;
  };
  /** Globals the user code defined: `name (type, size)` lines for the compaction summary. */
  const listVariables = (max = 60) => {
    const out = [];
    for (const key of Object.getOwnPropertyNames(globalThis)) {
      if (key.startsWith("_") || baseline.has(key)) continue;
      let text;
      try {
        text = describe(globalThis[key]);
      } catch {
        text = "?";
      }
      out.push(`${key} (${text})`);
      if (out.length >= max) break;
    }
    return out;
  };

  const rlm = {
    hostCall,
    hostCallSync,
    awaitable,
    import: rlmImport,
    get meta() {
      return { url: pathToFileURL(cwdFile()).href, dirname: process.cwd(), filename: cwdFile() };
    },
    listVariables,
    /** Everything defined so far (builtins, helpers of the preludes) is not a user variable. */
    markBaseline() {
      baseline = new Set(Object.getOwnPropertyNames(globalThis));
    },
  };
  const hidden = (key, value) => Object.defineProperty(globalThis, key, { value, writable: true, configurable: true, enumerable: false });
  hidden("__rlm", rlm);
  hidden("bash", bash);
  hidden("BashResult", BashResult);
  hidden("hostCall", hostCall);
  hidden("hostCallSync", hostCallSync);
  hidden("HostCallError", HostCallError);
  Object.defineProperty(globalThis, "require", {
    configurable: true,
    get: () => createRequire(cwdFile()), // follows process.chdir()
    set(value) {
      hidden("require", value);
    },
  });
  // As in the Node REPL: built-in modules are there without an import (`fs`, `path`, `os`, ...).
  for (const name of builtinModules) {
    if (name.startsWith("_") || name.includes("/") || name.includes(":") || name in globalThis) continue;
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: false,
      get() {
        const module = createRequire(KERNEL_PATH)(`node:${name}`);
        hidden(name, module);
        return module;
      },
      set(value) {
        hidden(name, value);
      },
    });
  }
  rlm.markBaseline();

  // ---- process ---------------------------------------------------------------------------------------------

  process.exit = (code) => {
    const error = new Error(`process.exit(${code ?? ""}) was called; it is ignored and the kernel keeps running`);
    error.name = "ProcessExit";
    throw error;
  };
  process.on("SIGINT", () => {}); // interrupts arrive as messages
  process.on("SIGTERM", shutdown);
  // Errors of code that outlived its cell (timers, forgotten promises) are output, not a crash.
  process.on("unhandledRejection", (reason) => capture.write(`Unhandled promise rejection: ${formatError(reason)}`));
  process.on("uncaughtException", (error) => capture.write(`Uncaught exception in a callback: ${formatError(error)}`));

  const worker = new Worker(new URL(KERNEL_URL), { workerData: { shared, port: readerPort }, transferList: [readerPort], stdout: false, stderr: false });
  worker.on("error", (error) => {
    realStderr(`rlm kernel: reader thread failed: ${error?.stack ?? error}\n`);
    shutdown();
  });
  send({ type: "ready", pid: process.pid, runtime: IS_BUN ? `bun ${process.versions.bun}` : `node ${process.versions.node}` });
}

if (isMainThread) await main();
else reader();
