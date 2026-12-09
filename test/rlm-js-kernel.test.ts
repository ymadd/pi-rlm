// rlm JavaScript kernel (PI_RLM_LANG=js): exec semantics, output capture, interrupt, crash/restart, host-call bridge,
// and the JavaScript helpers of the llm, history and summary features. Mirrors rlm-kernel.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { historyRows, PRELUDES as HISTORY_PRELUDES } from "../extensions/rlm/features/history.ts";
import { PRELUDES as LLM_PRELUDES } from "../extensions/rlm/features/llm.ts";
import { VARIABLES } from "../extensions/rlm/features/summary.ts";
import { Kernel, parseLang, type ExecResult } from "../extensions/rlm/kernel.ts";
import { clipOutput, formatExecResult, sumUsage } from "../extensions/rlm/output.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rlm-js-kernel-")));
const kernels: Kernel[] = [];
const newKernel = (options: Partial<ConstructorParameters<typeof Kernel>[0]> = {}) => {
  const k = new Kernel({ cwd, lang: "js", interruptGraceMs: 1000, ...options });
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
const abortAfter = (ms: number) => {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
};

test("PI_RLM_LANG values", () => {
  assert.equal(parseLang(undefined), "python");
  assert.equal(parseLang(" Python "), "python");
  assert.equal(parseLang("js"), "js");
  assert.equal(parseLang("JavaScript"), "js");
  assert.equal(parseLang("cobol"), undefined);
  assert.equal(kernel.lang, "js");
});

test("declarations, imports and functions persist across execs; cwd is the session cwd", async () => {
  await ok("const base = 1\nlet counter = base, unset\nvar legacy = 'v'\nfunction bump() { counter += 1; return counter }\nclass Box { constructor(v) { this.v = v } }");
  assert.equal((await ok("bump()")).output, "2\n");
  assert.equal((await ok("[counter, legacy, unset, new Box(3).v, process.cwd()]")).output, `[ 2, 'v', undefined, 3, '${cwd}' ]\n`);
  // Redeclaring a const or a class in a later cell is fine, as in a notebook.
  assert.equal((await ok("const base = 10; class Box { get v() { return 'new' } }\n[base, new Box().v]")).output, "[ 10, 'new' ]\n");
  // Destructuring, several declarators, exports.
  assert.equal((await ok("const { a, b: [c, ...rest] } = { a: 1, b: [2, 3, 4] }, d = 5\nexport const e = 6;\n[a, c, rest, d, e]")).output, "[ 1, 2, [ 3, 4 ], 5, 6 ]\n");
  // No semicolons: the rewritten declarations must not merge with the neighbouring lines.
  assert.equal((await ok("let p = 1\nconst [q] = [2]\nclass K {}\nconst s = `${p}${q}`\nfunction g() {}\n;[p, q, s].length")).output, "3\n");
  // Block-scoped declarations stay local.
  assert.equal((await ok("{ const inner = 1 }\nfor (const i of [1]) {}\ntypeof inner + typeof i")).output, "'undefinedundefined'\n");
});

test("static and dynamic imports, require and builtin globals work; relative paths resolve from the cwd", async () => {
  assert.equal((await ok("import fsm, { readFileSync as rf } from 'node:fs'\nimport * as p from 'node:path'\n[typeof fsm.readFileSync, typeof rf, p.basename('/a/b')]")).output, "[ 'function', 'function', 'b' ]\n");
  assert.equal((await ok("p.sep")).output, "'/'\n"); // the import is still there
  assert.equal((await ok("const o = require('node:os'); [typeof o.cpus, typeof fs.readFileSync, typeof path.join, typeof child_process.execSync]")).output, "[ 'function', 'function', 'function', 'function' ]\n");
  writeFileSync(join(cwd, "mod.mjs"), "export const answer = 42; export default 'dflt';\n");
  writeFileSync(join(cwd, "cjs.cjs"), "module.exports = { kind: 'cjs' };\n");
  assert.equal((await ok("import dflt, { answer } from './mod.mjs'\nconst m = await import('./mod.mjs');\n[dflt, answer, m.answer, require('./cjs.cjs').kind]")).output, "[ 'dflt', 42, 42, 'cjs' ]\n");
  assert.equal((await ok("import.meta.dirname === process.cwd()")).output, "true\n");
  const missing = await run("import x from 'no-such-package-xyz'");
  assert.equal(missing.status, "error");
  assert.match(missing.output, /no-such-package-xyz/);
});

test("trailing expression is displayed with util.inspect; undefined and assignments are not", async () => {
  assert.equal((await ok("const x = 20\nx * 2 + 2")).output, "42\n");
  assert.equal((await ok("'text'")).output, "'text'\n");
  assert.equal((await ok("undefined")).output, "");
  assert.equal((await ok("null")).output, "null\n");
  assert.equal((await ok("let w = 1")).output, "");
  assert.equal((await ok("w = 2")).output, "");
  assert.equal((await ok("w;")).output, "2\n"); // a statement semicolon is not a suppressor in JavaScript
  assert.equal((await ok("console.log('a')\n;[1, 2]")).output, "a\n[ 1, 2 ]\n");
  assert.equal((await ok("_")).output, "[ 1, 2 ]\n"); // last displayed value, as in the node REPL
  assert.equal((await ok("({ a: 1, b: { c: [1, 2] } })")).output, "{ a: 1, b: { c: [ 1, 2 ] } }\n");
  assert.equal((await ok("x // trailing comment")).output, "20\n");
  assert.equal((await ok("new Map([['k', 1]])")).output, "Map(1) { 'k' => 1 }\n");
  const r = await ok("({ [Symbol.for('nodejs.util.inspect.custom')]() { throw new Error('nope') } })");
  assert.match(r.output, /inspect\(\) threw Error: nope/);
  // Edits inside the trailing expression compose with the one around it.
  assert.equal((await ok("typeof import.meta.url;")).output, "'string'\n");
  assert.equal((await ok("import('node:os').then((m) => typeof m.cpus)")).output, "'function'\n");
});

test("top-level await; a trailing promise is awaited; background work survives the cell", async () => {
  await ok("const sleep = (ms) => new Promise((r) => setTimeout(r, ms))\nasync function double(n) { await sleep(10); return n * 2 }");
  assert.equal((await ok("await double(21)")).output, "42\n");
  assert.equal((await ok("double(4)")).output, "8\n"); // no `await`: the displayed value is still the result
  assert.equal((await ok("const vals = await Promise.all([0, 1, 2].map(double))\nvals")).output, "[ 0, 2, 4 ]\n");
  await ok("const bg = double(50)");
  assert.equal((await ok("await bg")).output, "100\n");
  assert.equal((await ok("for await (const v of (async function* () { yield 1; yield 2 })()) console.log(v)")).output, "1\n2\n");
});

test("errors come back with a stack of the cell's own frames", async () => {
  const r = await run("function boom() {\n  return null.x\n}\nconsole.log('before')\nboom()");
  assert.equal(r.status, "error");
  assert.equal(r.error?.name, "TypeError");
  assert.match(r.output, /^before\nTypeError: Cannot read properties of null \(reading 'x'\)\n {4}at boom \(<cell \d+>:2:15\)\n {4}at <cell \d+>:5:1\n$/);
  assert.doesNotMatch(r.output, /kernel\.mjs|node:internal|node:vm/);

  const syntax = await run("const ok = 1\nfunction broken(: {\n}");
  assert.equal(syntax.status, "error");
  assert.equal(syntax.error?.name, "SyntaxError");
  assert.match(syntax.output, /^<cell \d+>:2\nfunction broken\(: \{\n {16}\^\nSyntaxError: Unexpected token\n$/);
  assert.equal((await ok("typeof ok")).output, "'undefined'\n"); // nothing of a cell that does not parse runs

  const chained = await run("try { JSON.parse('{') } catch (e) { throw new Error('wrapped', { cause: e }) }");
  assert.match(chained.output, /Error: wrapped[\s\S]*\[cause\]: SyntaxError/);
  assert.doesNotMatch(chained.output, /kernel\.mjs/);

  const thrown = await run("throw { code: 7 }");
  assert.equal(thrown.status, "error");
  assert.equal(thrown.output, "Uncaught { code: 7 }\n");
  const rejected = await run("await Promise.reject(new RangeError('async no'))");
  assert.deepEqual(rejected.error, { name: "RangeError", message: "async no" });

  // An error in a callback that outlived its statement is output, not a crash.
  const late = await ok("setTimeout(() => { throw new Error('late') }, 5); await sleep(40)");
  assert.match(late.output, /Uncaught exception in a callback: Error: late/);
  const unhandled = await ok("Promise.reject(new Error('floating')); await sleep(40)");
  assert.match(unhandled.output, /Unhandled promise rejection: Error: floating/);

  // The kernel survives all of this, including process.exit().
  const exit = await run("process.exit(3)");
  assert.equal(exit.error?.name, "ProcessExit");
  assert.match(exit.output, /process\.exit\(3\) was called; it is ignored/);
  assert.equal((await ok("counter")).output, "2\n");
});

test("console, process.stdout/stderr and output of child processes are captured per exec", async () => {
  const r = await ok("console.log('one', { n: 1 })\nconsole.error('two')\nprocess.stdout.write('three\\n')\nprocess.stderr.write(Buffer.from('four\\n'))\n'five'");
  assert.equal(r.output, "one { n: 1 }\ntwo\nthree\nfour\n'five'\n");
  assert.equal((await ok("console.log('next')")).output, "next\n"); // nothing leaks into the next exec
  // Children that inherit fd 1/2 are captured by the host and appended to the cell's output.
  const child = await ok("console.log('before')\nchild_process.execSync('echo raw-out; echo raw-err >&2', { stdio: 'inherit' })\n'after'");
  assert.equal(child.output, "before\n'after'\nraw-out\nraw-err\n");
  assert.equal((await ok("child_process.execSync('echo captured').toString()")).output, "'captured\\n'\n");
  // console.log() that looks like protocol traffic is just output.
  assert.equal((await ok(`console.log('{"type": "result", "id": 1}')`)).output, '{"type": "result", "id": 1}\n');
});

test("heavy output is clipped in the kernel (head and tail kept) and the protocol stays intact", async () => {
  const r = await ok("for (let i = 0; i < 300_000; i++) console.log('line', i)\nconst big = 'x'.repeat(5_000_000)\nconsole.log(big)\n'done'", { maxOutputChars: 1000 });
  assert.equal(r.output.length, 2000);
  assert.ok(r.output.startsWith("line 0\nline 1\n"));
  assert.ok(r.output.endsWith("x\n'done'\n"));
  assert.ok(r.omittedChars > 5_000_000, String(r.omittedChars));
  assert.equal((await ok("big.length")).output, "5000000\n"); // the data is still there, only the display was cut

  const huge = await ok("'y'.repeat(3_000_000)", { maxOutputChars: 2_000_000 }); // one multi-megabyte protocol line
  assert.equal(huge.output.length, 3_000_003);

  // Raw child output is bounded too.
  const raw = await ok("child_process.execSync('seq 1 200000', { stdio: 'inherit' }); 'end'", { maxOutputChars: 1000 });
  assert.ok(raw.output.length <= 1010, String(raw.output.length));
  assert.ok(raw.output.endsWith("199999\n200000\n"));
  assert.ok(raw.omittedChars > 1_000_000);
});

test("timeout interrupts synchronous code (before and after an await); the kernel and its globals survive", async () => {
  const first = await run("globalThis.kept = 'still here'\nlet n = 0\nwhile (true) n++", { timeoutMs: 200 });
  assert.equal(first.status, "interrupted");
  assert.equal(first.interruptReason, "timeout");
  assert.match(first.output, /Interrupted: the running synchronous code was terminated\./);
  assert.ok(first.durationMs < 3000, String(first.durationMs));
  assert.equal((await ok("[kept, n > 0, counter]")).output, "[ 'still here', true, 2 ]\n");

  const second = await run("await sleep(5)\nlet spins = 0\nfor (;;) { try { spins++ } catch {} }", { timeoutMs: 200 });
  assert.equal(second.status, "interrupted"); // not even try/catch holds on to a terminated loop
  assert.equal((await ok("spins > 0")).output, "true\n");

  // A blocking native call (execSync) is unblocked by killing its child.
  const blocked = await run("child_process.execSync('sleep 60')", { timeoutMs: 200 });
  assert.equal(blocked.status, "interrupted");
  assert.ok(blocked.durationMs < 3000, String(blocked.durationMs));
  assert.equal((await ok("kept")).output, "'still here'\n");
  assert.match(formatExecResult(first, { limit: 1000, timeoutS: 0.2, lang: "js" }).text, /Timed out after 0\.2s and was interrupted\.[\s\S]*variables assigned before the interrupt are kept/);
});

test("AbortSignal interrupts an awaiting cell and a running bash(); state is kept", async () => {
  const awaiting = await run("globalThis.beforeAwait = 1\nawait sleep(60_000)\nglobalThis.afterAwait = 1", { signal: abortAfter(200) });
  assert.equal(awaiting.status, "interrupted");
  assert.equal(awaiting.interruptReason, "aborted");
  assert.match(awaiting.output, /Interrupted while the cell was waiting at an `await`\./);
  assert.equal((await ok("[beforeAwait, 'afterAwait' in globalThis]")).output, "[ 1, false ]\n");

  // bash() is killed with its whole process group when the cell is interrupted.
  const marker = join(cwd, "bash.pid");
  const shell = await run(`await bash("echo $$ > ${marker}; sleep 60")`, { signal: abortAfter(400) });
  assert.equal(shell.status, "interrupted");
  const shellPid = Number((await ok(`fs.readFileSync(${JSON.stringify(marker)}, 'utf8')`)).output.replace(/\D/g, ""));
  assert.ok(shellPid > 0);
  assert.ok(await until(() => !alive(shellPid)), "bash child still alive after interrupt");

  // Already aborted: the code does not run at all.
  const never = await run("globalThis.ranAnyway = true", { signal: AbortSignal.abort() });
  assert.equal(never.status, "interrupted");
  assert.equal((await ok("'ranAnyway' in globalThis")).output, "false\n");
});

test("a crashed kernel restarts on the next use and says that variables were lost", async () => {
  const k = newKernel();
  assert.equal((await k.execute("const secret = 42\nsecret")).output, "42\n");
  const first = k.pid!;
  const crash = await k.execute("process.reallyExit(7)");
  assert.equal(crash.status, "died");
  assert.match(crash.diedReason ?? "", /exited with code 7/);
  assert.match(formatExecResult(crash, { limit: 1000, lang: "js" }).text, /The JavaScript kernel died[\s\S]*All variables, imports and definitions are lost; the next js call/);

  const next = await k.execute("typeof secret");
  assert.equal(next.status, "ok");
  assert.equal(next.output, "'undefined'\n");
  assert.match(next.restartNotice ?? "", /previous JavaScript kernel exited with code 7/);
  assert.match(formatExecResult(next, { limit: 1000, lang: "js" }).text, /^\[Fresh JavaScript kernel: [^\n]*earlier js calls no longer exist[^\n]*\]\n'undefined'$/);
  assert.notEqual(k.pid, first);
  assert.equal((await k.execute("1")).restartNotice, undefined); // said once

  // Killed from outside while idle: noticed on the next call.
  process.kill(k.pid!, "SIGKILL");
  await until(() => k.pid === undefined);
  const afterKill = await k.execute("2");
  assert.equal(afterKill.output, "2\n");
  assert.match(afterKill.restartNotice ?? "", /killed by SIGKILL/);
});

test("a missing runtime fails with a clear message", async () => {
  const k = newKernel({ executable: join(cwd, "no-such-node") });
  await assert.rejects(k.execute("1"), /Could not start the JavaScript kernel[\s\S]*PI_RLM_JS_RUNTIME/);
});

test("hostCall (async) and hostCallSync reach TypeScript; errors throw in JavaScript", async () => {
  assert.equal((await ok("await hostCall('ping', { n: 1, s: 'é' })")).output, "{ pong: true, n: 1, s: 'é' }\n");
  assert.equal((await ok("hostCallSync('ping')")).output, "{ pong: true }\n");

  kernel.registerHostFunction("add", async (params) => (params.a as number) + (params.b as number));
  kernel.registerHostFunction("fail", () => {
    throw new Error("host says no");
  });
  kernel.registerHostFunction("nothing", () => undefined);
  assert.equal((await ok("hostCallSync('add', { a: 2, b: 3 }) + await hostCall('add', { a: 10, b: 20 })")).output, "35\n");
  assert.equal((await ok("hostCallSync('nothing') === null")).output, "true\n");

  const failed = await run("await hostCall('fail')");
  assert.equal(failed.error?.name, "HostCallError");
  assert.match(failed.output, /HostCallError: fail: host says no/);
  assert.doesNotMatch(failed.output, /kernel\.mjs/);
  const caught = await ok("try { hostCallSync('no_such_fn') } catch (e) { console.log('caught', e instanceof HostCallError, e.message) }");
  assert.equal(caught.output, "caught true unknown host function 'no_such_fn'\n");
  const unserializable = await run("await hostCall('ping', { x: 10n })");
  assert.equal(unserializable.error?.name, "TypeError");
  assert.equal((await ok("hostCallSync('ping')")).output, "{ pong: true }\n"); // bridge still works

  // A large reply while the main thread waits synchronously.
  kernel.registerHostFunction("blob", () => "z".repeat(3_000_000));
  assert.equal((await ok("hostCallSync('blob').length")).output, "3000000\n");
});

test("hostContext is bound to the cell; calls from promises of earlier cells are stale", async () => {
  kernel.registerHostFunction("whoami", (_params, _signal, call) => (call.stale ? "stale" : (call.hostContext as string | undefined) ?? "none"));
  assert.equal((await ok("await hostCall('whoami')", { hostContext: "A" })).output, "'A'\n");
  assert.equal((await ok("hostCallSync('whoami')", { hostContext: "B" })).output, "'B'\n");
  assert.equal((await ok("await hostCall('whoami')")).output, "'none'\n");
  await ok("let _open; const _gate = new Promise((r) => (_open = r)); globalThis._late = _gate.then(() => hostCall('whoami'));", { hostContext: "OLD" });
  assert.equal((await ok("_open(); await _late", { hostContext: "NEW" })).output, "'stale'\n");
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
  const r = await ok("await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((n) => hostCall('slow_square', { n })))");
  assert.equal(r.output, "[\n   0,  1,  4,  9,\n  16, 25, 36, 49\n]\n");
  assert.equal(peak, 8);
  // Host functions can attach data (such as token usage) to the cell that called them.
  assert.deepEqual(sumUsage(r.attachments.usage), { input: 8, cost: { total: 4 } });
  assert.equal(sumUsage((await ok("1")).attachments.usage), undefined);
});

test("interrupting a cell aborts the host calls it is waiting for", async () => {
  let aborted = 0;
  kernel.registerHostFunction("hang", (_params, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      aborted++;
      reject(new Error("aborted"));
    });
  }));
  for (const code of ["hostCallSync('hang')", "await hostCall('hang')", "await Promise.all([hostCall('hang'), hostCall('hang')])"]) {
    const r = await run(code, { timeoutMs: 200 });
    assert.equal(r.status, "interrupted", r.output);
  }
  assert.ok(await until(() => aborted === 4), `aborted=${aborted}`);
  assert.equal((await ok("counter")).output, "2\n");
});

