// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// node examples/node/pages.mjs [in.pdf] [out.pdf]
// Page operations, a page-number footer, an outline and PDF/A export.
import fs from "node:fs";
import { PdfEngine } from "../../src/index.mjs";
import { input, output } from "./_input.mjs";

const engine = await PdfEngine.create({ fontFetch: false });
const doc = engine.open(input());
doc.insertBlankPage(doc.pageCount);
doc.rotatePages([0], 90);
doc.rotatePages([0], -90);
doc.addStamp({ kind: "header", position: "footer", text: "Page {page} of {pages}", size: 9 });
doc.setOutline(doc.suggestOutline({ maxLevels: 2 }).items);
console.log(`${doc.pageCount} pages; outline:`, doc.getOutline().map((i) => `${i.title} → page ${i.dest?.page}`));
const first = doc.extractPages([0]);
console.log(`extracted page 1 into ${first.length} bytes; document still has ${doc.pageCount} pages`);
const { bytes, report } = doc.saveAsPdfA({ now: new Date().toISOString() });
console.log(`PDF/A: ${report.conformance}, ${report.errors.length} error(s); validation:`, engine.open(bytes).validatePdfA().conformant);
const out = output("wrivy-pages.pdf");
fs.writeFileSync(out, bytes);
console.log(`wrote ${out}`);
