/**
 * Feature `jobs`: background shell commands that report back when they finish.
 *
 * Python gets `bg(cmd)` → `Job` and `jobs()`; JavaScript gets `await bg(cmd)` and `await jobs()`. A job runs in the
 * host (not in the kernel), in its own process group, with stdout and stderr appended to a log file. When it ends,
 * the extension posts a message into the session (`pi.sendMessage(..., { triggerTurn: true })`) with the exit status
 * and the last lines of the log. An idle agent starts a new turn from it; a busy one gets it at the next step. So the
 * model starts long commands (builds, test suites, benchmarks, servers) and goes on, instead of waiting with `sleep`.
 *
 * Jobs belong to the pi session: they survive a kernel restart, and the ones still running are killed on
 * session_shutdown, like the kernel itself.
 *
 *   PI_RLM_JOBS_TAIL_LINES   log lines included in the finish message (default 20)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, statSync, fstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Feature, Lang, RlmRuntime } from "../features.ts";
import { envNumber } from "../output.ts";

export type JobStatus = "running" | "done" | "failed" | "killed";

export interface JobInfo {
  id: number;
  name: string;
  cmd: string;
  cwd: string;
  pid?: number;
  log: string;
  status: JobStatus;
  code?: number | null;
  signal?: string | null;
  startedAt: number;
  endedAt?: number;
  /** Seconds since start (until the end, for finished jobs). */
  elapsedS: number;
  notify: boolean;
}

interface Job extends Omit<JobInfo, "elapsedS"> {
  proc?: ChildProcess;
  done: Promise<void>;
  killedByUser?: boolean;
}

export interface JobManagerOptions {
  /** Directory for the log files (created on first use). */
  logDir: string;
  /** Called once when a job ends, with its final state. */
  onExit?(job: JobInfo): void;
  /** Called when the set of running jobs changes. */
  onChange?(running: number): void;
}

/** Last `lines` lines of a file, reading at most `maxBytes` from its end. */
export function tailFile(path: string, lines = 20, maxBytes = 64 * 1024): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let text = buf.toString("utf8");
    if (len < size) text = text.slice(text.indexOf("\n") + 1); // drop the partial first line
    const all = text.replace(/\n$/, "").split("\n");
    return all.slice(-Math.max(1, lines)).join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function formatDuration(s: number): string {
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** The message posted into the session when a job ends. */
export function finishMessage(job: JobInfo, tailLines: number): string {
  const what = job.name !== job.cmd ? `${job.name} (\`${clipLine(job.cmd)}\`)` : `\`${clipLine(job.cmd)}\``;
  const how =
    job.status === "done" ? "finished: exit 0" :
    job.status === "killed" ? `was killed${job.signal ? ` (${job.signal})` : ""}` :
    job.signal ? `failed: killed by ${job.signal}` : `failed: exit ${job.code}`;
  let size = 0;
  try { size = statSync(job.log).size; } catch {}
  const tail = tailFile(job.log, tailLines);
  return [
    `Background job ${job.id} ${what} ${how} after ${formatDuration(job.elapsedS)}.`,
    `Log: ${job.log} (${size} bytes)${tail ? `. Last lines:` : ", empty."}`,
    ...(tail ? ["```", tail, "```"] : []),
  ].join("\n");
}

const clipLine = (s: string, n = 120) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export class JobManager {
  private readonly jobs = new Map<number, Job>();
  private nextId = 1;
  private readonly opts: JobManagerOptions;
  constructor(opts: JobManagerOptions) {
    this.opts = opts;
  }

  private info(job: Job): JobInfo {
    const { proc: _p, done: _d, killedByUser: _k, ...rest } = job;
    return { ...rest, elapsedS: ((job.endedAt ?? Date.now()) - job.startedAt) / 1000 };
  }

  private running(): number {
    return [...this.jobs.values()].filter((j) => j.status === "running").length;
  }

  start(cmd: string, options: { name?: string; cwd: string; notify?: boolean }): JobInfo {
    if (!cmd.trim()) throw new Error("bg(): empty command");
    mkdirSync(this.opts.logDir, { recursive: true });
    const id = this.nextId++;
    const log = join(this.opts.logDir, `job-${id}.log`);
    const fd = openSync(log, "a");
    let proc: ChildProcess;
    try {
      // Own process group (detached) so kill() reaches the whole tree; output goes to the file, so no pipe can keep
      // anything waiting on us.
      proc = spawn("bash", ["-c", cmd], { cwd: options.cwd, detached: true, stdio: ["ignore", fd, fd], env: process.env });
    } finally {
      closeSync(fd);
    }
    proc.unref();
    let resolveDone!: () => void;
    const job: Job = {
      id, name: options.name || cmd, cmd, cwd: options.cwd, pid: proc.pid, log, status: "running",
      startedAt: Date.now(), notify: options.notify !== false, proc,
      done: new Promise<void>((r) => (resolveDone = r)),
    };
    this.jobs.set(id, job);
    const finish = (code: number | null, signal: string | null, error?: Error) => {
      if (job.status !== "running") return;
      job.endedAt = Date.now();
      job.code = code;
      job.signal = signal;
      job.status = job.killedByUser ? "killed" : code === 0 && !error ? "done" : "failed";
      job.proc = undefined;
      resolveDone();
      this.opts.onChange?.(this.running());
      if (!job.killedByUser) {
        try { this.opts.onExit?.(this.info(job)); } catch {}
      }
    };
    proc.on("exit", (code, signal) => finish(code, signal));
    proc.on("error", (e) => finish(null, null, e));
    this.opts.onChange?.(this.running());
    return this.info(job);
  }

  get(id: number): JobInfo {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no background job ${id}`);
    return this.info(job);
  }

  list(includeFinished = true): JobInfo[] {
    return [...this.jobs.values()].filter((j) => includeFinished || j.status === "running").map((j) => this.info(j));
  }

  /** Resolves with the job's state when it ends, or after `timeoutMs` (still running), or when `signal` aborts. */
  async wait(id: number, timeoutMs?: number, signal?: AbortSignal): Promise<JobInfo> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no background job ${id}`);
    if (job.status === "running") {
      await new Promise<void>((resolve) => {
        const t = timeoutMs !== undefined && timeoutMs >= 0 ? setTimeout(resolve, timeoutMs) : undefined;
        const onAbort = () => resolve();
        signal?.addEventListener("abort", onAbort, { once: true });
        job.done.then(() => {
          if (t) clearTimeout(t);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    return this.info(job);
  }

  /** SIGTERM to the job's process group, SIGKILL after `graceMs`. No finish message is posted for it. */
  kill(id: number, graceMs = 3000): JobInfo {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`no background job ${id}`);
    if (job.status === "running" && job.pid) {
      job.killedByUser = true;
      const pid = job.pid;
      try { process.kill(-pid, "SIGTERM"); } catch {}
      const t = setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch {} }, graceMs);
      t.unref();
      job.done.then(() => clearTimeout(t));
    }
    return this.info(job);
  }

  /** Kill every running job (session end). */
  killAll(): void {
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.pid) continue;
      job.killedByUser = true;
      try { process.kill(-job.pid, "SIGKILL"); } catch {}
    }
  }
}

