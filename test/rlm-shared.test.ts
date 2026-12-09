// The shared REPL handle must be visible across separate module instances (separately installed packages).
import assert from "node:assert/strict";
import { test } from "node:test";

const load = (tag: string) => import(new URL(`../extensions/rlm/shared.ts?${tag}`, import.meta.url).href);

test("a handle registered by one module copy is found by another", async () => {
  const a = await load("a");
  const b = await load("b");
  assert.notEqual(a, b);
  const kernel = { busy: false } as any;
  const repl = { lang: "python", kernel, outputLimit: 1000, defaultTimeoutS: 5, setContext: () => {} };
  a.registerSharedRepl(repl);
  try {
    assert.equal(b.getSharedRepl(), repl);
  } finally {
    a.registerSharedRepl(undefined);
  }
  assert.equal(b.getSharedRepl(), undefined);
});

test("unregisterSharedRepl only clears its own kernel", async () => {
  const a = await load("c");
  const mine = { busy: false } as any;
  const other = { busy: false } as any;
  a.registerSharedRepl({ lang: "python", kernel: other, outputLimit: 1, defaultTimeoutS: 1, setContext: () => {} });
  a.unregisterSharedRepl(mine);
  assert.equal(a.getSharedRepl()?.kernel, other);
  a.unregisterSharedRepl(other);
  assert.equal(a.getSharedRepl(), undefined);
});

test("a handle with another protocol version is ignored", async () => {
  const a = await load("d");
  (globalThis as any)[Symbol.for("pi.rlm.sharedRepl")] = { protocol: a.SHARED_REPL_PROTOCOL + 1, repl: {} };
  try {
    assert.equal(a.getSharedRepl(), undefined);
  } finally {
    delete (globalThis as any)[Symbol.for("pi.rlm.sharedRepl")];
  }
});
