// rlm Python kernel: exec semantics, output capture, interrupt, crash/restart, host-call bridge, shutdown.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { selectFeatures } from "../extensions/rlm/features.ts";
import { Kernel, type ExecResult } from "../extensions/rlm/kernel.ts";
import { clipOutput, formatExecResult, sumUsage } from "../extensions/rlm/output.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rlm-kernel-")));
const kernels: Kernel[] = [];
const newKernel = (options: Partial<ConstructorParameters<typeof Kernel>[0]> = {}) => {
  const k = new Kernel({ cwd, interruptGraceMs: 1000, ...options });
  kernels.push(k);
  return k;
};
after(async () => {
  await Promise.all(kernels.map((k) => k.shutdown()));
  rmSync(cwd, { recursive: true, force: true });
});

/** One kernel shared by the tests that do not kill it. */
const kernel = newKernel();
const run = (code: string, options = {}) => kernel.execute(code, options);
const ok = async (code: string, options = {}): Promise<ExecResult> => {
  const r = await run(code, options);
  assert.equal(r.status, "ok", r.output);
  return r;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
};

test("variables, imports and functions persist across execs; cwd is the session cwd", async () => {
  await ok("import os\ncounter = 1\ndef bump():\n    global counter\n    counter += 1\n    return counter");
  assert.equal((await ok("bump()")).output, "2\n");
  assert.equal((await ok("counter, os.getcwd()")).output, `(2, '${cwd}')\n`);
  assert.equal((await ok("__name__")).output, "'__main__'\n");
});

test("trailing expression is displayed with repr; None and `;` are not", async () => {
  assert.equal((await ok("x = 20\nx * 2 + 2")).output, "42\n");
  assert.equal((await ok("'text'")).output, "'text'\n");
  assert.equal((await ok("None")).output, "");
  assert.equal((await ok("x = 1")).output, "");
  assert.equal((await ok("x;")).output, "");
  assert.equal((await ok("print('a')\n[1, 2]")).output, "a\n[1, 2]\n");
  assert.equal((await ok("_")).output, "[1, 2]\n"); // last displayed value, as in the standard REPL
  const r = await ok("class Bad:\n    def __repr__(self): raise ValueError('nope')\nBad()");
  assert.match(r.output, /Bad object; repr\(\) raised ValueError: nope/);
});

test("top-level await runs on one persistent event loop", async () => {
  await ok("import asyncio\nasync def double(n):\n    await asyncio.sleep(0.01)\n    return n * 2");
  assert.equal((await ok("await double(21)")).output, "42\n");
  assert.equal((await ok("vals = await asyncio.gather(*[double(i) for i in range(3)])\nvals")).output, "[0, 2, 4]\n");
  // A task started in one cell keeps running after it and is awaitable from the next.
  await ok("bg = asyncio.create_task(double(50))");
  assert.equal((await ok("await bg")).output, "100\n");
  assert.equal((await ok("async with asyncio.Lock() as _l:\n    inside = True\ninside")).output, "True\n");
});