const PYTHON_PRELUDE = String.raw`
class Job:
    """A background shell command started with bg(). Attributes: id, name, cmd, log (path of its output file)."""

    def __init__(self, info):
        self._info = info

    def _refresh(self, info=None):
        self._info = info if info is not None else host_call("job_status", id=self._info["id"])
        return self

    id = property(lambda self: self._info["id"])
    name = property(lambda self: self._info["name"])
    cmd = property(lambda self: self._info["cmd"])
    log = property(lambda self: self._info["log"])

    @property
    def status(self):
        """'running', 'done' (exit 0), 'failed' or 'killed'."""
        return self._refresh()._info["status"]

    @property
    def code(self):
        """Exit code once finished (None while running or when killed by a signal)."""
        return self._refresh()._info.get("code")

    def info(self):
        """All fields as a dict: status, code, signal, pid, elapsedS, ..."""
        return dict(self._refresh()._info)

    def tail(self, lines=20):
        """Last lines of the job's output so far."""
        return host_call("job_tail", id=self.id, lines=lines)

    def output(self):
        """The whole output so far."""
        with open(self.log, errors="replace") as f:
            return f.read()

    def wait(self, timeout=None):
        """Block until the job ends (or timeout seconds pass). Returns the job."""
        return self._refresh(host_call("job_wait", id=self.id, timeout_s=timeout))

    async def async_wait(self, timeout=None):
        """Async wait(): await it, e.g. with asyncio.gather over several jobs."""
        return self._refresh(await ahost_call("job_wait", id=self.id, timeout_s=timeout))

    def kill(self):
        """Stop the job (SIGTERM, then SIGKILL). No finish message is sent for a killed job."""
        return self._refresh(host_call("job_kill", id=self.id))

    def __repr__(self):
        i = self._refresh()._info
        extra = "" if i["status"] == "running" else f" code={i.get('code')}"
        return f"<Job {i['id']} {i['status']}{extra} {i['elapsedS']:.0f}s {i['name']!r} log={i['log']}>"


def bg(cmd, *, name=None, notify=True, cwd=None):
    """Run a shell command in the background and return a Job at once.

    Output goes to job.log. When the job ends you get a message in the conversation with its exit
    status and last output lines (notify=False: no message). Use it for anything that takes longer than
    about a minute: builds, test suites, benchmarks, servers.
    """
    return Job(host_call("job_start", cmd=str(cmd), name=name, notify=bool(notify), cwd=cwd))


def jobs(running_only=False):
    """Background jobs of this session (newest last)."""
    return [Job(i) for i in host_call("job_list", running_only=bool(running_only))]
`;

