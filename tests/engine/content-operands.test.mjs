// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Content-stream operands converted to PDF objects: arrays and dictionaries,
// nested values and indirect references.
import test from "node:test";
import assert from "node:assert/strict";

import { operators, operandObject } from "../../runtime/engine/content-tokens.mjs";
import { PdfFile } from "../../runtime/engine/pdf/file.mjs";

const operandsOf = (d, src) => {
  const out = [];
  for (const op of operators(src, d, null, true)) for (const a of op.args) if (a?.type === "array" || a?.type === "dict") out.push({ op: op.op, a });
  return out;
};

test("array operands become PDF arrays", () => {
  const d = new PdfFile();
  const [{ op, a }] = operandsOf(d, "[3 4] 0 d");
  assert.equal(op, "d");
  const arr = operandObject(d, a);
  assert.ok(arr.holdsList());
  assert.equal(arr.length, 2);
  assert.equal(arr.lookup(0).numberValue(), 3);
  assert.equal(arr.lookup(1).numberValue(), 4);
});

test("marked-content property dictionaries keep nested arrays, names and references", () => {
  const d = new PdfFile();
  const [{ op, a }] = operandsOf(d, "/Span << /MCID 7 /Lang (en) /Arr [1 /N [2 3]] /Ref 12 0 R >> BDC (x) Tj EMC");
  assert.equal(op, "BDC");
  const dict = operandObject(d, a);
  assert.equal(dict.lookup("MCID").numberValue(), 7);
  const arr = dict.lookup("Arr");
  assert.ok(arr.holdsList());
  assert.equal(arr.length, 3);
  assert.equal(arr.lookup(0).numberValue(), 1);
  assert.equal(arr.lookup(1).nameValue(), "N");
  assert.ok(arr.lookup(2).holdsList());
  assert.equal(arr.lookup(2).length, 2);
  const ref = dict.v.get("Ref");
  assert.ok(ref.isReference());
  assert.equal(ref.objectNumber(), 12);
});
