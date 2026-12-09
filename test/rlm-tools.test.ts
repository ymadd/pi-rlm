// rlm feature `tools`: pi tool calls from REPL code (Python and JavaScript kernels) through a fake ctx.executeTool.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { NestedCall, ReplToolHooks, RlmRuntime } from "../extensions/rlm/features.ts";
import { capText, cellReach, describeTools, hiddenInOnlyMode, rankTools, signature, silenceUnreachableMcpWarning, toIdentifier, tools as toolsFeature, UNREACHABLE_MCP_WARNING } from "../extensions/rlm/features/tools.ts";
import { Kernel, type KernelLang } from "../extensions/rlm/kernel.ts";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "rlm-tools-")));
const kernels: Kernel[] = [];
after(async () => {
  await Promise.all(kernels.map((k) => k.shutdown()));
  rmSync(cwd, { recursive: true, force: true });
});

const BASH_OUTPUT = { type: "object", properties: { output: { type: "string" }, exit_code: { type: "integer" } }, required: ["output", "exit_code"] };

/** Callable tools of the fake session. */
const TOOLS = [
  { name: "read", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
  { name: "bash", description: "Run a shell command.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] }, outputSchema: BASH_OUTPUT },
  { name: "slow", description: "Wait a while, then echo.", parameters: { type: "object", properties: { ms: { type: "number" } } } },
  { name: "hang", description: "Never returns until aborted.", parameters: { type: "object", properties: {} } },
  { name: "image", description: "Return a picture.", parameters: { type: "object", properties: {} } },
  { name: "mcp__dev-radius__search", description: "Search the dev radius index for documents.", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } },
];
const NAMESPACES: Record<string, { name: string; aliases?: string[]; description?: string; instructions?: string }> = {
  "mcp__dev-radius__search": { name: "mcp__dev-radius", aliases: ["dev-radius"], description: "Dev radius MCP server", instructions: "Search before you read." },
};

interface Harness {
  kernel: Kernel;
  hooks: ReplToolHooks;
  log: { name: string; args: any }[];
  state: { inFlight: number; peak: number; aborted: number };
  ctx: any;
  branch: any[];
  modelCalls: any[];
}

function harness(lang: KernelLang): Harness {
  const kernel = new Kernel({ cwd, lang, interruptGraceMs: 1000 });
  kernels.push(kernel);
  const log: { name: string; args: any }[] = [];
  const state = { inFlight: 0, peak: 0, aborted: 0 };
  const outcome = (text: string, extra: any = {}, isError = false) => ({ toolCall: {} as any, result: { content: [{ type: "text", text }], details: {}, ...extra }, isError });
  const branch: any[] = [];
  const modelCalls: any[] = [];
  const CATALOG: Record<string, any[]> = {
    classifier: [{ type: "classifier", provider: "typesafe", id: "jev", name: "Jev", headers: { Authorization: "secret" } }],
    image: [{ type: "image", provider: "img", id: "paint", name: "Paint" }],
    chat: [{ type: "chat", provider: "anthropic", id: "haiku", name: "Haiku" }],
  };
  const find = (type: string, provider: string, id: string) => CATALOG[type]?.find((m) => m.provider === provider && m.id === id);
  const ctx = {
    tools: TOOLS,
    sessionManager: { getBranch: () => branch },
    modelRegistry: {
      getModelsOfType: (type: string, provider?: string) => CATALOG[type].filter((m) => !provider || m.provider === provider),
      getAvailableOfType: async (type: string) => CATALOG[type],
      getModelOfType: find,
      async classify(model: any, context: any, options: any) {
        modelCalls.push({ model: model.id, context, aborted: options?.signal?.aborted });
        return { provider: model.provider, model: model.id, answers: { q: { label: "yes", p: 0.9 } }, stopReason: "stop", usage: { input: 3, cost: { total: 0.001 } } };
      },
      async generateImages(model: any, context: any, options: any) {
        modelCalls.push({ model: model.id, context, options });
        return { provider: model.provider, model: model.id, output: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }], stopReason: "stop" };
      },
    },
    async executeTool(name: string, args: any, options: { signal?: AbortSignal } = {}) {
      log.push({ name, args });
      switch (name) {
        case "read":
          if (args.path === "missing") return outcome(`ENOENT: ${args.path}`, {}, true);
          if (args.path === "huge") return outcome("x".repeat(5000));
          return outcome(`contents of ${args.path}${args.limit ? ` (${args.limit} lines)` : ""}`);
        case "bash": {
          const code = args.command === "false" ? 1 : 0;
          return outcome(`ran ${args.command}`, { structuredContent: { output: `ran ${args.command}`, exit_code: code } }, code !== 0);
        }
        case "slow":
          state.peak = Math.max(state.peak, ++state.inFlight);
          await new Promise((r) => setTimeout(r, args.ms ?? 50));
          state.inFlight--;
          return outcome(`slept ${args.ms}`);
        case "hang":
          return new Promise((resolve) => {
            options.signal?.addEventListener("abort", () => {
              state.aborted++;
              resolve(outcome("aborted", {}, true));
            });
          });
        case "image":
          return { toolCall: {} as any, result: { content: [{ type: "text", text: "a dot" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }], details: {} }, isError: false };
        case "mcp__dev-radius__search":
          return outcome(`hits for ${args.q}`);
      }
      return outcome(`Tool ${name} not found`, {}, true);
    },
  };
  const hooks: ReplToolHooks = {};
  const pi = { on: () => {}, getActiveTools: () => [], appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }), getAllTools: () => TOOLS.map((t) => ({ ...t, exposure: "direct", namespace: NAMESPACES[t.name], promptGuidelines: t.name === "read" ? ["Prefer read over cat."] : [] })) };
  const runtime = { pi, lang, kernel, enabled: new Set(["repl", "tools"]), context: () => undefined, replGuidelines: [], replTool: hooks } as unknown as RlmRuntime;
  toolsFeature.setup(runtime);
  return { kernel, hooks, log, state, ctx, branch, modelCalls };
}

