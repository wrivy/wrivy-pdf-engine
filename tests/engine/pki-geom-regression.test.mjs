// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

import { Bounds } from "../../runtime/engine/pdf/geometry.mjs";
import {
  computePathBounds,
  expandBoundsForStroke,
  VectorShape,
  PenStyle,
  GlyphRun,
} from "../../runtime/engine/pdf/vector.mjs";
import { PageView, isAnnotationOcHidden } from "../../runtime/engine/pdf/page.mjs";
import { PdfFile } from "../../runtime/engine/pdf/file.mjs";
import { der, oid, sha1, publicKey, verifySignature, verifyCMS } from "../../runtime/engine/pki.mjs";
import { listSignatures } from "../../runtime/engine/signatures.mjs";
import { parseType3CharProcMetrics } from "../../runtime/engine/pdf/font/pdffont.mjs";
import { writePdf, signedPdf } from "../fixtures/rich.mjs";

function assertNoNegativeZero(arr, label = "") {
  for (let i = 0; i < arr.length; i++) {
    assert.equal(Object.is(arr[i], -0), false, `Found -0 at index ${i} in ${label}: ${JSON.stringify(arr)}`);
  }
}

function buildEmBlock(k, digestInfoBytes) {
  const psLen = k - 3 - digestInfoBytes.length;
  assert.ok(psLen >= 8, `DigestInfo too large for k=${k}`);
  const em = new Uint8Array(k);
  em[0] = 0x00;
  em[1] = 0x01;
  em.fill(0xff, 2, 2 + psLen);
  em[2 + psLen] = 0x00;
  em.set(digestInfoBytes, 3 + psLen);
  return em;
}

function rawRsaSignEm(privateKey, em) {
  return new Uint8Array(
    crypto.privateEncrypt(
      { key: privateKey, padding: crypto.constants.RSA_NO_PADDING },
      Buffer.from(em),
    ),
  );
}

test("1. vector.mjs numeric stroke=0 hairline pad & zero -0 leak on early return", () => {
  const hline = new VectorShape().moveTo(20, 20).lineTo(100, 20);
  const bHairNum = computePathBounds(hline, 0, [1, 0, 0, -1, 0, 200]);
  assertNoNegativeZero(bHairNum, "numericStroke0");
  assert.deepEqual(bHairNum, [19.5, 179.5, 100.5, 180.5]);

  const cleaned = expandBoundsForStroke([-0, -0, 10, 10], null);
  assertNoNegativeZero(cleaned, "expandNullStroke");
  assert.deepEqual(cleaned, [0, 0, 10, 10]);

  const gr = new GlyphRun();
  gr.showGlyph({ glyphBox: () => [0, 0, 1, 1] }, [10, 0, 0, 10, 0, 0], 1, 65, 0, 0);
  const gbNoStroke = gr.getBounds(null);
  const gbZeroStroke = gr.getBounds(0);
  assert.ok(gbZeroStroke[2] - gbNoStroke[2] === 0.5);

  const pen = new PenStyle({ lineWidth: 2 });
  assert.equal(pen.getLineWidth(), 2);
});

test("2. page.mjs disjoint box fallback & rotation -0 sanitation via PageView", () => {
  const pdf = writePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.276 841.89] /CropBox [1000 1000 1200 1200] /Rotate -90 >>",
  ]);
  const doc = new PdfFile(pdf);
  const pv = doc.page(0);
  assert.ok(pv instanceof PageView);
  assert.deepEqual(pv.getBounds("CropBox"), [0, 0, 841.89, 595.276]);
  assertNoNegativeZero(pv.getTransform(), "rot-90");
  assert.equal(isAnnotationOcHidden(null, null), false);
  assert.equal(Bounds.isInfinite(Bounds.empty), false);
  doc.close?.();
});

