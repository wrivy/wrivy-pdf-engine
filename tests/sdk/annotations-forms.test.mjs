// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { engine, richPdf, syntheticPdf, isPng, throwsCode, CJK } from "./helpers.mjs";

test("listAnnotations reads markup annotations (not links, popups or widgets)", async () => {
  const doc = (await engine()).open(richPdf());
  const list = doc.listAnnotations();
  assert.equal(list.length, 1);
  const [note] = list;
  assert.equal(note.type, "note");
  assert.equal(note.id, "note-1");
  assert.equal(note.page, 0);
  assert.equal(note.contents, "Check the numbers");
  assert.equal(note.author, "Reviewer");
  assert.equal(note.color, "#ffff00");
  assert.deepEqual(doc.listAnnotations({ pages: [1] }), []);
});

test("addAnnotation writes every supported type with an appearance", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const inputs = [
    { type: "highlight", quads: [[72, 95, 300, 110]], color: "#ffee00", contents: "highlighted" },
    { type: "underline", quads: [[72, 125, 300, 140]] },
    { type: "strikeout", quads: [[72, 155, 300, 170]] },
    { type: "squiggly", quads: [[72, 185, 300, 200]] },
    { type: "ink", strokes: [[[100, 300], [150, 340], [200, 310]]], width: 2 },
    { type: "rectangle", rect: [320, 300, 420, 360], fill: "#00ff00" },
    { type: "ellipse", rect: [430, 300, 530, 360], color: "#0000ff" },
    { type: "line", from: [100, 400], to: [300, 450], width: 3 },
    { type: "note", at: [550, 400], contents: "A note", author: "SDK" },
    { type: "freeText", rect: [320, 420, 560, 470], text: "Free text \u4E2D\u6587 box", size: 11, color: "#333333" },
  ];
  const ids = inputs.map((a) => {
    const r = doc.addAnnotation(0, a);
    assert.equal(r.changed, true);
    assert.deepEqual(r.changedPages, [0]);
    return r.id;
  });
  assert.equal(new Set(ids).size, inputs.length);
  const list = doc.listAnnotations({ pages: [0] });
  assert.deepEqual(
    list.map((a) => a.type),
    ["note", "highlight", "underline", "strikeout", "squiggly", "ink", "rectangle", "ellipse", "line", "note", "freeText"],
  );
  const free = list.find((a) => a.type === "freeText");
  assert.equal(free.contents, "Free text \u4E2D\u6587 box");
  const hl = list.find((a) => a.type === "highlight");
  assert.deepEqual(hl.rect.map(Math.round), [72, 95, 300, 110]);
  assert.equal(hl.color, "#ffee00");
  // survives a final save and renders
  const reopened = e.open(doc.save());
  assert.equal(reopened.listAnnotations().length, 11);
  assert.ok(isPng(reopened.renderPage(0, { scale: 0.5 })));
  // on a rotated page the rect is in display space
  const rot = doc.addAnnotation(2, { type: "rectangle", rect: [100, 100, 200, 150] });
  const [r2] = doc.listAnnotations({ pages: [2] });
  assert.equal(r2.id, rot.id);
  assert.deepEqual(r2.rect.map(Math.round), [100, 100, 200, 150]);
  throwsCode(() => doc.addAnnotation(0, { type: "stamp" }), "INVALID_ARGUMENT");
  throwsCode(() => doc.addAnnotation(0, { type: "highlight", quads: [] }), "INVALID_ARGUMENT");
  throwsCode(() => doc.addAnnotation(0, { type: "rectangle", rect: [0, 0, 10, 10], color: "red" }), "INVALID_ARGUMENT");
});

test("removeAnnotations by id (popups go too)", async () => {
  const doc = (await engine()).open(richPdf());
  const { id } = doc.addAnnotation(1, { type: "ink", strokes: [[[10, 10], [20, 20]]] });
  const r = doc.removeAnnotations([{ page: 0, id: "note-1" }, { page: 1, id }]);
  assert.equal(r.removed, 2);
  assert.deepEqual(r.changedPages, [0, 1]);
  assert.deepEqual(doc.listAnnotations(), []);
  const annots = doc.listLinks()[0].links.length;
  assert.equal(annots, 2, "links are untouched");
  throwsCode(() => doc.removeAnnotations([{ page: 0, id: "missing" }]), "NOT_FOUND");
  throwsCode(() => doc.removeAnnotations([]), "INVALID_ARGUMENT");
});

test("importAnnotations copies a carrier's annotations onto mapped pages", async () => {
  const e = await engine();
  const carrier = e.open(syntheticPdf());
  carrier.addAnnotation(0, { type: "rectangle", rect: [50, 50, 150, 100], contents: "from carrier" });
  const doc = e.open(richPdf());
  const r = doc.importAnnotations(carrier.bytes, { mapping: [{ from: 0, to: 1 }] });
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, [1]);
  const [a] = doc.listAnnotations({ pages: [1] });
  assert.equal(a.type, "rectangle");
  assert.equal(a.contents, "from carrier");
});