test("bash() runs a fresh shell and resolves to stdout, stderr, code", async () => {
  await ok("const r = await bash('echo out; echo err >&2; exit 3')");
  assert.equal((await ok("[r.stdout, r.stderr, r.code, r.ok, r.timedOut]")).output, "[ 'out\\n', 'err\\n', 3, false, false ]\n");
  assert.equal((await ok("r")).output, "<BashResult code=3 stdout=4 chars stderr=4 chars>\nout\n--- stderr ---\nerr\n");
  assert.equal((await ok("(await bash('pwd')).stdout.trim() === process.cwd()")).output, "true\n");
  assert.equal((await ok("bash('echo shown')")).output, "<BashResult code=0 stdout=6 chars stderr=0 chars>\nshown\n"); // trailing promise
  // Shell state does not persist; the process environment does.
  assert.equal((await ok("await bash('export RLM_T=1'); process.env.RLM_U = 'u'; (await bash('echo [$RLM_T][$RLM_U]')).stdout")).output, "'[][u]\\n'\n");
  const slow = await ok("const t = await bash('sleep 30', { timeout: 0.3 });\n[t.timedOut, t.ok, t.duration < 10]");
  assert.equal(slow.output, "[ true, false, true ]\n");
  // Several at once.
  assert.equal((await ok("(await Promise.all(['a', 'b'].map((s) => bash('sleep 0.1; echo ' + s)))).map((x) => x.stdout.trim())")).output, "[ 'a', 'b' ]\n");
  // Long output stays whole in the variable; only the display is clipped.
  const long = await ok("const bigR = await bash('seq 1 20000')\nconsole.log(bigR.stdout.length)\nbigR");
  assert.match(long.output, /^108894\n<BashResult code=0 stdout=108894 chars stderr=0 chars>\n1\n2\n[\s\S]*more chars; full text in \.stdout[\s\S]*\n20000\n$/);
  assert.ok(long.output.length < 5000);
  // The usual slip, a missing await, explains itself.
  const slip = await run("const res = bash('echo hi')\nres.stdout.trim()");
  assert.equal(slip.status, "error");
  assert.match(slip.output, /bash\(\) returns a Promise: write `await bash\(\.\.\.\)`/);
});