test("exceptions come back as a traceback without kernel frames", async () => {
  const r = await run("def boom():\n    return 1 / 0\nprint('before')\nboom()");
  assert.equal(r.status, "error");
  assert.deepEqual(r.error, { name: "ZeroDivisionError", message: "division by zero" });
  assert.match(r.output, /^before\nTraceback \(most recent call last\):\n {2}File "<cell \d+>", line 4, in <module>\n {4}boom\(\)/);
  assert.match(r.output, /File "<cell \d+>", line 2, in boom\n {4}return 1 \/ 0/);
  assert.match(r.output, /ZeroDivisionError: division by zero\n$/);
  assert.doesNotMatch(r.output, /kernel\.py/);

  const syntax = await run("def broken(:\n    pass");
  assert.equal(syntax.status, "error");
  assert.equal(syntax.error?.name, "SyntaxError");
  assert.match(syntax.output, /File "<cell \d+>", line 1\n {4}def broken\(:/);
  assert.doesNotMatch(syntax.output, /ast\.py|kernel\.py/);

  const chained = await run("try:\n    {}['k']\nexcept KeyError as e:\n    raise RuntimeError('wrapped') from e");
  assert.match(chained.output, /KeyError: 'k'[\s\S]*direct cause[\s\S]*RuntimeError: wrapped/);
  assert.doesNotMatch(chained.output, /kernel\.py/);

  // The kernel survives all of this, including sys.exit().
  const exit = await run("import sys\nsys.exit(3)");
  assert.equal(exit.error?.name, "SystemExit");
  assert.equal((await ok("counter")).output, "2\n");
});

test("stdout, stderr and output of child processes are captured per exec, in order", async () => {
  const r = await ok("import sys, subprocess\nprint('one')\nprint('two', file=sys.stderr)\nsys.stdout.buffer.write(b'three\\n')\nsubprocess.run(['echo', 'four'])\n'five'");
  assert.equal(r.output, "one\ntwo\nthree\nfour\n'five'\n");
  assert.equal((await ok("print('next')")).output, "next\n"); // nothing leaks into the next exec
  // print() that looks like protocol traffic is just output.
  assert.equal((await ok(`print('{"type": "result", "id": 1}')`)).output, '{"type": "result", "id": 1}\n');
});

test("heavy print is clipped in the kernel (head and tail kept) and the protocol stays intact", async () => {
  const r = await ok("for i in range(300_000):\n    print('line', i)\nbig = 'x' * 5_000_000\nprint(big)\n'done'", { maxOutputChars: 1000 });
  assert.equal(r.output.length, 2000);
  assert.ok(r.output.startsWith("line 0\nline 1\n"));
  assert.ok(r.output.endsWith("x\n'done'\n"));
  assert.ok(r.omittedChars > 5_000_000, String(r.omittedChars));
  assert.equal((await ok("len(big)")).output, "5000000\n"); // the data is still there, only the display was cut

  const huge = await ok("'y' * 3_000_000", { maxOutputChars: 2_000_000 }); // one multi-megabyte protocol line
  assert.equal(huge.output.length, 3_000_003);
});

test("timeout interrupts synchronous code; the kernel and its variables survive", async () => {
  const r = await run("import time\nkept = 'still here'\nn = 0\nwhile True:\n    n += 1\n    time.sleep(0.005)", { timeoutMs: 300 });
  assert.equal(r.status, "interrupted");
  assert.equal(r.interruptReason, "timeout");
  assert.match(r.output, /File "<cell \d+>", line 6, in <module>[\s\S]*KeyboardInterrupt\n$/);
  assert.ok(r.durationMs < 3000, String(r.durationMs));
  assert.equal((await ok("kept, n > 0, counter")).output, "('still here', True, 2)\n");
});

test("AbortSignal interrupts an awaiting cell and a running bash(); state is kept", async () => {
  const abortAfter = (ms: number) => {
    const c = new AbortController();
    setTimeout(() => c.abort(), ms);
    return c.signal;
  };
  const awaiting = await run("before_await = 1\nawait asyncio.sleep(60)\nafter_await = 1", { signal: abortAfter(200) });
  assert.equal(awaiting.status, "interrupted");
  assert.equal(awaiting.interruptReason, "aborted");
  assert.match(awaiting.output, /line 2, in <module>\n {4}await asyncio\.sleep\(60\)\nKeyboardInterrupt\n$/);
  assert.equal((await ok("before_await, 'after_await' in globals()")).output, "(1, False)\n");

  // bash() is killed with its whole process group when the cell is interrupted.
  const marker = join(cwd, "bash.pid");
  const shell = await run(`bash("echo $$ > ${marker}; sleep 60")`, { signal: abortAfter(400) });
  assert.equal(shell.status, "interrupted");
  const shellPid = Number((await ok(`open(${JSON.stringify(marker)}).read()`)).output.replace(/\D/g, ""));
  assert.ok(shellPid > 0);
  assert.ok(await until(() => !alive(shellPid)), "bash child still alive after interrupt");

  // Already aborted: the code does not run at all.
  const never = await run("ran_anyway = True", { signal: AbortSignal.abort() });
  assert.equal(never.status, "interrupted");
  assert.equal((await ok("'ran_anyway' in globals()")).output, "False\n");

  // A KeyboardInterrupt the code raises itself is an ordinary error, not an interrupt.
  const own = await run("raise KeyboardInterrupt");
  assert.equal(own.status, "error");
  assert.equal(own.error?.name, "KeyboardInterrupt");
});

test("code that ignores the interrupt gets the kernel killed, and the model is told", async () => {
  const k = newKernel({ interruptGraceMs: 200 });
  const r = await k.execute("import time\nwhile True:\n    try:\n        time.sleep(60)\n    except KeyboardInterrupt:\n        pass", { timeoutMs: 100 });
  assert.equal(r.status, "died");
  assert.match(r.diedReason ?? "", /ignored the interrupt/);
  const text = formatExecResult(r, { limit: 1000, timeoutS: 0.1 }).text;
  assert.match(text, /kernel died during this call after timing out[\s\S]*variables[\s\S]*lost/);
  const again = await k.execute("1 + 1");
  assert.equal(again.output, "2\n");
  assert.match(again.restartNotice ?? "", /ignored the interrupt/);
});

test("a crashed kernel restarts on the next use and says that variables were lost", async () => {
  const k = newKernel();
  assert.equal((await k.execute("secret = 42\nsecret")).output, "42\n");
  const first = k.pid!;
  const crash = await k.execute("import os\nos._exit(7)");
  assert.equal(crash.status, "died");
  assert.match(crash.diedReason ?? "", /exited with code 7/);
  assert.match(formatExecResult(crash, { limit: 1000 }).text, /All variables, imports and definitions are lost/);

  const next = await k.execute("'secret' in globals()");
  assert.equal(next.status, "ok");
  assert.equal(next.output, "False\n");
  assert.match(next.restartNotice ?? "", /previous Python kernel exited with code 7/);
  assert.match(formatExecResult(next, { limit: 1000 }).text, /^\[Fresh Python kernel: [^\n]*no longer exist[^\n]*\]\nFalse$/);
  assert.notEqual(k.pid, first);
  assert.equal((await k.execute("1")).restartNotice, undefined); // said once

  // Killed from outside while idle: noticed on the next call.
  process.kill(k.pid!, "SIGKILL");
  await until(() => k.pid === undefined);
  const afterKill = await k.execute("2");
  assert.equal(afterKill.output, "2\n");
  assert.match(afterKill.restartNotice ?? "", /killed by SIGKILL/);

  // State lost for a reason outside the kernel (e.g. a resumed session).
  const resumed = newKernel();
  resumed.markStateLost("the session was resumed");
  assert.equal((await resumed.execute("3")).restartNotice, "the session was resumed");
});

test("a missing interpreter fails with a clear message", async () => {
  const k = newKernel({ python: join(cwd, "no-such-python") });
  await assert.rejects(k.execute("1"), /Could not start the Python kernel[\s\S]*PI_RLM_PYTHON/);
});

test("host_call (sync) and ahost_call (async) reach TypeScript; errors raise in Python", async () => {
  assert.equal((await ok("host_call('ping', n=1, s='é')")).output, "{'pong': True, 'n': 1, 's': 'é'}\n");
  assert.equal((await ok("await ahost_call('ping')")).output, "{'pong': True}\n");

  kernel.registerHostFunction("add", async (params) => (params.a as number) + (params.b as number));
  kernel.registerHostFunction("fail", () => {
    throw new Error("host says no");
  });
  kernel.registerHostFunction("nothing", () => undefined);
  assert.equal((await ok("host_call('add', a=2, b=3) + await ahost_call('add', a=10, b=20)")).output, "35\n");
  assert.equal((await ok("host_call('nothing') is None")).output, "True\n");

  const failed = await run("host_call('fail')");
  assert.equal(failed.error?.name, "HostCallError");
  assert.match(failed.output, /HostCallError: fail: host says no/);
  assert.doesNotMatch(failed.output, /kernel\.py/);
  const caught = await ok("try:\n    await ahost_call('no_such_fn')\nexcept HostCallError as e:\n    print('caught', e)");
  assert.equal(caught.output, "caught unknown host function 'no_such_fn'\n");
  const unserializable = await run("host_call('ping', x=object())");
  assert.equal(unserializable.error?.name, "TypeError");
  assert.equal((await ok("host_call('ping')")).output, "{'pong': True}\n"); // bridge still works

  // From a worker thread, while the main thread waits.
  assert.equal((await ok("await asyncio.to_thread(host_call, 'add', a=1, b=1)")).output, "2\n");
});

test("concurrent async host calls overlap and return to the right callers", async () => {
  let inFlight = 0;
  let peak = 0;
  kernel.registerHostFunction("slow_square", async (params, _signal, call) => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 60 - (params.n as number) * 5)); // later calls finish first
    inFlight--;
    call.attach("usage", { input: 1, cost: { total: 0.5 } });
    return (params.n as number) ** 2;
  });
  const r = await ok("await asyncio.gather(*[ahost_call('slow_square', n=i) for i in range(8)])");
  assert.equal(r.output, "[0, 1, 4, 9, 16, 25, 36, 49]\n");
  assert.equal(peak, 8);
  // Host functions can attach data (such as token usage) to the cell that called them.
  assert.deepEqual(sumUsage(r.attachments.usage), { input: 8, cost: { total: 4 } });
  assert.equal(sumUsage((await ok("1")).attachments.usage), undefined);
});

