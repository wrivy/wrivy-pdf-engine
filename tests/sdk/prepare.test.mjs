// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Font preparation the worker runs before a synchronous call.
import test from "node:test";
import assert from "node:assert/strict";
import { prepareCall, runsPayload } from "../../src/internal/prepare.mjs";
import { textOf } from "../../runtime/engine/glyph-fonts.mjs";
import { PdfEngine } from "../../src/index.mjs";

const K = { G: { textOf }, C: { requiresShaping: (t) => /[\u0600-\u06ff]/.test(t) } };
const recorder = () => {
  const calls = [];
  return { calls, prepareText: async (text, options) => void calls.push([text, options]) };
};

test("a paragraph payload is prepared with its styled runs, so bold runs load their bold face", async () => {
  const payload = { direction: "rtl", runs: [{ text: "نص", style: { bold: true } }, { text: " عادي", style: {} }] };
  const e = recorder();
  await prepareCall(e, K, "preview", [payload, { scale: 1.5 }]);
  assert.equal(e.calls.length, 2);
  const [first, options] = e.calls[0];
  assert.equal(typeof first, "object");
  assert.deepEqual(first.runs, payload.runs);
  assert.equal(first.direction, "rtl");
  assert.deepEqual(options, { flow: false });
  assert.equal(typeof e.calls[1][0], "string");
});

test("a payload nested in an argument is found; plain text calls prepare text only", async () => {
  assert.ok(runsPayload([3, { payload: { runs: [{ text: "x" }] } }]));
  assert.equal(runsPayload([new Uint8Array(4), { text: "x" }]), null);
  const e = recorder();
  await prepareCall(e, K, "editFlow", [{ text: "héllo" }]);
  assert.deepEqual(e.calls, [["héllo", { flow: true }]]);
  const quiet = recorder();
  await prepareCall(quiet, K, "rotatePages", [[0], 90]);
  assert.deepEqual(quiet.calls, []);
});

test("a failing preparation does not throw (the call reports it)", async () => {
  const e = { prepareText: async () => { throw new Error("offline"); } };
  await prepareCall(e, K, "preview", [{ runs: [{ text: "نص", style: { bold: true } }] }]);
});

test("the real engine accepts a runs payload in prepareText", async () => {
  const engine = await PdfEngine.create({ fontFetch: false });
  await prepareCall(engine, K, "preview", [{ runs: [{ text: "Hello", style: { bold: true } }] }]);
});