test("importAnnotations without a carrier only removes origins and carries layer changes", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  // the note's object number, as the editor names an annotation it rewrites
  const text = Buffer.from(doc.bytes).toString("latin1");
  const at = text.indexOf("(note-1)");
  assert.ok(at > 0);
  const objects = [...text.slice(0, at).matchAll(/(\d+) 0 obj/g)];
  const origin = `${objects[objects.length - 1][1]}R`;
  // nothing to graft and nothing to remove: still a valid write
  const same = doc.importAnnotations(null, { layers: [{ id: "review", name: "Review" }] });
  assert.equal(typeof same.changed, "boolean");
  assert.equal(doc.listAnnotations().length, 1);
  const r = doc.importAnnotations(undefined, { removeOrigins: [origin] });
  assert.equal(r.changed, true);
  assert.deepEqual(doc.listAnnotations(), []);
  throwsCode(() => doc.importAnnotations(null, { mapping: [{ from: 0, to: 0 }] }), "INVALID_ARGUMENT");
});

test("importAnnotations without a carrier through the worker", async () => {
  const { PdfEngineWorker } = await import("../../src/worker-client.mjs");
  const w = await PdfEngineWorker.create({ fontFetch: false });
  try {
    const doc = await w.open(richPdf());
    let written = null;
    const r = await doc.importAnnotations(undefined, { removeOrigins: [], layers: [], onBytes: (b) => (written = b) });
    assert.equal(typeof r.changed, "boolean");
    assert.ok(written === null || written instanceof Uint8Array);
  } finally {
    w.terminate();
  }
});

test("flattenAnnotations bakes annotations into the page content", async () => {
  const doc = (await engine()).open(richPdf());
  doc.addAnnotation(1, { type: "rectangle", rect: [50, 50, 150, 100], fill: "#ff0000" });
  const before = doc.renderPage(1, { scale: 0.5 });
  const r = doc.flattenAnnotations();
  assert.equal(r.changed, true);
  assert.deepEqual(doc.listAnnotations(), []);
  assert.deepEqual(doc.listFormFields(), [], "form widgets are flattened as well");
  assert.deepEqual(doc.renderPage(1, { scale: 0.5 }), before, "the page looks the same");
});

test("listFormFields: text, check box, radio group, combo box", async () => {
  const doc = (await engine()).open(richPdf());
  const fields = Object.fromEntries(doc.listFormFields().map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(fields), ["name", "agree", "color", "country"]);
  assert.equal(fields.name.type, "text");
  assert.equal(fields.name.value, "Ada");
  assert.equal(fields.agree.type, "checkbox");
  assert.equal(fields.agree.value, false);
  assert.deepEqual(fields.agree.options, ["Yes"]);
  assert.equal(fields.color.type, "radio");
  assert.equal(fields.color.value, "red");
  assert.deepEqual(fields.color.options.sort(), ["blue", "red"]);
  assert.equal(fields.color.widgets.length, 2);
  assert.equal(fields.country.type, "choice");
  assert.equal(fields.country.value, "fr");
  assert.deepEqual(fields.country.options, ["France", "Germany", "Japan"]);
  assert.deepEqual(fields.name.rect.map(Math.round), [300, 372, 500, 392]);
});

test("setFormFieldValues redraws appearances (Unicode values too)", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const r = doc.setFormFieldValues({ name: "Grace \u970D\u73C0", agree: true, color: "blue", country: "Japan" });
  assert.equal(r.changed, true);
  assert.deepEqual(r.fields, ["name", "agree", "color", "country"]);
  assert.deepEqual(r.changedPages, [0]);
  const values = Object.fromEntries(e.open(doc.save()).listFormFields().map((f) => [f.name, f.value]));
  assert.deepEqual(values, { name: "Grace \u970D\u73C0", agree: true, color: "blue", country: "jp" });
  throwsCode(() => doc.setFormFieldValues({ missing: "x" }), "NOT_FOUND");
  throwsCode(() => doc.setFormFieldValues({ agree: 3 }), "INVALID_ARGUMENT");
  throwsCode(() => doc.setFormFieldValues({ country: "Mars" }), "INVALID_ARGUMENT");
  throwsCode(() => doc.setFormFieldValues({ color: "green" }), "INVALID_ARGUMENT");
  // flattening keeps the filled value visible as page content
  doc.flattenForms();
  assert.deepEqual(doc.listFormFields(), []);
  assert.match(doc.extractText({ pages: [0] }), /Grace/);
});

test("refreshFormAppearances (dry run and write)", async () => {
  const doc = (await engine()).open(richPdf());
  const dry = doc.refreshFormAppearances({ mode: "all", dryRun: true });
  assert.equal(dry.changed, false);
  assert.ok(dry.fields.includes("name"));
  const r = doc.refreshFormAppearances({ mode: "missing" });
  assert.equal(r.changed, true);
  assert.ok(r.fields.includes("name"));
  assert.equal(doc.refreshFormAppearances({ mode: "wide" }).changed, false, "nothing wide is left to redraw");
  throwsCode(() => doc.refreshFormAppearances({ mode: "some" }), "INVALID_ARGUMENT");
});

test("flattenForms keeps other annotations", async () => {
  const doc = (await engine()).open(richPdf());
  const r = doc.flattenForms();
  assert.equal(r.changed, true);
  assert.deepEqual(doc.listFormFields(), []);
  assert.equal(doc.listAnnotations().length, 1);
  assert.doesNotMatch(JSON.stringify(doc.getMetadata()), CJK);
});
