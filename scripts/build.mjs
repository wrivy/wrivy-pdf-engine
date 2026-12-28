#!/usr/bin/env node
// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
//
// Builds the customer deliverable in dist/:
//   - src/, runtime/, types/ and licenses/ copied as they are in the
//     repository: first-party .mjs stays readable, unminified source (the
//     preferred form for modification under AGPL-3.0), third-party code and
//     all assets keep their upstream licence notices;
//   - the generator scripts for the derived data tables (SHIPPED_SCRIPTS) and
//     the user documentation (SHIPPED_DOCS). Both are explicit allow-lists:
//     any other file in scripts/ or docs/ stays out of the package;
//   - a package.json without dev tooling, ready for `npm pack`.
// Then smoke-tests the built package (open → edit → save, in-process and in a worker).
//
// `--minify` (opt-in, never used by `npm run build` / `npm run pack:release`)
// minifies first-party modules with esbuild for builds distributed under a
// commercial licence. Do not publish an AGPL-3.0 package built with it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syntheticPdf } from "../tests/fixtures/synthetic.mjs";

const MINIFY = process.argv.includes("--minify");
const transform = MINIFY ? (await import("esbuild")).transform : null;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });

// Third-party JS/data modules are always copied verbatim (keeps upstream licence headers intact).
const THIRD_PARTY = [
  /runtime\/engine\/pdfium\//,
  /runtime\/engine\/shaping\//,
  /runtime\/engine\/vendor\//,
  /runtime\/engine\/pdf\/font\/(?:encodings|cffdata|glyphlist|bcmap)\.mjs$/,
];

// Only these files of scripts/ and docs/ are part of the package.
const SHIPPED_SCRIPTS = ["build-encodings.mjs", "build-glyph-fallback.mjs", "build-scripts-table.mjs"];
const SHIPPED_DOCS = ["API.md", "errors.md", "guide.md", "ocr.md", "roadmap.md", "worker.md"];
// Stray local files (scratch scripts, logs, editor backups) are never copied.
const STRAY = /(^|\/)(zz-[^/]*|[^/]*\.(log|orig|bak|tmp|swp))$|(^|\/)\.[^/]*$/;

let minified = 0,
  copied = 0,
  inBytes = 0,
  outBytes = 0;

async function walk(rel) {
  const abs = path.join(root, rel);
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) {
      await walk(r);
      continue;
    }
    const out = path.join(dist, r);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const norm = r.split(path.sep).join("/");
    if (STRAY.test(norm)) continue;
    // scripts/ always ships verbatim: generators keep their full licence headers.
    const firstParty =
      /\.m?js$/.test(e.name) && !norm.startsWith("scripts/") && !THIRD_PARTY.some((re) => re.test(norm));
    if (MINIFY && firstParty) {
      const src = fs.readFileSync(path.join(root, r), "utf8");
      const spdxMatch = src.match(/SPDX-License-Identifier:\s*([^\n*]+)/);
      const spdx = spdxMatch ? spdxMatch[1].trim() : "AGPL-3.0-only";
      const { code } = await transform(src, {
        loader: "js",
        format: "esm",
        target: "es2022",
        minify: true,
        legalComments: "inline",
        supported: { "top-level-await": true },
      });
      fs.writeFileSync(
        out,
        `/*! Copyright (C) 2026 Wrivy. SPDX-License-Identifier: ${spdx} - see LICENSE and THIRD_PARTY_NOTICES.md. */\n${code}`,
      );
      minified++;
      inBytes += src.length;
      outBytes += code.length;
    } else {
      fs.copyFileSync(path.join(root, r), out);
      copied++;
    }
  }
}

for (const d of ["src", "runtime", "types", "licenses"]) await walk(d);
for (const f of SHIPPED_SCRIPTS) {
  fs.mkdirSync(path.join(dist, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(root, "scripts", f), path.join(dist, "scripts", f));
  copied++;
}
const docs = SHIPPED_DOCS.map((f) => `docs/${f}`);
const extraFiles = [
  "LICENSE",
  "COMMERCIAL-LICENSE.md",
  "CONTRIBUTING.md",
  "THIRD_PARTY_NOTICES.md",
  "README.md",
  "CHANGELOG.md",
  ...docs,
];
for (const f of extraFiles) {
  fs.mkdirSync(path.dirname(path.join(dist, f)), { recursive: true });
  fs.copyFileSync(path.join(root, f), path.join(dist, f));
}
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
delete pkg.devDependencies;
pkg.scripts = {};
fs.writeFileSync(path.join(dist, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
console.log(
  MINIFY
    ? `dist/: ${minified} modules minified (${(inBytes / 1024) | 0} KiB → ${(outBytes / 1024) | 0} KiB), ${copied} files copied`
    : `dist/: ${copied} files copied (first-party source unminified)`,
);

// Smoke test of the built package (runs automatically when WASM assets are present).
if (fs.existsSync(path.join(dist, "runtime/engine/pdfium/pdfium.wasm"))) {
  const { PdfEngine } = await import(path.join(dist, "src/index.mjs"));
  const engine = await PdfEngine.create({ fontFetch: false });
  const doc = engine.open(syntheticPdf());
  let savedDoc = null;
  try {
    const p = doc.analyzePage(0).paragraphs.find((x) => x.text.trim().length > 10);
    const r = doc.editParagraph({ ...p, page: 0, ids: [p.id], runs: [{ text: "Built package smoke test.", style: p.runs[0].style }] });
    if (!r.changed) throw new Error("smoke test: edit did not change the document");
    savedDoc = engine.open(doc.save());
    const out = savedDoc.extractText();
    if (!out.includes("Built package smoke test.")) throw new Error("smoke test failed");
  } finally {
    savedDoc?.close();
    doc.close();
  }
  const { PdfEngineWorker } = await import(path.join(dist, "src/worker-client.mjs"));
  const worker = await PdfEngineWorker.create({ fontFetch: false });
  try {
    const wdoc = await worker.open(syntheticPdf());
    try {
      if ((await wdoc.pageCount) !== 2) throw new Error("smoke test: worker page count");
    } finally {
      await wdoc.close();
    }
  } finally {
    worker.terminate();
  }
  console.log("dist smoke test: ok");
}
