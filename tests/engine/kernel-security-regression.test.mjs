// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

import { PdfFile } from "../../runtime/engine/pdf/file.mjs";
import { CanvasSink } from "../../runtime/engine/pdf/canvas-sink.mjs";
import { Affine } from "../../runtime/engine/pdf/geometry.mjs";
import { resolvePdfFont } from "../../runtime/engine/pdf/font/pdffont.mjs";
import {
  charBidiClass,
  resolveRunBidiLevel,
  presentationForm,
} from "../../runtime/engine/pdf/unicode.mjs";
import * as pkiMod from "../../runtime/engine/pki.mjs";
import { writePdf } from "../fixtures/rich.mjs";

const enc = new TextEncoder();
const makeStream = (s, dict = "<< >>") => ({
  dict,
  data: typeof s === "string" ? enc.encode(s) : s,
});

describe("Kernel and cryptographic regression suite", () => {
  it("Type 3 CharProcs render vector shapes onto custom CanvasSinks unless _handlesType3 is true", () => {
    const pdf = writePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F3 5 0 R >> >> >>",
      makeStream("BT /F3 20 Tf 50 100 Td (a) Tj ET"),
      "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 97 /LastChar 97 /Widths [500] /Encoding << /Differences [97 /a] >> /CharProcs << /a 6 0 R >> >>",
      makeStream("500 0 0 0 400 400 d1 0 0 400 400 re f"),
    ]);

    const f = new PdfFile(pdf);
    try {
      let customShapes = 0;
      const customSink = new CanvasSink({
        paintShape() {
          customShapes++;
        },
      });
      f.page(0).paintContent(customSink, Affine.unit);
      assert.ok(customShapes >= 1, "custom CanvasSink must receive Type 3 CharProc paintShape");

      let nativeShapes = 0;
      let nativeGlyphs = 0;
      const nativeSink = new CanvasSink({
        paintShape() {
          nativeShapes++;
        },
        paintGlyphs() {
          nativeGlyphs++;
        },
      });
      nativeSink._handlesType3 = true;
      f.page(0).paintContent(nativeSink, Affine.unit);
      assert.equal(nativeShapes, 0, "_handlesType3 sink must not receive redundant CharProc shapes");
      assert.equal(nativeGlyphs, 1, "_handlesType3 sink receives paintGlyphs");
    } finally {
      f.close();
    }
  });

  it("8-bit grayscale /SMask composites via openMask(luminosity=true) rather than limitToStencil", () => {
    const pdf = writePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>",
      makeStream("1 1 1 rg 0 0 100 100 re f q 100 0 0 100 0 0 cm /Im0 Do Q"),
      makeStream(
        new Uint8Array([255, 0, 0, 255, 0, 0]),
        "<< /Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask 6 0 R >>",
      ),
      makeStream(
        new Uint8Array([0, 128]),
        "<< /Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 >>",
      ),
    ]);

    const f = new PdfFile(pdf);
    const events = [];
    try {
      const sink = new CanvasSink({
        openMask: (e) => events.push(`openMask(lum=${Boolean(e?.luminosity)})`),
        sealMask: () => events.push("sealMask"),
        limitToStencil: () => events.push("limitToStencil"),
        paintBitmap: () => events.push("paintBitmap"),
      });
      f.page(0).paintContent(sink, Affine.unit);
    } finally {
      f.close();
    }

    assert.equal(events.includes("openMask(lum=true)"), true);
    assert.equal(events.includes("paintBitmap"), true);
    assert.equal(events.includes("sealMask"), true);
    assert.equal(events.includes("limitToStencil"), false);
  });

  it("pki.mjs RSA PKCS#1 v1.5 enforces strict RFC 8017 §9.2 ASN.1 DigestInfo and rejects forgery vectors", () => {
    const { publicKey: pubKeyObj, privateKey: privKeyObj } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicExponent: 65537,
    });
    const spkiDer = new Uint8Array(pubKeyObj.export({ type: "spki", format: "der" }));
    const parsedKey = pkiMod.publicKey(pkiMod.der(spkiDer));
    const msg = enc.encode("Signed PDF ByteRange payload");
    const sha256Hash = new Uint8Array(crypto.createHash("sha256").update(msg).digest());
    const sigAlgNode = pkiMod.der(
      new Uint8Array(Buffer.from("300d06092a864886f70d01010b0500", "hex")),
    );

    const validDi = Buffer.concat([
      Buffer.from("3031300d060960864801650304020105000420", "hex"),
      Buffer.from(sha256Hash),
    ]);
    const validDiOmittedParams = Buffer.concat([
      Buffer.from("302f300b06096086480165030402010420", "hex"),
      Buffer.from(sha256Hash),
    ]);

    function signRawEm(diBuf, trailingBuf = Buffer.alloc(0)) {
      const k = 256;
      const psLen = k - 3 - diBuf.length - trailingBuf.length;
      const em = Buffer.concat([
        Buffer.from([0x00, 0x01]),
        Buffer.alloc(psLen, 0xff),
        Buffer.from([0x00]),
        diBuf,
        trailingBuf,
      ]);
      return new Uint8Array(
        crypto.privateEncrypt({ key: privKeyObj, padding: crypto.constants.RSA_NO_PADDING }, em),
      );
    }

    // 1. Valid DigestInfo with explicit NULL (05 00) and omitted NULL both pass
    assert.equal(
      pkiMod.verifySignature(
        parsedKey,
        sigAlgNode,
        signRawEm(validDi),
        msg,
        "2.16.840.1.101.3.4.2.1",
      ),
      true,
    );
    assert.equal(
      pkiMod.verifySignature(
        parsedKey,
        sigAlgNode,
        signRawEm(validDiOmittedParams),
        msg,
        "2.16.840.1.101.3.4.2.1",
      ),
      true,
    );

    // 2. Trailing garbage after DigestInfo MUST be rejected
    const sigTrailing = signRawEm(validDi, Buffer.from("deadbeefcafebabe", "hex"));
    assert.equal(
      pkiMod.verifySignature(parsedKey, sigAlgNode, sigTrailing, msg, "2.16.840.1.101.3.4.2.1"),
      false,
    );

    // 3. Spoofed OID (SHA-1 OID 1.3.14.3.2.26 wrapping SHA-256 digest bytes) MUST be rejected
    const spoofedOidDi = Buffer.concat([
      Buffer.from("302d300906052b0e03021a05000420", "hex"),
      Buffer.from(sha256Hash),
    ]);
    assert.equal(
      pkiMod.verifySignature(
        parsedKey,
        sigAlgNode,
        signRawEm(spoofedOidDi),
        msg,
        "2.16.840.1.101.3.4.2.1",
      ),
      false,
    );

    // 4. Non-NULL AlgorithmIdentifier parameter injection MUST be rejected
    const injectedParamDi = Buffer.concat([
      Buffer.from("3032300e06096086480165030402010401000420", "hex"),
      Buffer.from(sha256Hash),
    ]);
    assert.equal(
      pkiMod.verifySignature(
        parsedKey,
        sigAlgNode,
        signRawEm(injectedParamDi),
        msg,
        "2.16.840.1.101.3.4.2.1",
      ),
      false,
    );

    // 5. Truncated signature buffer MUST be rejected
    assert.equal(
      pkiMod.verifySignature(
        parsedKey,
        sigAlgNode,
        signRawEm(validDi).subarray(1),
        msg,
        "2.16.840.1.101.3.4.2.1",
      ),
      false,
    );
  });

  it("unicode.mjs: preserves SPDX Unicode-3.0 notice, NFKC presentationForm, and safe non-integer bidi guards", () => {
    const src = fs.readFileSync(
      new URL("../../runtime/engine/pdf/unicode.mjs", import.meta.url),
      "utf8",
    );
    assert.ok(src.includes("SPDX-License-Identifier: AGPL-3.0-only AND Unicode-3.0"));
    assert.ok(src.includes("/*!"));
    assert.equal(charBidiClass(NaN), "N");
    assert.equal(charBidiClass(-1), "N");
    assert.equal(charBidiClass(0x110000), "N");
    assert.equal(charBidiClass(0x05d0), "R");
    assert.equal(charBidiClass(0x0020), "N");
    assert.equal(charBidiClass(0x0041), "L");
    assert.equal(resolveRunBidiLevel(null, 1), 1);
    assert.equal(resolveRunBidiLevel([], 0), 0);
    assert.equal(presentationForm(0xfb2c), "\u05e9\u05bc\u05c1");
  });

  it("pdffont.mjs: parses Type 3 d1 past >256-byte comment headers, preserves astral ToUnicode, and uses clean Type3_<objNum> name", () => {
    const longComment = "% " + "comment-padding-".repeat(25) + "\n"; // >400 bytes
    assert.ok(longComment.length > 320);

    const cmap = `
/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CMapName /AstralMap def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
1 beginbfchar
<61> <D83DDE00>
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;

    const pdf = writePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F3 5 0 R >> >> >>",
      makeStream("BT /F3 20 Tf 10 10 Td (a) Tj ET"),
      "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 97 /LastChar 97 /Encoding << /Differences [97 /a] >> /CharProcs << /a 6 0 R >> /ToUnicode 7 0 R >>",
      makeStream(`${longComment}620 0 15 -25 590 740 d1 15 -25 575 765 re f`),
      makeStream(cmap),
    ]);

    const f = new PdfFile(pdf);
    try {
      const pageDict = f.page(0).getObject();
      const res = pageDict.lookup("Resources");
      const fontRef = res.lookup("Font")._target().v.get("F3");
      const pf = resolvePdfFont(f, fontRef, res);

      assert.match(pf.name, /^Type3_\d+$/);
      assert.ok(Math.abs(pf.glyphAdvance(97, 0) - 0.62) < 1e-9);
      assert.deepEqual(pf.glyphBox(97), [0.015, -0.025, 0.59, 0.74]);

      const run = pf.decodeTextBytes(new Uint8Array([0x61]));
      assert.equal(run.length, 1);
      assert.equal(run[0].ucs, 0x1f600);
    } finally {
      f.close();
    }
  });

  it("file.mjs: reorderPages scrubs dangling link annotations and promotes surviving child bookmarks cleanly", () => {
    const pdf = writePdf([
      "<< /Type /Catalog /Pages 2 0 R /Outlines 7 0 R >>",
      "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [5 0 R 6 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
      "<< /Type /Annot /Subtype /Link /Rect [10 10 50 50] /Dest [4 0 R /XYZ 0 200 0] >>", // points to deleted page 1!
      "<< /Type /Annot /Subtype /Link /Rect [60 10 100 50] /Dest [3 0 R /XYZ 0 200 0] >>", // points to surviving page 0!
      "<< /Type /Outlines /First 8 0 R /Last 8 0 R /Count 2 >>",
      "<< /Title (DeletedParent) /Parent 7 0 R /Dest [4 0 R /Fit] /First 9 0 R /Last 9 0 R /Count 1 >>",
      "<< /Title (SurvivingChild) /Parent 8 0 R /Dest [3 0 R /Fit] >>",
    ]);

    const f = new PdfFile(pdf);
    try {
      f.reorderPages([0]); // delete page index 1 (object 4 0 R)
      const saved = f.serialize();
      const reopened = new PdfFile(saved);
      try {
        assert.equal(reopened.pageCount(), 1);
        const annots = reopened.page(0).getObject().lookup("Annots");
        assert.equal(annots.length, 1, "dangling link to deleted page must be pruned");

        const outlines = reopened.getCatalog().lookup("Outlines");
        const firstOutline = outlines.lookup("First");
        assert.ok(firstOutline && !firstOutline.isAbsent(), "child outline must survive");
      } finally {
        reopened.close();
      }
    } finally {
      f.close();
    }
  });

  it("interpret.mjs: resolves real PdfFile indirect OCG references with duplicate /Name cleanly", () => {
    const pdf = writePdf([
      "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R 6 0 R] /D << /BaseState /ON /OFF [6 0 R] >> >> >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Properties << /L1 5 0 R /L2 6 0 R >> >> >>",
      makeStream("/OC /L1 BDC 10 10 20 20 re f EMC /OC /L2 BDC 50 50 20 20 re f EMC"),
      "<< /Type /OCG /Name (SameName) >>",
      "<< /Type /OCG /Name (SameName) >>",
    ]);
    const f = new PdfFile(pdf);
    try {
      let painted = 0;
      const sink = new CanvasSink({
        paintShape() {
          painted++;
        },
      });
      f.page(0).paintContent(sink, Affine.unit);
      assert.equal(painted, 1, "only 5 0 R should be visible while 6 0 R with identical /Name is OFF");
    } finally {
      f.close();
    }
  });
});


