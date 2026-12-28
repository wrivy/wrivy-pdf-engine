// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// node examples/node/fill-form.mjs [in.pdf] [out.pdf]
// Lists the form fields, fills them and flattens the result.
import fs from "node:fs";
import { PdfEngine } from "../../src/index.mjs";
import { input, output } from "./_input.mjs";

const engine = await PdfEngine.create({ fontFetch: false });
const doc = engine.open(input());
for (const f of doc.listFormFields()) console.log(`${f.name} (${f.type}) = ${JSON.stringify(f.value)}${f.options ? ` options ${JSON.stringify(f.options)}` : ""}`);
const values = {};
for (const f of doc.listFormFields()) {
  if (f.type === "text") values[f.name] = "Grace Hopper";
  else if (f.type === "checkbox") values[f.name] = true;
  else if ((f.type === "radio" || f.type === "choice") && f.options?.length) values[f.name] = f.options[f.options.length - 1];
}
const r = doc.setFormFieldValues(values);
console.log(`filled ${r.fields.join(", ")}`);
doc.flattenForms();
const out = output("wrivy-fill-form.pdf");
fs.writeFileSync(out, doc.save());
console.log(`wrote ${out} (flattened)`);