// No template literals in the JavaScript preludes: they are embedded in one here.
const JS_PRELUDE = String.raw`
function _rlmJob(info) {
  const id = info.id;
  return {
    id: id, name: info.name, cmd: info.cmd, log: info.log,
    /** All fields: status ('running' | 'done' | 'failed' | 'killed'), code, signal, pid, elapsedS, ... */
    info: function () { return __rlm.hostCall("job_status", { id: id }); },
    /** Last lines of the output so far. */
    tail: function (lines) { return __rlm.hostCall("job_tail", { id: id, lines: lines ?? 20 }); },
    /** Resolves when the job ends (or after timeoutS seconds) with its fields. */
    wait: function (timeoutS) { return __rlm.hostCall("job_wait", { id: id, timeout_s: timeoutS ?? null }); },
    /** Stop the job (SIGTERM, then SIGKILL). No finish message is sent for a killed job. */
    kill: function () { return __rlm.hostCall("job_kill", { id: id }); },
  };
}

/**
 * Run a shell command in the background; resolves at once to a job { id, name, cmd, log, info(), tail(), wait(), kill() }.
 * When it ends you get a message in the conversation with its exit status and last output lines.
 * options: { name, notify (default true), cwd }
 */
function bg(cmd, options) {
  const o = options || {};
  const p = __rlm.hostCall("job_start", { cmd: String(cmd), name: o.name ?? null, notify: o.notify !== false, cwd: o.cwd ?? null }).then(_rlmJob);
  return __rlm.awaitable("bg", p, ["id", "log", "wait", "tail", "kill"]);
}

/** Background jobs of this session (newest last). */
function jobs(options) {
  const o = options || {};
  return __rlm.hostCall("job_list", { running_only: !!o.runningOnly }).then(function (list) { return list.map(_rlmJob); });
}
`;

export const PRELUDES: Record<Lang, string> = { python: PYTHON_PRELUDE, js: JS_PRELUDE };

export const GUIDELINES: Record<Lang, string[]> = {
  python: [
    "For shell commands that take longer than about a minute (builds, test suites, benchmarks, installs, servers), start them in the background with `job = bg(cmd)` inside python and keep working; when the job ends you receive a message with its exit status and last output lines, and you continue from there. Do not poll with `sleep`. `job.tail()`, `job.status`, `job.wait(timeout)`, `job.kill()` and `jobs()` inspect or control jobs; the full output is in the file `job.log`.",
  ],
  js: [
    "For shell commands that take longer than about a minute (builds, test suites, benchmarks, installs, servers), start them in the background with `const job = await bg(cmd)` inside js and keep working; when the job ends you receive a message with its exit status and last output lines, and you continue from there. Do not poll with sleeps. `await job.tail()`, `await job.info()`, `await job.wait(timeoutS)`, `await job.kill()` and `await jobs()` inspect or control jobs; the full output is in the file `job.log`.",
  ],
};

export const jobs: Feature = {
  name: "jobs",
  summary: "bg(cmd): background shell commands that post a message (and wake the agent) when they finish",
  requires: ["repl"],
  setup({ pi, kernel, lang, context, replGuidelines }: RlmRuntime) {
    const tailLines = Math.max(1, Math.floor(envNumber(process.env.PI_RLM_JOBS_TAIL_LINES, 20)));
    const logDir = join(tmpdir(), "pi-rlm-jobs", `${process.pid}-${Date.now().toString(36)}`);
    const setStatus = (running: number) => {
      try {
        const ctx = context();
        if (ctx?.hasUI) ctx.ui.setStatus("rlm-jobs", running ? `jobs: ${running} running` : undefined);
      } catch {}
    };
    const manager = new JobManager({
      logDir,
      onChange: setStatus,
      onExit(job) {
        if (!job.notify) return;
        try {
          pi.sendMessage(
            { customType: "rlm-job", content: finishMessage(job, tailLines), display: true, details: job },
            { triggerTurn: true, deliverAs: "steer" },
          );
        } catch {}
      },
    });

    replGuidelines.push(...GUIDELINES[lang]);
    kernel.addPrelude("jobs", PRELUDES[lang]);

    const id = (params: Record<string, unknown>) => {
      const n = Number(params.id);
      if (!Number.isInteger(n)) throw new Error("job id must be an integer");
      return n;
    };
    kernel.registerHostFunction("job_start", (params) => {
      const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : context()?.cwd ?? process.cwd();
      return manager.start(String(params.cmd ?? ""), { name: typeof params.name === "string" ? params.name : undefined, cwd, notify: params.notify !== false });
    });
    kernel.registerHostFunction("job_status", (params) => manager.get(id(params)));
    kernel.registerHostFunction("job_list", (params) => manager.list(!params.running_only));
    kernel.registerHostFunction("job_tail", (params) => {
      const job = manager.get(id(params));
      return tailFile(job.log, Math.max(1, Math.floor(Number(params.lines) || 20)));
    });
    kernel.registerHostFunction("job_wait", (params, signal) => {
      const t = params.timeout_s;
      return manager.wait(id(params), typeof t === "number" && t >= 0 ? t * 1000 : undefined, signal);
    });
    kernel.registerHostFunction("job_kill", (params) => manager.kill(id(params)));

    pi.on("session_shutdown", () => manager.killAll());
  },
};
