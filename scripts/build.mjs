#!/usr/bin/env node
/**
 * Build the npm package in dist/: the files reachable through relative imports from `piBuild.entries` in
 * package.json, plus `piBuild.assets` (files the code loads by path), README.md, LICENSE, CHANGELOG.md and a
 * package.json without the development-only fields. Fails when an import cannot be resolved.
 *
 * Usage: node scripts/build.mjs   (then: npm publish ./dist)
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "dist");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const { entries = [], assets = [] } = pkg.piBuild ?? {};

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;
const files = new Set();
const visit = (rel, from) => {
  if (files.has(rel)) return;
  if (!existsSync(join(ROOT, rel))) throw new Error(`missing file: ${rel}${from ? ` (imported by ${from})` : ""}`);
  files.add(rel);
  if (!/\.(m?[jt]s)$/.test(rel)) return;
  for (const m of readFileSync(join(ROOT, rel), "utf8").matchAll(IMPORT_RE)) visit(normalize(join(dirname(rel), m[1])), rel);
};
for (const e of entries) visit(e);
for (const a of assets) visit(a);
for (const f of ["README.md", "LICENSE", "CHANGELOG.md"]) visit(f);

rmSync(OUT, { recursive: true, force: true });
for (const rel of files) {
  mkdirSync(dirname(join(OUT, rel)), { recursive: true });
  cpSync(join(ROOT, rel), join(OUT, rel));
}
const { private: _p, scripts: _s, devDependencies: _d, piBuild: _b, ...published } = pkg;
writeFileSync(join(OUT, "package.json"), JSON.stringify(published, null, 2) + "\n");
console.log(`${pkg.name}@${pkg.version}: ${files.size} files → dist/`);
