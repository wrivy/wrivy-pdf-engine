// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PdfEngine } from "../../src/index.mjs";
import { engine, richPdf, signedPdf, syntheticPdf, throwsCode, paragraph, style } from "./helpers.mjs";

test("bytes, pageCount, getBytes, getPageCount", async () => {
  const doc = (await engine()).open(richPdf());
  assert.ok(doc.bytes instanceof Uint8Array);
  assert.equal(doc.getBytes(), doc.bytes);
  assert.equal(doc.pageCount, 3);
  assert.equal(doc.getPageCount(), 3);
});

test("save: final output re-opens; working save is fast and complete", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  const p = paragraph(doc, 0, "first body");
  doc.editParagraph({ ...p, runs: [{ text: "Saved paragraph text.", style: style(p) }] });
  const final = doc.save();
  const working = doc.save({ mode: "working" });
  for (const b of [final, working]) assert.match(e.open(b).extractText(), /Saved paragraph text\./);
  throwsCode(() => doc.save({ mode: "fast" }), "INVALID_ARGUMENT");
});

test("saveEncrypted / saveDecrypted round trip with permissions", async () => {
  const e = await engine();
  const doc = e.open(richPdf());
  throwsCode(() => doc.saveEncrypted({ userPassword: "" }), "INVALID_ARGUMENT");
  throwsCode(() => doc.saveEncrypted({ userPassword: "x".repeat(128) }), "INVALID_ARGUMENT");
  const enc = doc.saveEncrypted({ userPassword: "user", ownerPassword: "owner", permissions: -4 });
  throwsCode(() => e.open(enc), "PASSWORD_REQUIRED");
  const opened = e.open(enc, { password: "user" });
  assert.equal(opened.pageCount, 3);
  assert.equal(e.open(enc, { password: "owner" }).pageCount, 3);
  const plain = opened.saveDecrypted();
  assert.equal(e.open(plain).pageCount, 3);
  assert.match(e.open(plain).extractText(), /Quarterly Report/);
});

test("isSigned, listSignatures (structural signature), saveIncrementalOver", async () => {
  const e = await engine();
  const unsigned = e.open(richPdf());
  assert.equal(unsigned.isSigned(), false);
  assert.deepEqual(unsigned.listSignatures(), []);
  assert.equal(unsigned.saveIncrementalOver(richPdf()), null);
  const base = signedPdf();
  const doc = e.open(base);
  assert.equal(doc.isSigned(), true);
  const [sig] = doc.listSignatures();
  assert.equal(sig.field, "Signature1");
  assert.equal(sig.page, 0);
  assert.equal(sig.signed, true);
  assert.equal(sig.status, "invalid", "a zero-filled signature value does not verify");
  assert.equal(sig.byteRangeOk, true);
  doc.setMetadata({ title: "Changed after signing" });
  const out = doc.saveIncrementalOver(base);
  assert.ok(out.length > base.length);
  assert.deepEqual(out.subarray(0, base.length), base, "the signed bytes stay untouched");
  assert.equal(e.open(out).getMetadata().title, "Changed after signing");
});

test("listSignatures verifies a real CMS signature (openssl)", async (t) => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
  } catch {
    t.skip("openssl not available");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrivy-sig-"));
  try {
    const key = path.join(dir, "k.pem"),
      cert = path.join(dir, "c.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=Wrivy Test Signer"], { stdio: "ignore" });
    const bytes = signedPdf((data) => {
      const inFile = path.join(dir, "in.bin");
      fs.writeFileSync(inFile, data);
      return new Uint8Array(execFileSync("openssl", ["cms", "-sign", "-binary", "-in", inFile, "-signer", cert, "-inkey", key, "-outform", "DER", "-md", "sha256"]));
    });
    const e = await engine();
    const doc = e.open(bytes);
    const [sig] = doc.listSignatures();
    assert.equal(sig.status, "valid", JSON.stringify(sig.problems));
    assert.match(JSON.stringify(sig.signer), /Wrivy Test Signer/);
    doc.setMetadata({ title: "after" });
    const updated = doc.saveIncrementalOver(bytes);
    const [again] = e.open(updated).listSignatures();
    assert.equal(again.status, "valid_modified_after");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getMetadata / setMetadata (ISO dates, custom keys)", async () => {
  const doc = (await engine()).open(richPdf());
  const m = doc.getMetadata();
  assert.equal(m.title, "Rich fixture");
  assert.equal(m.author, "Wrivy tests");
  assert.equal(m.creationDate, "2024-01-02T03:04:05Z");
  const r = doc.setMetadata({ title: "New title \u6807\u9898", subject: "S", modificationDate: "2025-06-01T12:00:00Z", Custom: "x" });
  assert.equal(r.changed, true);
  assert.deepEqual(r.changedPages, []);
  const n = doc.getMetadata();
  assert.equal(n.title, "New title \u6807\u9898");
  assert.equal(n.subject, "S");
  assert.equal(n.modificationDate, "2025-06-01T12:00:00Z");
  throwsCode(() => doc.setMetadata({ title: 5 }), "INVALID_ARGUMENT");
});

test("undo / redo, historyLimit, and failed writes leave the document unchanged", async () => {
  const e = await PdfEngine.create({ fontFetch: false, historyLimit: 2 });
  const doc = e.open(syntheticPdf());
  const original = doc.bytes;
  assert.equal(doc.undo(), false);
  doc.rotatePages([0], 90);
  doc.rotatePages([0], 90);
  doc.rotatePages([0], 90);
  assert.equal(doc.undo(), true);
  assert.equal(doc.undo(), true);
  assert.equal(doc.undo(), false, "only two steps are kept");
  assert.equal(doc.redo(), true);
  assert.equal(doc.redo(), true);
  assert.equal(doc.redo(), false);
  const before = doc.bytes;
  throwsCode(() => doc.editLinks([{ page: 0, type: "delete", id: 99 }]), "NOT_FOUND");
  assert.equal(doc.bytes, before, "a throwing write does not swap the snapshot");
  const off = (await PdfEngine.create({ fontFetch: false, historyLimit: 0 })).open(syntheticPdf());
  off.rotatePages([0], 90);
  assert.equal(off.undo(), false);
  assert.notEqual(original, doc.bytes);
});

test("close frees the document; later calls throw DISPOSED", async () => {
  const doc = (await engine()).open(syntheticPdf());
  doc.close();
  throwsCode(() => doc.analyzePage(0), "DISPOSED");
  doc.close();
});