/** Run a cell the way the python/js tool does: with the host context of one tool call. */
async function cell(h: Harness, code: string, options: { signal?: AbortSignal; timeoutMs?: number; noCtx?: boolean } = {}) {
  const seen: NestedCall[][] = [];
  const c = h.hooks.cellContext!(h.ctx, options.signal, (calls) => seen.push(calls.map((x) => ({ ...x }))));
  try {
    const result = await h.kernel.execute(code, { hostContext: options.noCtx ? undefined : c.hostContext, timeoutMs: options.timeoutMs, signal: options.signal });
    return { result, calls: c.calls(), seen, extra: h.hooks.extraContent?.(result.attachments) ?? [] };
  } finally {
    c.finish();
  }
}
const ok = async (h: Harness, code: string) => {
  const r = await cell(h, code);
  assert.equal(r.result.status, "ok", r.result.output);
  return r;
};

const py = harness("python");
const js = harness("js");

test("helpers: identifiers, signatures, reach, ranking, text cap", () => {
  assert.equal(toIdentifier("mcp__dev-radius__search"), "mcp__dev_radius__search");
  assert.equal(toIdentifier("1st"), "_1st");
  assert.equal(signature(TOOLS[0], "python"), "tools.read(path: str, limit: int = ...) -> str");
  assert.equal(signature(TOOLS[1], "python"), "tools.bash(command: str) -> {output, exit_code}");
  assert.equal(signature(TOOLS[0], "js"), "await tools.read({ path: string, limit?: number }) → string");
  assert.equal(cellReach("tools.read(path='a')").includes("read"), true);
  assert.equal(cellReach("tools.search('x')"), "all");
  assert.equal(cellReach("tools['mcp__a__b']()"), "all");
  assert.equal(rankTools("search documents", TOOLS, 2)[0].name, "mcp__dev-radius__search");
  assert.equal(rankTools("shell command", TOOLS, 1)[0].name, "bash");
  const cut = capText("a".repeat(100) + "b".repeat(100), 50, "read");
  assert.match(cut, /^a{25}\n\[\.\.\. 150 characters cut; the full text is in (\S+) \.\.\.\]\nb{25}$/);
  const file = cut.match(/the full text is in (\S+) /)![1];
  assert.equal(readFileSync(file, "utf8").length, 200);
});