test("3. pki.mjs SHA-1 self-check & Wycheproof PKCS#1 v1.5 / OID / DER / RSA e=1 / ECDSA P-256/P-384/P-521 / RFC 4055 RSA-PSS checks", () => {
  for (const len of [0, 1, 55, 56, 63, 64, 65, 200]) {
    const buf = crypto.randomBytes(len);
    const expected = new Uint8Array(crypto.createHash("sha1").update(buf).digest());
    assert.deepEqual(sha1(new Uint8Array(buf)), expected, `SHA-1 mismatch at len=${len}`);
  }

  for (const rel of [
    "../../runtime/engine/pdf/vector.mjs",
    "../../runtime/engine/pdf/page.mjs",
    "../../runtime/engine/pki.mjs",
    "../../runtime/engine/signatures.mjs",
  ]) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), "utf8");
    const lines = src.split("\n");
    assert.equal(lines[0], "// Copyright (C) 2026 Wrivy.");
    assert.equal(lines[1], "// SPDX-License-Identifier: AGPL-3.0-only");
  }

  const { publicKey: pubKeyObj, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const parsedKey = publicKey(der(new Uint8Array(pubKeyObj.export({ type: "spki", format: "der" }))));
  const sigAlgSha256Rsa = der(
    new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b, 0x05, 0x00]),
  );
  const msg = new TextEncoder().encode("Adversarial ASN.1 test payload");
  const digest = new Uint8Array(crypto.createHash("sha256").update(msg).digest());

  const validNodeSig = new Uint8Array(crypto.sign("sha256", msg, privateKey));
  assert.equal(verifySignature(parsedKey, sigAlgSha256Rsa, validNodeSig, msg), true);
  const diNoNull = new Uint8Array([
    0x30, 0x2f, 0x30, 0x0b,
    0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
    0x04, 0x20, ...digest,
  ]);
  assert.equal(verifySignature(parsedKey, sigAlgSha256Rsa, rawRsaSignEm(privateKey, buildEmBlock(256, diNoNull)), msg), true);

  // Non-minimal BER lengths + high-tag-number tags inside DigestInfo MUST be rejected
  const diBerNonCanonical = new Uint8Array([
    0x3f, 0x10, 0x82, 0x00, 0x36,
    0x30, 0x81, 0x0e,
    0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
    0x05, 0x81, 0x00,
    0x1f, 0x04, 0x82, 0x00, 0x20,
    ...digest,
  ]);
  assert.equal(
    verifySignature(parsedKey, sigAlgSha256Rsa, rawRsaSignEm(privateKey, buildEmBlock(256, diBerNonCanonical)), msg),
    false,
  );

  // Malformed OID with leading 0x80 & trailing continuation bytes MUST be rejected
  const diMalformedOid = new Uint8Array([
    0x30, 0x36,
    0x30, 0x12,
    0x06, 0x0e, 0x60, 0x86, 0x48, 0x80, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0xff, 0xfe, 0xfd, 0xfc,
    0x05, 0x00,
    0x04, 0x20,
    ...digest,
  ]);
  assert.equal(
    verifySignature(parsedKey, sigAlgSha256Rsa, rawRsaSignEm(privateKey, buildEmBlock(256, diMalformedOid)), msg),
    false,
  );

  // ITU-T X.690 OID arc 2 decoding: 0x78 (120) -> "2.40", and 2.999.1 -> "2.999.1"
  assert.equal(oid(der(new Uint8Array([0x06, 0x01, 120]))), "2.40");
  assert.equal(oid(der(new Uint8Array([0x06, 0x03, 0x88, 0x37, 0x01]))), "2.999.1");
  assert.throws(() => oid(der(new Uint8Array([0x06, 0x02, 0x80, 0x01]))), /OID/);
  assert.throws(() => oid(der(new Uint8Array([0x06, 0x02, 0x2a, 0x86]))), /OID/);

  // RSA e = 1n or even e MUST be rejected
  const fakeKeyE1 = { kind: "rsa", n: parsedKey.n, e: 1n, bits: 2048 };
  const plainEm = buildEmBlock(
    256,
    new Uint8Array([
      0x30, 0x31, 0x30, 0x0d,
      0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
      0x05, 0x00, 0x04, 0x20, ...digest,
    ]),
  );
  assert.equal(verifySignature(fakeKeyE1, sigAlgSha256Rsa, plainEm, msg), false);

  // Empty & truncated indefinite-length DER inputs MUST throw
  assert.throws(() => der(new Uint8Array(0)), /ASN\.1/);
  assert.throws(() => der(new Uint8Array([0x30, 0x80])), /ASN\.1/);

  // Valid P-256, P-384, P-521 ECDSA signatures pass; non-canonical DER ECDSA fails
  for (const [curveName, sigAlgBytes, hashName] of [
    ["prime256v1", [0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02], "sha256"],
    ["secp384r1", [0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03], "sha384"],
    ["secp521r1", [0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x04], "sha512"],
  ]) {
    const ecPair = crypto.generateKeyPairSync("ec", { namedCurve: curveName });
    const ecSpki = new Uint8Array(ecPair.publicKey.export({ type: "spki", format: "der" }));
    const parsedEcKey = publicKey(der(ecSpki));
    assert.equal(parsedEcKey.kind, "ec");
    assert.ok(parsedEcKey.curve);
    const ecSig = new Uint8Array(crypto.sign(hashName, msg, ecPair.privateKey));
    const sigAlgEcdsa = der(new Uint8Array(sigAlgBytes));
    assert.equal(verifySignature(parsedEcKey, sigAlgEcdsa, ecSig, msg), true);

    const trailingEcSig = new Uint8Array(ecSig.length + 1);
    trailingEcSig.set(ecSig);
    assert.equal(verifySignature(parsedEcKey, sigAlgEcdsa, trailingEcSig, msg), false);
  }

  // RFC 4055 §3.1 RSA-PSS SHA-256 with explicit [1] mgf1(sha256) passes; omitted [1] defaults to mgf1SHA1 and rejects mgf1(sha256)
  const pssSig = new Uint8Array(
    crypto.sign("sha256", msg, {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    }),
  );
  const sigAlgPssFullSha256 = der(
    new Uint8Array([
      0x30, 0x3d,
      0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0a,
      0x30, 0x30,
      0xa0, 0x0d, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
      0xa1, 0x1a, 0x30, 0x18, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x08,
      0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
      0xa2, 0x03, 0x02, 0x01, 0x20,
    ]),
  );
  const sigAlgPssDefaultMgfSha1 = der(
    new Uint8Array([
      0x30, 0x21,
      0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0a,
      0x30, 0x14,
      0xa0, 0x0d, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01,
      0xa2, 0x03, 0x02, 0x01, 0x20,
    ]),
  );
  assert.equal(verifySignature(parsedKey, sigAlgPssFullSha256, pssSig, msg), true);
  assert.equal(verifySignature(parsedKey, sigAlgPssDefaultMgfSha1, pssSig, msg), false);
  assert.equal(verifySignature(fakeKeyE1, sigAlgPssFullSha256, pssSig, msg), false);
});