test("hostContext is bound to the cell; calls from tasks of earlier cells are stale", async () => {
  const seen: { ctx: unknown; stale: boolean }[] = [];
  kernel.registerHostFunction("whoami", (_params, _signal, call) => {
    seen.push({ ctx: call.hostContext, stale: call.stale });
    return call.stale ? "stale" : (call.hostContext as string | undefined) ?? "none";
  });
  assert.equal((await ok("host_call('whoami')", { hostContext: "A" })).output, "'A'\n");
  assert.equal((await ok("await ahost_call('whoami')", { hostContext: "B" })).output, "'B'\n");
  assert.equal((await ok("host_call('whoami')")).output, "'none'\n");
  // Threads have no cell id: they count as the running cell.
  await ok("import asyncio");
  assert.equal((await ok("await asyncio.to_thread(host_call, 'whoami')", { hostContext: "C" })).output, "'C'\n");
  assert.equal((await ok("import threading\n_r = []\n_t = threading.Thread(target=lambda: _r.append(host_call('whoami')))\n_t.start(); _t.join()\n_r[0]", { hostContext: "T" })).output, "'T'\n");
  // A task the cell started but did not await keeps its cell id and calls during a later cell.
  await ok("_gate = asyncio.Event()\nasync def _late():\n    await _gate.wait()\n    return await ahost_call('whoami')\n_late_task = asyncio.ensure_future(_late())", { hostContext: "OLD" });
  assert.equal((await ok("_gate.set()\nawait _late_task", { hostContext: "NEW" })).output, "'stale'\n");
  assert.equal(seen.at(-1)?.ctx, undefined);
});

