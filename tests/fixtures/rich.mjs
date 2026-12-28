// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic, independently generated PDF fixtures for the SDK tests.
// Written byte by byte (no PDF library): text, an image, links, an outline,
// AcroForm fields, an annotation, an optional-content layer, a rotated page,
// and a signed variant. No external files, fonts or credentials.

const enc = new TextEncoder();

/** Serializes numbered objects into a PDF with a classic xref table. */
export function writePdf(objects, { root = 1, info = null, trailerExtra = "" } = {}) {
  const chunks = [];
  let length = 0;
  const push = (x) => {
    const b = typeof x === "string" ? latin1(x) : x;
    chunks.push(b);
    length += b.length;
  };
  push("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  const offsets = [];
  objects.forEach((obj, i) => {
    offsets.push(length);
    push(`${i + 1} 0 obj\n`);
    if (typeof obj === "string") push(obj);
    else {
      push(`${obj.dict.replace(/>>\s*$/, "")} /Length ${obj.data.length} >>\nstream\n`);
      push(obj.data);
      push("\nendstream");
    }
    push("\nendobj\n");
  });
  const xref = length;
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (const o of offsets) push(`${String(o).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${objects.length + 1} /Root ${root} 0 R${info ? ` /Info ${info} 0 R` : ""}${trailerExtra} >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
function latin1(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255;
  return b;
}
const stream = (dict, text) => ({ dict, data: typeof text === "string" ? enc.encode(text) : text });

/**
 * Three pages (612×792; the third rotated 90°):
 *  - page 0: heading, two body paragraphs, an RGB image, a URI link, a GoTo
 *    link to page 2, a text note, AcroForm fields (text, check box, radio
 *    group, combo box) and text inside the optional-content layer "Notes";
 *  - page 1: two paragraphs ("Second page …", a word "alpha" twice);
 *  - page 2: rotated, one paragraph.
 * Outline: "Introduction" → page 0, "Details" → page 1.
 */
export function richPdf() {
  // object numbers
  const N = {
    catalog: 1, pages: 2, p0: 3, p1: 4, p2: 5, font: 6, fontB: 7, c0: 8, c1: 9, c2: 10, img: 11,
    linkUri: 12, linkGo: 13, note: 14, acro: 15, fName: 16, fAgree: 17, fColor: 18, wRed: 19, wBlue: 20,
    fCountry: 21, outlines: 22, o1: 23, o2: 24, ocg: 25, info: 26, apOn: 27, apOff: 28, apRed: 29, apBlue: 30,
    apOffR: 31, popup: 32,
  };
  const ref = (k) => `${N[k]} 0 R`;
  const res = `<< /Font << /F1 ${ref("font")} /F2 ${ref("fontB")} >> /XObject << /Im1 ${ref("img")} >> /Properties << /OC1 ${ref("ocg")} >> >>`;
  const page0 = [
    "BT /F2 20 Tf 72 720 Td (Quarterly Report) Tj ET",
    "BT /F1 12 Tf 72 690 Td (The first body paragraph mentions alpha and beta.) Tj ET",
    "BT /F1 12 Tf 72 660 Td (A second paragraph closes the introduction.) Tj ET",
    "q 80 0 0 40 72 560 cm /Im1 Do Q",
    "/OC /OC1 BDC BT /F1 10 Tf 72 520 Td (Layered note text) Tj ET EMC",
    "BT /F1 10 Tf 72 100 Td (Visit example) Tj ET",
  ].join("\n");
  const page1 = [
    "BT /F1 14 Tf 72 720 Td (Second page heading text) Tj ET",
    "BT /F1 12 Tf 72 690 Td (alpha appears here and alpha again.) Tj ET",
  ].join("\n");
  const page2 = "BT /F1 12 Tf 72 700 Td (Rotated page paragraph.) Tj ET";
  const img = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0, 0, 255, 255, 255, 0, 255, 128, 128, 128, 0, 0, 0]);
  const objs = [];
  objs[N.catalog - 1] =
    `<< /Type /Catalog /Pages ${ref("pages")} /Outlines ${ref("outlines")} /AcroForm ${ref("acro")} /OCProperties << /OCGs [${ref("ocg")}] /D << /Order [${ref("ocg")}] /ON [${ref("ocg")}] >> >> >>`;
  objs[N.pages - 1] = `<< /Type /Pages /Count 3 /Kids [${ref("p0")} ${ref("p1")} ${ref("p2")}] >>`;
  objs[N.p0 - 1] =
    `<< /Type /Page /Parent ${ref("pages")} /MediaBox [0 0 612 792] /Resources ${res} /Contents ${ref("c0")} /Annots [${ref("linkUri")} ${ref("linkGo")} ${ref("note")} ${ref("popup")} ${ref("fName")} ${ref("fAgree")} ${ref("wRed")} ${ref("wBlue")} ${ref("fCountry")}] >>`;
  objs[N.p1 - 1] = `<< /Type /Page /Parent ${ref("pages")} /MediaBox [0 0 612 792] /Resources ${res} /Contents ${ref("c1")} >>`;
  objs[N.p2 - 1] = `<< /Type /Page /Parent ${ref("pages")} /MediaBox [0 0 612 792] /Rotate 90 /Resources ${res} /Contents ${ref("c2")} >>`;
  objs[N.font - 1] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[N.fontB - 1] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  objs[N.c0 - 1] = stream("<< >>", page0);
  objs[N.c1 - 1] = stream("<< >>", page1);
  objs[N.c2 - 1] = stream("<< >>", page2);
  objs[N.img - 1] = stream("<< /Type /XObject /Subtype /Image /Width 4 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 >>", img);
  objs[N.linkUri - 1] = `<< /Type /Annot /Subtype /Link /Rect [72 95 160 112] /Border [0 0 0] /A << /S /URI /URI (https://example.com/) >> >>`;
  objs[N.linkGo - 1] = `<< /Type /Annot /Subtype /Link /Rect [72 715 300 740] /Border [0 0 0] /Dest [${ref("p1")} /Fit] >>`;
  objs[N.note - 1] = `<< /Type /Annot /Subtype /Text /Rect [500 700 520 720] /Contents (Check the numbers) /T (Reviewer) /NM (note-1) /C [1 1 0] /Popup ${ref("popup")} >>`;
  objs[N.popup - 1] = `<< /Type /Annot /Subtype /Popup /Rect [520 600 700 720] /Parent ${ref("note")} >>`;
  objs[N.acro - 1] = `<< /Fields [${ref("fName")} ${ref("fAgree")} ${ref("fColor")} ${ref("fCountry")}] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv ${ref("font")} >> >> >>`;
  objs[N.fName - 1] = `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Ada) /DA (/Helv 12 Tf 0 g) /Rect [300 400 500 420] /F 4 /P ${ref("p0")} >>`;
  objs[N.fAgree - 1] = `<< /Type /Annot /Subtype /Widget /FT /Btn /T (agree) /V /Off /AS /Off /Rect [300 370 315 385] /F 4 /P ${ref("p0")} /AP << /N << /Yes ${ref("apOn")} /Off ${ref("apOff")} >> >> >>`;
  objs[N.fColor - 1] = `<< /FT /Btn /Ff 49152 /T (color) /V /red /Kids [${ref("wRed")} ${ref("wBlue")}] >>`;
  objs[N.wRed - 1] = `<< /Type /Annot /Subtype /Widget /Parent ${ref("fColor")} /Rect [300 340 315 355] /AS /red /F 4 /P ${ref("p0")} /AP << /N << /red ${ref("apRed")} /Off ${ref("apOffR")} >> >> >>`;
  objs[N.wBlue - 1] = `<< /Type /Annot /Subtype /Widget /Parent ${ref("fColor")} /Rect [330 340 345 355] /AS /Off /F 4 /P ${ref("p0")} /AP << /N << /blue ${ref("apBlue")} /Off ${ref("apOffR")} >> >> >>`;
  objs[N.fCountry - 1] = `<< /Type /Annot /Subtype /Widget /FT /Ch /Ff 131072 /T (country) /V (fr) /Opt [[(fr) (France)] [(de) (Germany)] [(jp) (Japan)]] /DA (/Helv 10 Tf 0 g) /Rect [300 300 450 318] /F 4 /P ${ref("p0")} >>`;
  objs[N.outlines - 1] = `<< /Type /Outlines /First ${ref("o1")} /Last ${ref("o2")} /Count 2 >>`;
  objs[N.o1 - 1] = `<< /Title (Introduction) /Parent ${ref("outlines")} /Next ${ref("o2")} /Dest [${ref("p0")} /XYZ 0 792 0] >>`;
  objs[N.o2 - 1] = `<< /Title (Details) /Parent ${ref("outlines")} /Prev ${ref("o1")} /Dest [${ref("p1")} /XYZ 0 792 0] >>`;
  objs[N.ocg - 1] = "<< /Type /OCG /Name (Notes) >>";
  objs[N.info - 1] = "<< /Title (Rich fixture) /Author (Wrivy tests) /Producer (hand-written) /CreationDate (D:20240102030405Z) >>";
  const box = "/Type /XObject /Subtype /Form /BBox [0 0 15 15]";
  objs[N.apOn - 1] = stream(`<< ${box} >>`, "0 g 2 2 11 11 re f");
  objs[N.apOff - 1] = stream(`<< ${box} >>`, "0 G 0.5 0.5 14 14 re S");
  objs[N.apRed - 1] = stream(`<< ${box} >>`, "1 0 0 rg 3 3 9 9 re f");
  objs[N.apBlue - 1] = stream(`<< ${box} >>`, "0 0 1 rg 3 3 9 9 re f");
  objs[N.apOffR - 1] = stream(`<< ${box} >>`, "0 G 0.5 0.5 14 14 re S");
  return writePdf(objs, { info: N.info });
}

/**
 * A one-page PDF with a signed signature field. `sign(bytesToSign)` returns
 * the DER CMS (or null for a structurally signed file whose value does not
 * verify).
 */
export function signedPdf(sign = () => null, subFilter = "adbe.pkcs7.detached") {
  const SIG_HEX = 8192 * 2;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /SigFlags 3 >> >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R /Annots [5 0 R] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /V 6 0 R /Rect [0 0 0 0] /F 132 /P 3 0 R >>",
    `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${subFilter} /ByteRange [0000000000 0000000000 0000000000 0000000000] /Contents <${"0".repeat(SIG_HEX)}> /M (D:20240102030405Z) /Name (Test Signer) >>`,
    stream("<< >>", "BT /F1 12 Tf 72 700 Td (This document is signed.) Tj ET"),
  ];
  const pdf = writePdf(objs);
  const text = new TextDecoder("latin1").decode(pdf);
  const c = text.indexOf("/Contents <") + "/Contents ".length;
  const gapStart = c,
    gapEnd = c + SIG_HEX + 2;
  const br = [0, gapStart, gapEnd, pdf.length - gapEnd];
  const brText = `[${br.map((n) => String(n).padStart(10, "0")).join(" ")}]`;
  const at = text.indexOf("/ByteRange [");
  const out = pdf.slice();
  out.set(latin1(brText), at + "/ByteRange ".length);
  const signed = new Uint8Array(br[1] + br[3]);
  signed.set(out.subarray(0, br[1]));
  signed.set(out.subarray(br[2]), br[1]);
  const der = sign(signed);
  if (der) {
    const hex = [...der].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex.length > SIG_HEX) throw new Error("signature too large");
    out.set(latin1(hex), gapStart + 1);
  }
  return out;
}

/** A small PNG (red/blue checker) made without any image library. */
export function tinyPng(width = 8, height = 8) {
  const raw = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * (width * 3 + 1) + 1 + x * 3;
      const red = (x + y) % 2 === 0;
      raw[o] = red ? 220 : 20;
      raw[o + 1] = 30;
      raw[o + 2] = red ? 30 : 220;
    }
  }
  // stored (uncompressed) deflate blocks inside a zlib stream
  const blocks = [];
  for (let i = 0; i < raw.length; i += 65535) {
    const part = raw.subarray(i, i + 65535);
    const last = i + 65535 >= raw.length ? 1 : 0;
    blocks.push(new Uint8Array([last, part.length & 255, part.length >> 8, ~part.length & 255, (~part.length >> 8) & 255]), part);
  }
  let a = 1,
    b = 0;
  for (const v of raw) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  const adler = new Uint8Array([(b >> 8) & 255, b & 255, (a >> 8) & 255, a & 255]);
  const zlib = concat([new Uint8Array([0x78, 0x01]), ...blocks, adler]);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return concat([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib), chunk("IEND", new Uint8Array())]);
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(latin1(type), 4);
  out.set(data, 8);
  let c = -1;
  for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]) & 255] ^ (c >>> 8);
  dv.setUint32(8 + data.length, ~c >>> 0);
  return out;
}