test("4. pdffont.mjs parseType3CharProcMetrics >400-byte header & non-numeric token reset", () => {
  const longComment = "% " + "A".repeat(400) + "\n500 0 10 -20 480 720 d1\n10 -20 470 740 re f\n";
  const proc = {
    decodedBytes: () => ({ asUint8Array: () => new TextEncoder().encode(longComment) }),
  };
  assert.deepEqual(parseType3CharProcMetrics(proc), {
    op: "d1",
    wx: 500,
    wy: 0,
    bbox: [10, -20, 480, 720],
  });

  const interrupted = "1 2 3 /BogusName 4 5 d1\n";
  const badProc = {
    decodedBytes: () => ({ asUint8Array: () => new TextEncoder().encode(interrupted) }),
  };
  assert.equal(parseType3CharProcMetrics(badProc), null);
});

test("5. verifyCMS & listSignatures reject encapsulated-eContent wrapping attacks on detached PDF signatures", (t) => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
  } catch {
    t.skip("openssl not available");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrivy-cms-wrap-"));
  try {
    const key = path.join(dir, "k.pem");
    const cert = path.join(dir, "c.pem");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=Wrivy CMS Test"],
      { stdio: "ignore" },
    );

    const legitPayload = new TextEncoder().encode("Original ByteRange PDF Payload");
    const tamperedPayload = new TextEncoder().encode("Tampered Attacker PDF Payload!");
    const inFile = path.join(dir, "in.bin");
    fs.writeFileSync(inFile, legitPayload);

    const detachedCms = new Uint8Array(
      execFileSync("openssl", ["cms", "-sign", "-binary", "-in", inFile, "-signer", cert, "-inkey", key, "-outform", "DER", "-md", "sha256"]),
    );
    const encapCms = new Uint8Array(
      execFileSync("openssl", ["cms", "-sign", "-nodetach", "-binary", "-in", inFile, "-signer", cert, "-inkey", key, "-outform", "DER", "-md", "sha256"]),
    );

    // 1. Detached CMS: passes on legitPayload, fails on tamperedPayload, returns structured error (no TypeError) when content omitted
    const okDetached = verifyCMS(detachedCms, legitPayload);
    assert.equal(okDetached.digestOk, true);
    assert.equal(okDetached.signatureOk, true);

    const badDetached = verifyCMS(detachedCms, tamperedPayload);
    assert.equal(badDetached.digestOk, false);
    assert.equal(badDetached.signatureOk, false);

    const missingContent = verifyCMS(detachedCms);
    assert.equal(missingContent.digestOk, false);
    assert.equal(missingContent.signatureOk, false);
    assert.match(missingContent.error || "", /missing signed content/);

    // 2. Encapsulated CMS: passes when content === null, MUST FAIL when caller supplies detached content (prevents CMS wrapping bypass!)
    const okEncap = verifyCMS(encapCms, null);
    assert.equal(okEncap.digestOk, true);
    assert.equal(okEncap.signatureOk, true);

    const wrapAttack = verifyCMS(encapCms, tamperedPayload);
    assert.equal(wrapAttack.digestOk, false);
    assert.equal(wrapAttack.signatureOk, false);
    assert.match(wrapAttack.error || "", /embedded eContent/);

    // 3. End-to-end PDF listSignatures: detached CMS is "valid", transplanted encapsulated CMS in detached field is "invalid"
    const validSignedPdf = signedPdf((data) => {
      const f = path.join(dir, "pdf.bin");
      fs.writeFileSync(f, data);
      return new Uint8Array(execFileSync("openssl", ["cms", "-sign", "-binary", "-in", f, "-signer", cert, "-inkey", key, "-outform", "DER", "-md", "sha256"]));
    });
    const docOk = new PdfFile(validSignedPdf);
    assert.equal(listSignatures(docOk, validSignedPdf).signatures[0].status, "valid");
    docOk.close?.();

    const wrappedSignedPdf = signedPdf(() => encapCms);
    const docWrap = new PdfFile(wrappedSignedPdf);
    assert.equal(listSignatures(docWrap, wrappedSignedPdf).signatures[0].status, "invalid");
    docWrap.close?.();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
