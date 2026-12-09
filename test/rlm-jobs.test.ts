// rlm feature `jobs`: background commands, the finish message that wakes the agent, and the REPL helpers.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { RlmRuntime } from "../extensions/rlm/features.ts";
import { finishMessage, formatDuration, JobManager, jobs as jobsFeature, tailFile, type JobInfo } from "../extensions/rlm/features/jobs.ts";
import { Kernel } from "../extensions/rlm/kernel.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rlm-jobs-")));
const kernels: Kernel[] = [];
const cleanups: (() => void)[] = [];
after(async () => {
  cleanups.forEach((f) => f());
  await Promise.all(kernels.map((k) => k.shutdown()));
  rmSync(cwd, { recursive: true, force: true });
});

const manager = (onExit?: (j: JobInfo) => void) => {
  const m = new JobManager({ logDir: join(cwd, `logs-${Math.random().toString(36).slice(2)}`), onExit });
  cleanups.push(() => m.killAll());
  return m;
};

test("a job runs in the background, logs its output and reports its exit once", async () => {
  const exits: JobInfo[] = [];
  const m = manager((j) => exits.push(j));
  const t0 = Date.now();
  const started = m.start("echo out; echo err >&2; sleep 0.3; exit 3", { cwd });
  assert.ok(Date.now() - t0 < 200, "start returns at once");
  assert.equal(started.status, "running");
  const done = await m.wait(started.id);
  assert.equal(done.status, "failed");
  assert.equal(done.code, 3);
  assert.equal(exits.length, 1);
  assert.match(tailFile(done.log), /out\nerr/);
});

test("a command that leaves a background process does not keep the job running", async () => {
  const m = manager();
  const j = m.start("sleep 5 & echo started", { cwd });
  const done = await m.wait(j.id, 3000);
  assert.equal(done.status, "done");
  assert.ok(done.elapsedS < 3);
});

test("wait() with a timeout returns while the job still runs; kill() stops it without a finish message", async () => {
  const exits: JobInfo[] = [];
  const m = manager((j) => exits.push(j));
  const j = m.start("sleep 30", { cwd });
  assert.equal((await m.wait(j.id, 100)).status, "running");
  m.kill(j.id);
  const done = await m.wait(j.id, 5000);
  assert.equal(done.status, "killed");
  assert.equal(exits.length, 0);
  assert.deepEqual(m.list(false), []);
});

test("finishMessage names the job, its outcome, duration and the end of its log", async () => {
  const m = manager();
  const j = await m.wait(m.start("seq 1 50", { cwd, name: "count" }).id);
  const text = finishMessage(j, 3);
  assert.match(text, /^Background job \d+ count \(`seq 1 50`\) finished: exit 0 after \d+s\./);
  assert.match(text, /```\n48\n49\n50\n```$/);
  assert.equal(formatDuration(75), "1m15s");
  assert.equal(formatDuration(3700), "1h01m");
});

function harness(lang: "python" | "js") {
  const kernel = new Kernel({ cwd, lang, interruptGraceMs: 1000 });
  kernels.push(kernel);
  const sent: { message: any; options: any }[] = [];
  const handlers: Record<string, () => void> = {};
  const pi = { on: (event: string, fn: () => void) => { handlers[event] = fn; }, sendMessage: (message: any, options: any) => sent.push({ message, options }) };
  const runtime = { pi, lang, kernel, enabled: new Set(["repl", "jobs"]), context: () => ({ cwd, hasUI: false }), replGuidelines: [], replTool: {} } as unknown as RlmRuntime;
  jobsFeature.setup(runtime);
  cleanups.push(() => handlers.session_shutdown?.());
  return { kernel, sent, runtime };
}

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("python: bg() returns at once, and the finish message wakes the agent", async () => {
  const h = harness("python");
  assert.match(h.runtime.replGuidelines.join("\n"), /bg\(cmd\)/);
  const r = await h.kernel.execute('job = bg("sleep 0.3; echo built", name="build")\nprint(job.status, job.name)');
  assert.equal(r.status, "ok", r.output);
  assert.match(r.output, /running build/);
  await waitFor(() => h.sent.length === 1);
  const { message, options } = h.sent[0];
  assert.equal(message.customType, "rlm-job");
  assert.match(message.content, /Background job 1 build \(`sleep 0.3; echo built`\) finished: exit 0/);
  assert.match(message.content, /built/);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
  const after = await h.kernel.execute("print(job.status, job.code, job.tail().strip(), len(jobs()))\njob");
  assert.match(after.output, /done 0 built 1\n<Job 1 done code=0/);
});

test("python: wait(), notify=False and kill()", async () => {
  const h = harness("python");
  const r = await h.kernel.execute('a = bg("exit 2", notify=False).wait(5)\nb = bg("sleep 30")\nb.kill()\nimport time; time.sleep(0.3)\nprint(a.status, a.code, b.status)');
  assert.equal(r.status, "ok", r.output);
  assert.match(r.output, /failed 2 killed/);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(h.sent.length, 0);
});

test("js: await bg() and job.wait()", async () => {
  const h = harness("js");
  const r = await h.kernel.execute('const job = await bg("echo hi from js")\nconst info = await job.wait(5)\nconsole.log(info.status, (await job.tail()).trim(), (await jobs()).length)');
  assert.equal(r.status, "ok", r.output);
  assert.match(r.output, /done hi from js 1/);
  await waitFor(() => h.sent.length === 1);
});