test("preludes run in every new kernel before the first cell", async () => {
  const k = newKernel();
  k.addPrelude("helpers", "function shout(s) { return hostCallSync('ping', { s: s.toUpperCase() }).s }");
  assert.equal((await k.execute("shout('hi')")).output, "'HI'\n");
  await k.execute("process.reallyExit(0)");
  const r = await k.execute("shout('again')");
  assert.equal(r.output, "'AGAIN'\n");
  assert.ok(r.restartNotice);

  const bad = newKernel();
  bad.addPrelude("broken", "throw new Error('bad prelude')");
  await assert.rejects(bad.execute("1"), /JavaScript kernel prelude 'broken' failed[\s\S]*bad prelude/);
});

test("shutdown kills the kernel and everything it started; no orphans", async () => {
  const k = newKernel();
  const r = await k.execute("const child = child_process.spawn('sleep', ['300'], { stdio: 'ignore' })\nchild.pid");
  const childPid = Number(r.output);
  const kernelPid = k.pid!;
  assert.ok(alive(childPid) && alive(kernelPid));
  const marker = join(cwd, "shutdown-bash.pid");
  const hung = k.execute(`await bash("echo $$ > ${marker}; sleep 300")`); // a cell still running at shutdown
  assert.ok(await until(() => spawnSync("test", ["-s", marker]).status === 0));
  const bashPid = Number(spawnSync("cat", [marker]).stdout.toString());
  await k.shutdown();
  assert.equal((await hung).status, "died");
  assert.ok(await until(() => !alive(kernelPid) && !alive(childPid) && !alive(bashPid)), "kernel or a child survived shutdown");
  assert.equal(k.pid, undefined);
  await k.shutdown(); // idempotent
  await assert.rejects(k.execute("1"), /shut down/);
});

