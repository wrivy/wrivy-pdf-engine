// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// node examples/node/redact.mjs [in.pdf] [out.pdf]   (TERM="secret words")
// Finds every occurrence of a term and removes it for real (text, pixels,
// links and the same string in the outline / metadata).
import fs from "node:fs";
import { PdfEngine } from "../../src/index.mjs";
import { input, output } from "./_input.mjs";

const term = process.env.TERM_TO_REDACT ?? "alpha";
const engine = await PdfEngine.create({ fontFetch: false });
const doc = engine.open(input());
const hits = doc.findText(term);
console.log(`${hits.total} match(es) of "${term}"; outside pages:`, doc.findTextOutsidePages([{ find: term }]));
const byPage = new Map();
for (const m of hits.matches) byPage.set(m.page, [...(byPage.get(m.page) ?? []), ...m.rects]);
const r = doc.redact([...byPage].map(([page, rects]) => ({ page, rects })), { fill: "black", cleanText: [{ find: term }] });
console.log(`redacted pages ${r.changedPages}; links removed ${r.linksRemoved}; left: ${doc.findText(term).total}`);
const out = output("wrivy-redact.pdf");
fs.writeFileSync(out, doc.save());
console.log(`wrote ${out}`);