test("busy is true while a cell runs or waits in the queue", async () => {
  assert.equal(kernel.busy, false);
  const a = run("import time; time.sleep(0.2)");
  const b = run("1");
  assert.equal(kernel.busy, true);
  await Promise.all([a, b]);
  assert.equal(kernel.busy, false);
});

test("interrupting a cell aborts the host call it is waiting for", async () => {
  let aborted = 0;
  kernel.registerHostFunction("hang", (_params, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      aborted++;
      reject(new Error("aborted"));
    });
  }));
  for (const code of ["host_call('hang')", "await ahost_call('hang')"]) {
    const r = await run(code, { timeoutMs: 200 });
    assert.equal(r.status, "interrupted", r.output);
  }
  assert.ok(await until(() => aborted === 2), `aborted=${aborted}`);
  assert.equal((await ok("counter")).output, "2\n");
});

test("bash() runs a fresh shell and returns stdout, stderr, returncode", async () => {
  await ok("r = bash('echo out; echo err >&2; exit 3')");
  assert.equal((await ok("r.stdout, r.stderr, r.returncode, r.ok, r.timed_out")).output, "('out\\n', 'err\\n', 3, False, False)\n");
  assert.equal((await ok("r")).output, "<BashResult returncode=3 stdout=4 chars stderr=4 chars>\nout\n--- stderr ---\nerr\n");
  assert.equal((await ok("bash('pwd').stdout.strip() == os.getcwd()")).output, "True\n");
  // Shell state does not persist; the Python process environment does.
  assert.equal((await ok("bash('export RLM_T=1'); os.environ['RLM_U'] = 'u'; bash('echo [$RLM_T][$RLM_U]').stdout")).output, "'[][u]\\n'\n");
  const slow = await ok("t = bash('sleep 30', timeout=0.3)\nt.timed_out, t.ok, t.duration < 10");
  assert.equal(slow.output, "(True, False, True)\n");
  // Long output stays whole in the variable; only the repr is clipped.
  const long = await ok("big_r = bash('seq 1 20000')\nprint(len(big_r.stdout))\nbig_r");
  assert.match(long.output, /^108894\n<BashResult returncode=0 stdout=108894 chars stderr=0 chars>\n1\n2\n[\s\S]*more chars; full text in \.stdout[\s\S]*\n20000\n$/);
  assert.ok(long.output.length < 5000);
});