test("feature helpers in JavaScript: llm()/llmBatch(), session.*, and the variable listing of summary", async () => {
  const k = newKernel();
  let inFlight = 0;
  let peak = 0;
  const seen: Record<string, unknown>[] = [];
  k.registerHostFunction("llm", async (params, _signal, call) => {
    seen.push(params);
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    call.attach("usage", { input: 10, output: 2, cost: { total: 0.5 } });
    if (params.prompt === "fail") throw new Error("llm(): 400 bad request");
    return `answer to ${params.prompt}`;
  });
  const m = (id: string, message: any) => ({ type: "message", id, timestamp: "2026-01-01T00:00:00Z", message });
  const entries = [
    m("u1", { role: "user", content: [{ type: "text", text: "The launch code is X-7 (remember it). Also a.b*c" }] }),
    m("a1", { role: "assistant", content: [{ type: "text", text: "noted" }, { type: "toolCall", name: "js", arguments: { code: "1" } }] }),
    m("t1", { role: "toolResult", toolName: "js", content: [{ type: "text", text: "code x-7 seen in log\nline two" }] }),
    m("u2", { role: "user", content: "next" }),
    { type: "compaction", id: "c1", summary: "S", firstKeptEntryId: "u2" },
  ];
  k.registerHostFunction("history_rows", () => historyRows(entries));
  k.addPrelude("llm", LLM_PRELUDES.js);
  k.addPrelude("history", HISTORY_PRELUDES.js);
  k.addPrelude("zz-prelude-names", VARIABLES.js.markPrelude);
  const exec = async (code: string) => {
    const r = await k.execute(code);
    assert.equal(r.status, "ok", r.output);
    return r;
  };

  // llm
  assert.equal((await exec("await llm('q1')")).output, "'answer to q1'\n");
  await exec("await llm('q2', { system: 'be brief', model: 'p/m', maxTokens: 50, thinking: 'low' })");
  assert.deepEqual(seen.at(-1), { prompt: "q2", system: "be brief", model: "p/m", max_tokens: 50, thinking: "low" });
  const batch = await exec("const answers = await llmBatch(Array.from({ length: 12 }, (_, i) => 'p' + i));\n[answers.length, answers[0], answers[11]]");
  assert.equal(batch.output, "[ 12, 'answer to p0', 'answer to p11' ]\n");
  assert.ok(peak >= 12, String(peak)); // in parallel (the real host function caps it with its semaphore)
  assert.deepEqual(sumUsage(batch.attachments.usage), { input: 120, output: 24, cost: { total: 6 } });
  assert.equal((await exec("(await llmBatch([])).length")).output, "0\n");
  const failed = await k.execute("await llmBatch(['ok', 'fail'])");
  assert.equal(failed.error?.name, "HostCallError");
  assert.match(failed.output, /llm: llm\(\): 400 bad request/);
  const slip = await k.execute("'result: ' + llm('q')");
  assert.match(slip.output, /llm\(\) returns a Promise: write `await llm\(\.\.\.\)`/);

  // session
  assert.equal((await exec("[session.count(), session.count('user'), session.count(['user', 'tool*'])]")).output, "[ 5, 2, 3 ]\n");
  assert.equal((await exec("session.search('x-7').map((h) => [h.index, h.role, h.toolName, h.compacted])")).output, "[ [ 0, 'user', null, true ], [ 2, 'toolResult', 'js', true ] ]\n");
  assert.equal((await exec("session.search('x-7', { caseSensitive: true }).length + session.search('X-\\\\d', { regex: true, role: 'user' }).length + session.search(/x-\\d/).length")).output, "3\n");
  assert.equal((await exec("[session.search('a.b*c').length, session.search('launch', { context: 10 })[0].snippet, (await session.search('x-7', { limit: 1 }))[0].index]")).output, "[ 1, 'The launch code', 2 ]\n");
  assert.equal((await exec("session.messages().map((x) => x.role).join()")).output, "'user,assistant,toolResult,user,compactionSummary'\n");
  assert.equal((await exec("[session.messages(0, 1)[0].text.slice(0, 15), session.messages(-2, 1)[0].role, session.messages(0, 10, { role: 'toolResult' })[0].toolName, session.messages({ role: 'assistant' })[0].text]")).output, `[ 'The launch code', 'user', 'js', 'noted\\n[tool call js] {"code":"1"}' ]\n`);
  assert.equal((await exec("session.messages(2, 1)")).output, '[ <#2 toolResult js (compacted): "code x-7 seen in log\\nline two"> ]\n');
  assert.match((await exec("session.search('launch')[0]")).output, /^<hit #0 user \(compacted\): "The launch code is X-7/);

  // summary: user globals only, with a type and a size
  await exec("const rows = [1, 2, 3]; let text = 'abc'; var lookup = new Map([[1, 2]]); function helper() {}; class Thing {}; globalThis.cfg = { a: 1 }; const _private = 1; const n = 5; const nothing = null");
  const listed = await exec(VARIABLES.js.list);
  assert.equal(listed.output, "answers (Array, length 12)\nhelper (function)\nrows (Array, length 3)\ntext (string, length 3)\nlookup (Map, size 1)\nThing (class)\ncfg (Object, 1 keys)\nn (number)\nnothing (null)\n");
});

test("formatExecResult and clipOutput use JavaScript wording for the js tool", () => {
  const clipped = clipOutput("a".repeat(1000), 0, 100, "js");
  assert.match(clipped.text, /console\.log\(text\.slice\(0, 2000\)\), rows\.length, rows\.slice\(0, 5\)/);
  assert.doesNotMatch(clipped.text, /print\(/);
  const base = { omittedChars: 0, durationMs: 1, attachments: {} };
  const aborted = formatExecResult({ ...base, status: "interrupted", interruptReason: "aborted", output: "" }, { limit: 100, lang: "js" }).text;
  assert.match(aborted, /^\[Interrupted because the tool call was cancelled\.[\s\S]*may still be running\.\]$/);
  // The Python wording is unchanged.
  assert.match(formatExecResult({ ...base, status: "interrupted", interruptReason: "timeout", output: "" }, { limit: 100, timeoutS: 5 }).text, /\(KeyboardInterrupt\)/);
});

const bun = spawnSync("bun", ["--version"]).status === 0;
test("the same kernel runs under Bun (PI_RLM_JS_RUNTIME=bun)", { skip: bun ? false : "bun is not installed" }, async () => {
  const k = newKernel({ executable: "bun", interruptGraceMs: 300 });
  k.registerHostFunction("llm", async (params) => `answer to ${params.prompt}`);
  k.addPrelude("llm", LLM_PRELUDES.js);
  assert.equal((await k.execute("const x = 20\nfunction f(n) { return n + x }\nf(22)")).output, "42\n");
  assert.equal((await k.execute("import { basename } from 'node:path'\n[x, basename('/a/b'), typeof Bun, hostCallSync('ping').pong]")).output, "[ 20, 'b', 'object', true ]\n");
  assert.equal((await k.execute("(await llmBatch(['a', 'b'])).join()")).output, "'answer to a,answer to b'\n");
  assert.equal((await k.execute("console.log('out'); (await bash('echo sh')).stdout")).output, "out\n'sh\\n'\n");
  const err = await k.execute("function boom() {\n  throw new Error('bun boom')\n}\nboom()");
  assert.match(err.output, /Error: bun boom\n {4}at boom \(<cell \d+>:2:/);
  const waiting = await k.execute("await new Promise((r) => setTimeout(r, 60_000))", { timeoutMs: 100 });
  assert.equal(waiting.status, "interrupted");
  assert.equal((await k.execute("x")).output, "20\n");
  // Limit: Bun has no way to stop synchronous code from another thread, so the kernel is replaced.
  const stuck = await k.execute("for (;;) {}", { timeoutMs: 100 });
  assert.equal(stuck.status, "died");
  assert.equal((await k.execute("typeof x")).output, "'undefined'\n");
});
