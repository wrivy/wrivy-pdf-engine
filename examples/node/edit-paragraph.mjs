// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// node examples/node/edit-paragraph.mjs [in.pdf] [out.pdf] ["New paragraph text"]
// Rewrites the first paragraph of page 1 with real PDF text.
import fs from "node:fs";
import { PdfEngine } from "../../src/index.mjs"; // "wrivy-pdf-engine" once installed
import { input, output } from "./_input.mjs";

const text = process.argv[4] ?? "Rewritten by Wrivy PDF Engine.";
const engine = await PdfEngine.create({ fontFetch: false });
const doc = engine.open(input());
const { paragraphs } = doc.analyzePage(0);
const target = paragraphs.find((p) => p.text.trim()) ?? paragraphs[0];
console.log(`page 1 has ${paragraphs.length} paragraphs; replacing: ${JSON.stringify(target.text.slice(0, 60))}`);
const r = doc.editParagraph({ ...target, page: 0, ids: [target.id], runs: [{ text, style: target.runs[0].style }] });
console.log(`laid out in ${r.layout.lineCount} line(s) with ${r.layout.fonts.join(", ")}; changed pages ${r.changedPages}`);
const out = output("wrivy-edit-paragraph.pdf");
fs.writeFileSync(out, doc.save());
console.log(`wrote ${out}`);