test("describeTools lists declared tools by name and the others with declarations, within the budget", () => {
  const loadout: any = {
    declared: [TOOLS[0], TOOLS[1], { name: "python" }],
    callable: [...TOOLS],
    registered: TOOLS,
    getExposure: (name: string) => (name === "read" || name === "bash" ? "direct" : name === "hang" ? "deferred" : "codemode"),
    getNamespace: (name: string) => NAMESPACES[name],
    getPromptGuidelines: (name: string) => (name === "slow" ? ["Use sparingly."] : []),
  };
  const text = describeTools(loadout, "python", "python", 3000);
  assert.match(text, /Callable this way with their declared parameters: read, bash \(→ \{output, exit_code\}\)\./);
  assert.match(text, /### slow\ntools\.slow\(ms: float = \.\.\.\) -> str\nWait a while, then echo\.\n- Use sparingly\./);
  assert.match(text, /### mcp__dev_radius__search \(`mcp__dev-radius__search`\)/);
  assert.match(text, /1 more tool is callable but not listed/); // hang is deferred
  const tight = describeTools(loadout, "python", "python", 5);
  assert.match(tight, /4 more tools are callable but not listed/);
});

test("python: sync calls return text, structured values, image blocks; failures raise ToolError", async () => {
  const r = await ok(py, "print(tools.read(path='a.txt'))\nprint(tools.read({'path': 'b.txt'}, limit=3))\nprint(tools.bash(command='ls'))\nprint(tools.bash(command='false'))\ntools.image()['mimeType']");
  assert.equal(r.result.output, "contents of a.txt\ncontents of b.txt (3 lines)\n{'output': 'ran ls', 'exit_code': 0}\n{'output': 'ran false', 'exit_code': 1}\n'image/png'\n");
  assert.deepEqual(r.calls.map((c) => [c.name, c.status]), [["read", "ok"], ["read", "ok"], ["bash", "ok"], ["bash", "error"], ["image", "ok"]]);
  assert.ok(r.seen.length >= 10, "onCalls is told when a call starts and ends");

  const failed = await cell(py, "tools.read(path='missing')");
  assert.equal(failed.result.error?.name, "ToolError");
  assert.match(failed.result.output, /ToolError: ENOENT: missing/);
  const caught = await ok(py, "try:\n    tools.nope()\nexcept ToolError as e:\n    print(type(e).__name__, isinstance(e, HostCallError), e)");
  assert.match(caught.result.output, /^ToolError True no callable tool 'nope'/);
  const bad = await cell(py, "tools.read('a.txt')");
  assert.equal(bad.result.error?.name, "TypeError");
});

test("python: names, exact names, call(), async gather in parallel", async () => {
  const r = await ok(py, "print(tools.mcp__dev_radius__search(q='x'))\nprint(tools['mcp__dev-radius__search'](q='y'))\nprint(tools.call('read', {'path': 'c'}))\nprint(pi_tools.read(path='d'))");
  assert.equal(r.result.output, "hits for x\nhits for y\ncontents of c\ncontents of d\n");
  py.state.peak = 0;
  const g = await ok(py, "import asyncio\nawait asyncio.gather(*[atools.slow(ms=80) for _ in range(4)])");
  assert.equal(g.result.output, "['slept 80', 'slept 80', 'slept 80', 'slept 80']\n");
  assert.equal(py.state.peak, 4);
});

test("python: list, search, describe, namespace", async () => {
  const r = await ok(py, "print([t['id'] for t in tools.list()])\nprint([t['name'] for t in tools.search('dev radius documents')][:1])\nprint(tools.describe('read'))\nprint(tools.namespace('dev-radius'))");
  const out = r.result.output;
  assert.match(out, /\['read', 'bash', 'slow', 'hang', 'image', 'mcp__dev_radius__search'\]/);
  assert.match(out, /\['mcp__dev-radius__search'\]/);
  assert.match(out, /### read\ntools\.read\(path: str, limit: int = \.\.\.\) -> str\nRead a file\.\n- Prefer read over cat\./);
  assert.match(out, /'name': 'mcp__dev-radius', .*'instructions': 'Search before you read\.', 'tools': \['mcp__dev_radius__search'\]/);
  assert.equal(r.calls.length, 0, "discovery is not a tool call");
});

test("python: without a tool context (agy bridge) and from tasks of earlier cells, tools are refused", async () => {
  const none = await cell(py, "tools.read(path='a')", { noCtx: true });
  assert.equal(none.result.error?.name, "ToolError");
  assert.match(none.result.output, /only available in cells run by the python\/js tool/);
  await ok(py, "import asyncio\n_g = asyncio.Event()\nasync def _late():\n    await _g.wait()\n    return await atools.read(path='a')\n_t = asyncio.ensure_future(_late())");
  const stale = await cell(py, "_g.set()\nawait _t");
  assert.equal(stale.result.error?.name, "ToolError");
  assert.match(stale.result.output, /earlier cell that still runs in the background/);
  assert.equal(stale.calls.length, 0);
});

test("python: an interrupted cell aborts the nested tool call", async () => {
  py.state.aborted = 0;
  for (const code of ["tools.hang()", "await atools.hang()"]) {
    const r = await cell(py, code, { timeoutMs: 300 });
    assert.equal(r.result.status, "interrupted", r.result.output);
  }
  const end = Date.now() + 3000;
  while (py.state.aborted < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.equal(py.state.aborted, 2);
  // Aborting the python call itself interrupts the cell, which aborts the nested call.
  const controller = new AbortController();
  const pending = cell(py, "await atools.hang()", { signal: controller.signal });
  await new Promise((r) => setTimeout(r, 200));
  controller.abort();
  assert.equal((await pending).result.status, "interrupted");
  assert.equal(py.state.aborted, 3);
});

test("python: long text results are cut with the full text saved", async () => {
  process.env.PI_RLM_TOOLS_RESULT_LIMIT = "100";
  const h = harness("python");
  delete process.env.PI_RLM_TOOLS_RESULT_LIMIT;
  const r = await ok(h, "t = tools.read(path='huge')\nimport re\nprint(len(t) < 400, re.search(r'in (\\S+) \\.\\.\\.', t).group(1))");
  const [flag, file] = r.result.output.trim().split(" ");
  assert.equal(flag, "True");
  assert.ok(existsSync(file));
});

test("js: calls, structured values, errors, Promise.all, discovery, refusal without context", async () => {
  const r = await (async () => {
    const x = await cell(js, "console.log(await tools.read({ path: 'a.txt' }))\nconsole.log(await tools.bash({ command: 'false' }))\nconsole.log(await tools.call('mcp__dev-radius__search', { q: 'z' }))\nconsole.log(await piTools.mcp__dev_radius__search({ q: 'w' }))");
    assert.equal(x.result.status, "ok", x.result.output);
    return x;
  })();
  assert.equal(r.result.output, "contents of a.txt\n{ output: 'ran false', exit_code: 1 }\nhits for z\nhits for w\n");
  const failed = await cell(js, "await tools.read({ path: 'missing' })");
  assert.equal(failed.result.error?.name, "ToolError");
  assert.match(failed.result.output, /ENOENT: missing/);
  js.state.peak = 0;
  const g = await cell(js, "(await Promise.all([1, 2, 3].map(() => tools.slow({ ms: 80 })))).length");
  assert.equal(g.result.output, "3\n");
  assert.equal(js.state.peak, 3);
  const d = await cell(js, "console.log(await tools.describe('bash')); (await tools.search('shell')).map((t) => t.name)[0]");
  assert.match(d.result.output, /await tools\.bash\(\{ command: string \}\) → \{output, exit_code\}/);
  assert.match(d.result.output, /'bash'\n$/);
  const unawaited = await cell(js, "`${tools.read({ path: 'a' })}`");
  assert.match(unawaited.result.output, /tools\.read\(\) returns a Promise/);
  const none = await cell(js, "await tools.read({ path: 'a' })", { noCtx: true });
  assert.equal(none.result.error?.name, "ToolError");
});

test("js: an interrupted cell aborts the nested tool call", async () => {
  js.state.aborted = 0;
  const r = await cell(js, "await tools.hang()", { timeoutMs: 300 });
  assert.equal(r.result.status, "interrupted");
  const end = Date.now() + 3000;
  while (js.state.aborted < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.equal(js.state.aborted, 1);
});

test("calls a cell did not await are aborted when the cell ends; the tools objects are read-only", async () => {
  py.state.aborted = 0;
  await ok(py, "import asyncio\n_left = asyncio.ensure_future(atools.hang())\nawait asyncio.sleep(0.1)");
  const end = Date.now() + 3000;
  while (py.state.aborted < 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.equal(py.state.aborted, 1);
  const ro = await ok(py, "for f in (lambda: setattr(tools, 'bash', print), lambda: delattr(tools, 'read')):\n    try:\n        f()\n    except AttributeError as e:\n        print(e)");
  assert.equal(ro.result.output, "the tools object is read-only\nthe tools object is read-only\n");
  const jro = await cell(js, "try { tools.bash = 1 } catch (e) { console.log(e.message) }\nconsole.log(Object.isFrozen(_rlmToolsBase))");
  assert.equal(jro.result.output, "the tools object is read-only\ntrue\n");
});

test("typeOf stops on self-referencing schemas", () => {
  const schema: any = { $defs: { node: { type: "object", properties: { kids: { type: "array", items: { $ref: "#/$defs/node" } }, alt: { anyOf: [{ $ref: "#/$defs/node" }, { type: "null" }] } } } }, type: "array", items: { anyOf: [{ $ref: "#/$defs/node" }] } };
  assert.equal(typeof signature({ name: "tree", parameters: { type: "object", properties: { root: schema } }, outputSchema: schema }, "python"), "string");
});

test("python: pi_models lists, classifies and generates images by provider/id; usage and rows are recorded", async () => {
  const r = await ok(py, `print([m['id'] for m in pi_models.list('classifier')], 'headers' in pi_models.list('classifier')[0])
print(pi_models.get('classifier', 'typesafe', 'jev')['name'], pi_models.get('classifier', 'x', 'y'))
res = pi_models.classify('typesafe/jev', {'state': {'text': 'hi'}, 'questions': {'q': {'type': 'bool', 'instructions': 'Is it a greeting?', 'criteria': {'true': 'yes', 'false': 'no'}}}})
print(res['answers'])
import asyncio
both = await asyncio.gather(pi_models.aclassify({'provider': 'typesafe', 'id': 'jev'}, {'state': {}, 'questions': {'q': {'type': 'score', 'instructions': 'x', 'criteria': ['lo', 'hi']}}}), pi_models.agenerate_images('img/paint', {'input': [{'type': 'text', 'text': 'a cat'}]}, {'aspectRatio': '1:1'}))
print(both[1]['output'][0]['mimeType'], models is pi_models)`);
  assert.equal(r.result.output, "['jev'] False\nJev None\n{'q': {'label': 'yes', 'p': 0.9}}\nimage/png True\n");
  assert.deepEqual(r.calls.map((c) => [c.name, c.args, c.status]), [["models.classify", "typesafe/jev", "ok"], ["models.classify", "typesafe/jev", "ok"], ["models.generate_images", "img/paint", "ok"]]);
  assert.equal(r.result.attachments.usage?.length, 2);
  assert.deepEqual(py.modelCalls.at(-1).options.aspectRatio, "1:1");
  const wrong = await cell(py, "pi_models.classify('img/paint', {'state': {}, 'questions': {'q': {'type': 'bool', 'instructions': 'x', 'criteria': {'true': 'a', 'false': 'b'}}}})");
  assert.match(wrong.result.output, /ToolError: "img\/paint" is an image model, not a classifier model/);
  const shape = await cell(py, "pi_models.classify('typesafe/jev', {'prompt': 'x'})");
  assert.match(shape.result.output, /ToolError: classify\(\): context.state must be an object/);
  const opt = await cell(py, "pi_models.generate_images('img/paint', {'input': [{'type': 'text', 'text': 'x'}]}, {'apiKey': 'k'})");
  assert.match(opt.result.output, /unknown option apiKey/);
});

test("python: show_image adds images to the result and saves them", async () => {
  const r = await ok(py, "show_image(tools.image())\nshow_image(b'\\x89PNG', mime_type='image/png')\nprint('ok')");
  assert.equal(r.result.output, "ok\n");
  assert.equal(r.extra.length, 4);
  assert.deepEqual(r.extra.map((c: any) => c.type), ["text", "image", "text", "image"]);
  const path = (r.extra[0] as any).text.match(/\[image 1: (\S+)\]/)[1];
  assert.ok(existsSync(path));
  const bad = await cell(py, "show_image({'type': 'image', 'data': 'x', 'mimeType': 'image/tiff'})");
  assert.match(bad.result.output, /image\/tiff is not supported/);
});

test("python: pi_store keeps values in the session as codemode-store entries", async () => {
  py.branch.length = 0;
  py.branch.push({ type: "custom", customType: "codemode-store", data: { set: { fromCodemode: 1 }, delete: [] } });
  const r = await ok(py, "pi_store.set('cursor', {'page': 2})\npi_store.delete('fromCodemode')\nprint(pi_store.get('cursor'), pi_store.get('fromCodemode', 'gone'), pi_store.all())");
  assert.equal(r.result.output, "{'page': 2} gone {'cursor': {'page': 2}}\n");
  assert.deepEqual(py.branch.slice(1).map((e) => e.data), [{ set: { cursor: { page: 2 } }, delete: [] }, { set: {}, delete: ["fromCodemode"] }]);
  const big = await cell(py, "pi_store.set('big', 'x' * 300000)");
  assert.match(big.result.output, /at most 262144/);
});

test("js: models, showImage and piStore", async () => {
  const r = await cell(js, "const res = await models.classify('typesafe/jev', { state: {}, questions: { q: { type: 'bool', instructions: 'x', criteria: { true: 'a', false: 'b' } } } });\nawait showImage((await models.generateImages({ provider: 'img', id: 'paint' }, { input: [{ type: 'text', text: 'x' }] })).output[0]);\nawait piStore.set('k', [1]);\nconsole.log(res.answers.q.label, await piStore.get('k'), await piStore.get('nope', 'dflt'))");
  assert.equal(r.result.status, "ok", r.result.output);
  assert.equal(r.result.output, "yes [ 1 ] dflt\n");
  assert.deepEqual(r.extra.map((c: any) => c.type), ["text", "image"]);
});

test("mode only: direct tools are hidden from requests and declared in the REPL description", () => {
  const loadout: any = {
    declared: [TOOLS[0], TOOLS[1], { name: "python" }, { name: "subagent" }],
    callable: TOOLS.slice(0, 3),
    registered: TOOLS,
    getExposure: (name: string) => (name === "slow" ? "codemode" : name === "subagent" ? "model-only" : "direct"),
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  };
  assert.deepEqual(hiddenInOnlyMode(loadout, "python"), ["read", "bash"]);
  const text = describeTools(loadout, "python", "python", 3000, "only");
  assert.doesNotMatch(text, /Callable this way/);
  assert.match(text, /only reachable from Python code:\n\n### read\ntools\.read\(path: str/);
  assert.match(text, /### bash\n/);
  assert.match(text, /Other tools:\n\n### slow/);
});

test("nested-call records are capped at MAX_RECORDS for tool calls and model runs", async () => {
  const r = await ok(py, "for _ in range(110):\n    tools.read(path='a')\n    pi_models.classify('typesafe/jev', {'state': {}, 'questions': {'q': {'type': 'bool', 'instructions': 'x', 'criteria': {'true': 'a', 'false': 'b'}}}})");
  assert.equal(r.calls.length, 200);
});

test("silenceUnreachableMcpWarning drops only pi's unreachable-MCP warning, only while the REPL is active, and wraps once", () => {
  const seen: string[] = [];
  const ui = { notify: (message: string) => void seen.push(message) };
  let active = true;
  silenceUnreachableMcpWarning(ui, () => active);
  silenceUnreachableMcpWarning(ui, () => active);
  const warning = `${UNREACHABLE_MCP_WARNING}, but neither is active (autoEnableCodemode is false); they cannot be called.`;
  ui.notify(warning);
  ui.notify("other");
  active = false;
  ui.notify(warning);
  assert.deepEqual(seen, ["other", warning]);
});