test("preludes run in every new kernel before the first cell", async () => {
  const k = newKernel();
  k.addPrelude("helpers", "def shout(s):\n    return host_call('ping', s=s.upper())['s']");
  assert.equal((await k.execute("shout('hi')")).output, "'HI'\n");
  await k.execute("os = None\nimport os as _os\n_os._exit(0)");
  const r = await k.execute("shout('again')");
  assert.equal(r.output, "'AGAIN'\n");
  assert.ok(r.restartNotice);

  const bad = newKernel();
  bad.addPrelude("broken", "raise RuntimeError('bad prelude')");
  await assert.rejects(bad.execute("1"), /prelude 'broken' failed[\s\S]*bad prelude/);
});

test("shutdown kills the kernel and everything it started; no orphans", async () => {
  const k = newKernel();
  writeFileSync(join(cwd, "child.py"), "import time\ntime.sleep(300)\n");
  const r = await k.execute("import subprocess, sys\nchild = subprocess.Popen([sys.executable, 'child.py'])\nchild.pid");
  const childPid = Number(r.output);
  const kernelPid = k.pid!;
  assert.ok(alive(childPid) && alive(kernelPid));
  const hung = k.execute("bash('sleep 300')"); // a cell still running at shutdown
  await new Promise((resolve) => setTimeout(resolve, 300));
  await k.shutdown();
  assert.equal((await hung).status, "died");
  assert.ok(await until(() => !alive(kernelPid) && !alive(childPid)), "kernel or child survived shutdown");
  assert.equal(k.pid, undefined);
  await k.shutdown(); // idempotent
  await assert.rejects(k.execute("1"), /shut down/);
});

test("clipOutput keeps head and tail and explains how to see the rest", () => {
  assert.deepEqual(clipOutput("short", 0, 100), { text: "short", omittedChars: 0 });
  const text = `${"a".repeat(500)}${"b".repeat(500)}`;
  const clipped = clipOutput(text, 0, 100);
  assert.equal(clipped.omittedChars, 900);
  assert.ok(clipped.text.startsWith(`${"a".repeat(60)}\n\n[... 900 characters omitted ...]\n\n${"b".repeat(40)}\n`));
  assert.match(clipped.text, /Output truncated: showing the first 60 and last 40 of 1000 characters[\s\S]*variables[\s\S]*slices/);
  // What the kernel already dropped is counted, and there is still exactly one gap.
  const twice = clipOutput(text, 10_000, 500);
  assert.equal(twice.omittedChars, 10_500);
  assert.equal(twice.text.match(/characters omitted/g)?.length, 1);
  assert.match(twice.text, /of 11000 characters/);
});

test("formatExecResult covers ok, empty, error, timeout and abort", () => {
  const base = { omittedChars: 0, durationMs: 1, attachments: {} };
  assert.equal(formatExecResult({ ...base, status: "ok", output: "42\n" }, { limit: 100 }).text, "42");
  assert.equal(formatExecResult({ ...base, status: "ok", output: "" }, { limit: 100 }).text, "(no output)");
  assert.equal(formatExecResult({ ...base, status: "error", output: "Traceback\nValueError: x\n" }, { limit: 100 }).text, "Traceback\nValueError: x");
  const timeout = formatExecResult({ ...base, status: "interrupted", interruptReason: "timeout", output: "partial\nKeyboardInterrupt\n" }, { limit: 100, timeoutS: 5 }).text;
  assert.match(timeout, /^partial\nKeyboardInterrupt\n\[Timed out after 5s[\s\S]*timeout_s[\s\S]*variables assigned before the interrupt are kept\.\]$/);
  const aborted = formatExecResult({ ...base, status: "interrupted", interruptReason: "aborted", output: "" }, { limit: 100 }).text;
  assert.match(aborted, /^\[Interrupted because the tool call was cancelled\./);
});

test("PI_RLM_FEATURES selects features; unset selects nothing; variants are not part of `all`", () => {
  const known = [{ name: "repl" }, { name: "repl-only", variant: true, requires: ["repl"] }, { name: "llm", requires: ["repl"] }];
  assert.deepEqual(selectFeatures(undefined, known), { enabled: [], unknown: [] });
  assert.deepEqual(selectFeatures(" ", known), { enabled: [], unknown: [] });
  assert.deepEqual(selectFeatures("repl", known).enabled, ["repl"]);
  assert.deepEqual(selectFeatures("all", known).enabled, ["repl", "llm"]);
  assert.deepEqual(selectFeatures(" REPL-only ,", known).enabled, ["repl", "repl-only"]); // requirement pulled in
  assert.deepEqual(selectFeatures("llm,bogus", known), { enabled: ["repl", "llm"], unknown: ["bogus"] });
});
