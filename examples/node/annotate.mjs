// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// node examples/node/annotate.mjs [in.pdf] [out.pdf]
// Highlights a phrase, adds a note and a free-text box, then lists annotations.
import fs from "node:fs";
import { PdfEngine } from "../../src/index.mjs";
import { input, output } from "./_input.mjs";

const engine = await PdfEngine.create({ fontFetch: false });
const doc = engine.open(input());
const phrase = process.env.PHRASE ?? "alpha";
const hits = doc.findText(phrase);
for (const m of hits.matches) doc.addAnnotation(m.page, { type: "highlight", quads: m.rects, contents: `"${phrase}"` });
doc.addAnnotation(0, { type: "note", at: [540, 60], contents: "Reviewed by the SDK example" });
doc.addAnnotation(0, { type: "freeText", rect: [330, 140, 560, 180], text: "Approved", size: 12, color: "#1a5fb4" });
for (const a of doc.listAnnotations()) console.log(`page ${a.page}: ${a.type} ${a.id} ${a.contents ?? ""}`);
const out = output("wrivy-annotate.pdf");
fs.writeFileSync(out, doc.save());
console.log(`wrote ${out}`);
