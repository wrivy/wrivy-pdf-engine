// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Export to PDF/A-2b (ISO 19005-2, level B = visual fidelity). Fixes a copy of the document in place, then rewrites it whole:
// - no encryption; removes JavaScript, forbidden actions, additional actions (AA), embedded files and XFA;
// - every font embedded: unembedded standard 14 fonts (and aliases such as Arial, Times New Roman, Courier New) get
//   metric-compatible Liberation (OFL) or Foxit Symbol / Dingbats (BSD) embedded, with Widths rewritten from the glyph
//   programs; other unembedded fonts (for example an unembedded CJK font) cannot be replaced faithfully and are reported as errors;
// - OutputIntent = sRGB (the CC0 sRGB-v2-micro.icc); where DeviceCMYK is used, DefaultCMYK (the CC0 CGATS001 CMYK profile) covers it;
// - XMP metadata (pdfaid:part=2, conformance=B, consistent with the document information dictionary) and the file ID;
// - annotations: Print flag set, Hidden / NoView and the like removed, appearances reduced to /N, form fields without an
//   appearance drawn first;
// - removes TR / HTP from ExtGState and image Interpolate, adds Name to optional content configurations, converts LZW
//   streams to Flate, CIDSet / CharSet.
// Built from the clauses of ISO 19005-2 and checked with the external veraPDF validator.
import { resolvePdfFont, clearPdfFontCache } from "./pdf/font/pdffont.mjs";
import { base14Name, loadBase14 } from "./pdf/font/font.mjs";
import { StandardEncoding, WinAnsiEncoding, SymbolEncoding, ZapfDingbatsEncoding } from "./pdf/font/encodings.mjs";
import { filterList, decodeStream } from "./pdf/filters.mjs";
import { loadResource } from "./pdf/resources.mjs";
import { md5 } from "./pdf/crypt.mjs";

const FORBIDDEN_ACTIONS = new Set(["Launch", "Sound", "Movie", "ResetForm", "ImportData", "JavaScript", "Hide", "SetOCGState", "Rendition", "Trans", "GoTo3DView"]);
const ALLOWED_NAMED = new Set(["NextPage", "PrevPage", "FirstPage", "LastPage"]);
const FORBIDDEN_ANNOTS = new Set(["FileAttachment", "Sound", "Movie", "Screen", "3D", "RichMedia"]);
const BLEND = new Set(["Normal", "Compatible", "Multiply", "Screen", "Overlay", "Darken", "Lighten", "ColorDodge", "ColorBurn", "HardLight", "SoftLight", "Difference", "Exclusion", "Hue", "Saturation", "Color", "Luminosity"]);

const FILTER_ABBR = { AHx: "ASCIIHexDecode", A85: "ASCII85Decode", LZW: "LZWDecode", Fl: "FlateDecode", RL: "RunLengthDecode", CCF: "CCITTFaxDecode", DCT: "DCTDecode" };
const IMAGE_CODECS = new Set(["DCTDecode", "JPXDecode", "JBIG2Decode", "CCITTFaxDecode"]);

/** Changes /I true (/Interpolate true) in inline image dictionaries of a content stream to false; returns null when nothing changed */
function fixInlineInterpolate(bytes) {
  const isWs = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
  const isDelim = (c) => isWs(c) || c === 0x2f || c === 0x5b || c === 0x5d || c === 0x3c || c === 0x3e || c === 0x28 || c === 0x29;
  let out = null,
    last = 0;
  const parts = [];
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] !== 0x42 || bytes[i + 1] !== 0x49 || (i > 0 && !isDelim(bytes[i - 1])) || (i + 2 < bytes.length && !isDelim(bytes[i + 2]))) continue;
    // Find ID
    let j = i + 2;
    while (j + 1 < bytes.length && !(bytes[j] === 0x49 && bytes[j + 1] === 0x44 && isDelim(bytes[j - 1]) && (j + 2 >= bytes.length || isWs(bytes[j + 2])))) j++;
    if (j + 1 >= bytes.length) break;
    let dict = "";
    for (let k = i + 2; k < j; k++) dict += String.fromCharCode(bytes[k]);
    const nd = dict.replace(/\/(I|Interpolate)(\s*)true\b/g, "/$1$2false");
    if (nd !== dict) {
      parts.push(bytes.subarray(last, i + 2), new TextEncoder().encode(nd));
      last = j;
      out = true;
    }
    // Skip the image data up to EI
    let k = j + 3;
    while (k + 2 < bytes.length && !(isWs(bytes[k - 1]) && bytes[k] === 0x45 && bytes[k + 1] === 0x49 && (k + 2 >= bytes.length || isDelim(bytes[k + 2])))) k++;
    i = k + 1;
  }
  if (!out) return null;
  parts.push(bytes.subarray(last));
  const res = new Uint8Array(parts.reduce((s2, p2) => s2 + p2.length, 0));
  let o = 0;
  for (const p2 of parts) res.set(p2, o), (o += p2.length);
  return res;
}

const keyOf = (o) => (o.isReference() ? "r" + o.objectNumber() : "p" + o.dereference().identityKey);

/** Every resource dictionary (pages, form XObjects, patterns, Type3 fonts, annotation appearances); calls fn(res) once for each */
function forEachResources(d, fn) {
  const seenRes = new Set(),
    seenObj = new Set();
  const visitRes = (res, depth) => {
    if (!res || !res.holdsDictionary() || depth > 40) return;
    const k = keyOf(res);
    if (seenRes.has(k)) return;
    seenRes.add(k);
    fn(res);
    const xo = res.lookup("XObject");
    if (xo.holdsDictionary()) xo.eachEntry((x) => x.hasStream() && x.lookup("Subtype").nameValue() === "Form" && visitStream(x, depth + 1));
    const pat = res.lookup("Pattern");
    if (pat.holdsDictionary()) pat.eachEntry((p) => p.holdsDictionary() && visitStream(p, depth + 1));
    const fonts = res.lookup("Font");
    if (fonts.holdsDictionary()) fonts.eachEntry((f) => f.lookup("Subtype").nameValue() === "Type3" && visitRes(f.lookup("Resources"), depth + 1));
  };
  const visitStream = (s, depth) => {
    const k = keyOf(s);
    if (seenObj.has(k)) return;
    seenObj.add(k);
    visitRes(s.lookup("Resources"), depth);
  };
  const n = d.pageCount();
  for (let i = 0; i < n; i++) {
    const page = d.pageRef(i);
    let res = page.inherited("Resources");
    if (!res.holdsDictionary()) {
      res = d.newDictionary();
      page.assign("Resources", res);
    }
    visitRes(res, 0);
    const annots = page.lookup("Annots");
    if (annots.holdsList())
      for (let a = 0; a < annots.length; a++) {
        const ap = annots.lookup(a).lookup("AP");
        if (!ap.holdsDictionary()) continue;
        ap.eachEntry((v) => {
          if (v.hasStream()) visitStream(v, 1);
          else if (v.holdsDictionary()) v.eachEntry((s) => s.hasStream() && visitStream(s, 1));
        });
      }
  }
  return seenRes.size;
}

/** Every font dictionary (found through resource dictionaries) */
function allFonts(d) {
  const fonts = new Map();
  forEachResources(d, (res) => {
    const f = res.lookup("Font");
    if (f.holdsDictionary()) f.eachEntry((x) => fonts.set(keyOf(x), x));
  });
  return [...fonts.values()];
}

function pfbSegments(bytes) {
  if (bytes[0] !== 0x80) return null;
  const parts = [];
  let p = 0;
  while (p + 6 <= bytes.length && bytes[p] === 0x80 && bytes[p + 1] !== 3) {
    const len = bytes[p + 2] | (bytes[p + 3] << 8) | (bytes[p + 4] << 16) | (bytes[p + 5] << 24);
    parts.push({ type: bytes[p + 1], data: bytes.subarray(p + 6, p + 6 + len) });
    p += 6 + len;
  }
  const a = parts.filter((x) => x.type === 1),
    b = parts.filter((x) => x.type === 2);
  const join = (arr) => {
    const out = new Uint8Array(arr.reduce((s, x) => s + x.data.length, 0));
    let o = 0;
    for (const x of arr) out.set(x.data, o), (o += x.data.length);
    return out;
  };
  const l1 = a[0] ? a[0].data : new Uint8Array();
  const l2 = join(b);
  const l3 = join(a.slice(1));
  const all = new Uint8Array(l1.length + l2.length + l3.length);
  all.set(l1);
  all.set(l2, l1.length);
  all.set(l3, l1.length + l2.length);
  return { all, l1: l1.length, l2: l2.length, l3: l3.length };
}

/** Unembedded standard 14 fonts -> embedded substitutes (metric-compatible), Widths rewritten from the program. Returns true or an error text */
function embedBase14(d, fontRef) {
  const dict = fontRef.dereference();
  const base = dict.lookup("BaseFont").nameValue();
  const key = base14Name(base) || base14Name(base.replace(/\s+/g, ""));
  if (!key) return `font "${base}" is not embedded and has no metric-compatible substitute`;
  const entry = loadBase14(key);
  const font = resolvePdfFont(d, fontRef);
  if (!entry || !font?.pdf?.codeToGid) return `font "${base}" substitute could not be loaded`;
  const program = entry.program;
  const { codeToGid } = font.pdf;
  let first = 255,
    last = 0;
  const names = new Array(256).fill("");
  const enc = dict.lookup("Encoding");
  // Symbol fonts (Symbol / ZapfDingbats) without an encoding use the font's built-in encoding (code 52 = a20 "✔", not "four" as in StandardEncoding)
  const builtin = /^ZapfDingbats/.test(key) ? ZapfDingbatsEncoding : /^Symbol/.test(key) ? SymbolEncoding : StandardEncoding;
  let baseEnc = builtin;
  let diffs = new Map();
  if (enc.holdsName()) baseEnc = enc.nameValue() === "WinAnsiEncoding" ? WinAnsiEncoding : enc.nameValue() === "StandardEncoding" ? StandardEncoding : null;
  if (enc.holdsDictionary()) {
    const b = enc.lookup("BaseEncoding").nameValue();
    baseEnc = b === "WinAnsiEncoding" ? WinAnsiEncoding : b === "MacRomanEncoding" ? null : b === "StandardEncoding" ? StandardEncoding : builtin;
    const df = enc.lookup("Differences");
    let code = 0;
    if (df.holdsList())
      for (let i = 0; i < df.length; i++) {
        const it = df.lookup(i);
        if (it.holdsNumber()) code = it.numberValue() | 0;
        else if (it.holdsName()) diffs.set(code++, it.nameValue());
      }
  }
  for (let c = 0; c < 256; c++) {
    names[c] = diffs.get(c) ?? (baseEnc ? baseEnc[c] : "") ?? "";
    if (codeToGid[c] > 0) {
      first = Math.min(first, c);
      last = Math.max(last, c);
    }
  }
  if (first > last) (first = 32), (last = 32);
  const widths = [];
  for (let c = first; c <= last; c++) widths.push(codeToGid[c] > 0 ? Math.round(program.advance(codeToGid[c]) * 1000) : Math.round((program.notdefAdvance ?? 0) * 1000));
  const symbolic = entry.symbolic;
  const fd = d.newDictionary();
  fd.assign("Type", d.newName("FontDescriptor"));
  fd.assign("FontName", d.newName(key));
  const flags = (symbolic ? 4 : 32) | (entry.flags.mono ? 1 : 0) | (entry.flags.serif ? 2 : 0) | (entry.flags.italic ? 64 : 0);
  fd.assign("Flags", flags);
  const s = program.sfnt;
  const upem = program.upem || 1000;
  const sc = (v) => Math.round((v * 1000) / upem);
  const bbox = s ? s.bbox.map(sc) : [-200, -300, 1100, 1000];
  fd.assign("FontBBox", bbox);
  fd.assign("ItalicAngle", entry.flags.italic ? -12 : 0);
  fd.assign("Ascent", Math.round(entry.metrics.ascender * 1000));
  fd.assign("Descent", Math.round(entry.metrics.descender * 1000));
  fd.assign("CapHeight", Math.round(entry.metrics.ascender * 700));
  fd.assign("StemV", entry.flags.bold ? 140 : 80);
  if (s) {
    const file = d.addStream(program.bytes, {});
    file.assign("Length1", program.bytes.length);
    fd.assign("FontFile2", file);
    dict.assign("Subtype", d.newName("TrueType"));
    // Non-symbolic TrueType: WinAnsi + Differences reproduce the original "code -> glyph name" mapping exactly (no encoding = StandardEncoding)
    const e2 = d.newDictionary();
    e2.assign("Type", d.newName("Encoding"));
    e2.assign("BaseEncoding", d.newName("WinAnsiEncoding"));
    const arr = [];
    let prev = -2;
    for (let c = first; c <= last; c++) {
      const want = names[c];
      if (!want || want === WinAnsiEncoding[c]) continue;
      if (c !== prev + 1) arr.push(c);
      arr.push(d.newName(want));
      prev = c;
    }
    if (arr.length) e2.assign("Differences", arr);
    dict.assign("Encoding", e2);
  } else if (program.kind === "CFF") {
    // Bare CFF (the Foxit fonts of pdf.js): FontFile3 /Type1C
    const file = d.addStream(program.bytes, {});
    file.assign("Subtype", d.newName("Type1C"));
    fd.assign("FontFile3", file);
    dict.assign("Subtype", d.newName("Type1"));
    const arr = [first];
    for (let c = first; c <= last; c++) arr.push(d.newName(names[c] || ".notdef"));
    const e2 = d.newDictionary();
    e2.assign("Type", d.newName("Encoding"));
    e2.assign("Differences", arr);
    dict.assign("Encoding", e2);
  } else {
    const seg = pfbSegments(program.bytes);
    if (!seg) return `font "${base}" substitute is not a Type 1 program`;
    const file = d.addStream(seg.all, {});
    file.assign("Length1", seg.l1);
    file.assign("Length2", seg.l2);
    file.assign("Length3", seg.l3);
    fd.assign("FontFile", file);
    dict.assign("Subtype", d.newName("Type1"));
    // Symbol fonts: write the glyph names of the codes in use into Differences (not relying on the program's built-in encoding)
    const arr = [first];
    for (let c = first; c <= last; c++) arr.push(d.newName(names[c] || ".notdef"));
    const e2 = d.newDictionary();
    e2.assign("Type", d.newName("Encoding"));
    e2.assign("Differences", arr);
    dict.assign("Encoding", e2);
  }
  dict.assign("BaseFont", d.newName(key));
  dict.assign("FontDescriptor", fd);
  dict.assign("FirstChar", first);
  dict.assign("LastChar", last);
  dict.assign("Widths", widths);
  return true;
}

/** Form field attribute (inheritable: looked up through Parent) */
function fieldAttr(a, key) {
  let f = a;
  for (let i = 0; i < 32 && f.holdsDictionary(); i++) {
    const v = f.lookup(key);
    if (!v.isAbsent()) return v.holdsName() ? v.nameValue() : v.numberValue();
    f = f.lookup("Parent");
  }
  return null;
}

function isEmbedded(f) {
  const st = f.lookup("Subtype").nameValue();
  if (st === "Type3") return true;
  const desc = st === "Type0" ? f.lookup("DescendantFonts").lookup(0) : f;
  const fd = desc.lookup("FontDescriptor");
  if (!fd.holdsDictionary()) return false;
  return ["FontFile", "FontFile2", "FontFile3"].some((k) => fd.lookup(k).hasStream());
}

function cleanActions(d, holder, key, report, depth = 0) {
  const a = holder.lookup(key);
  if (!a.holdsDictionary() || depth > 20) return;
  const s = a.lookup("S").nameValue();
  if (FORBIDDEN_ACTIONS.has(s) || (s === "Named" && !ALLOWED_NAMED.has(a.lookup("N").nameValue()))) {
    holder.removeEntry(key);
    report.fixed.push(`removed ${s} action`);
    return;
  }
  const next = a.lookup("Next");
  if (next.holdsDictionary()) cleanActions(d, a, "Next", report, depth + 1);
  else if (next.holdsList()) {
    const arr = next.dereference();
    for (let i = arr.v.length - 1; i >= 0; i--) {
      const x = arr.v[i].dereference();
      const xs = x.lookup("S").nameValue();
      if (FORBIDDEN_ACTIONS.has(xs)) {
        arr.v.splice(i, 1);
        report.fixed.push(`removed ${xs} action`);
      }
    }
    arr._dirty?.();
  }
}

function xmlEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function pdfDateOf(dt) {
  const p = (n, l = 2) => String(n).padStart(l, "0");
  return `D:${dt.getUTCFullYear()}${p(dt.getUTCMonth() + 1)}${p(dt.getUTCDate())}${p(dt.getUTCHours())}${p(dt.getUTCMinutes())}${p(dt.getUTCSeconds())}+00'00'`;
}
function xmpDateOf(dt) {
  return dt.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}
function parsePdfDate(s) {
  const m = /D?:?(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?([Zz+\-])?(\d\d)?'?(\d\d)?/.exec(s || "");
  if (!m) return null;
  let t = Date.UTC(+m[1], +(m[2] || 1) - 1, +(m[3] || 1), +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  if (m[7] === "+" || m[7] === "-") t -= (m[7] === "+" ? 1 : -1) * ((+(m[8] || 0)) * 60 + +(m[9] || 0)) * 60000;
  const dt = new Date(t);
  return isNaN(dt) ? null : dt;
}

function buildXMP(info) {
  const li = (v) => `<rdf:li xml:lang="x-default">${xmlEsc(v)}</rdf:li>`;
  return `<?xpacket begin="\u{FEFF}" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
<pdfaid:part>2</pdfaid:part>
<pdfaid:conformance>B</pdfaid:conformance>
<dc:format>application/pdf</dc:format>
${info.Title ? `<dc:title><rdf:Alt>${li(info.Title)}</rdf:Alt></dc:title>` : ""}
${info.Author ? `<dc:creator><rdf:Seq><rdf:li>${xmlEsc(info.Author)}</rdf:li></rdf:Seq></dc:creator>` : ""}
${info.Subject ? `<dc:description><rdf:Alt>${li(info.Subject)}</rdf:Alt></dc:description>` : ""}
${info.Keywords ? `<pdf:Keywords>${xmlEsc(info.Keywords)}</pdf:Keywords>` : ""}
<pdf:Producer>${xmlEsc(info.Producer)}</pdf:Producer>
${info.Creator ? `<xmp:CreatorTool>${xmlEsc(info.Creator)}</xmp:CreatorTool>` : ""}
<xmp:CreateDate>${info.CreateDate}</xmp:CreateDate>
<xmp:ModifyDate>${info.ModifyDate}</xmp:ModifyDate>
<xmp:MetadataDate>${info.ModifyDate}</xmp:MetadataDate>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>
${" ".repeat(100)}
<?xpacket end="w"?>`.replace(/\n\n+/g, "\n");
}

/**
 * Converts the document in place to PDF/A-2b form (does not save). opts.now: time (ISO string, for determinism);
 * opts.formAppearances(d): draws missing form appearances.
 * Returns { fixed: [...], warnings: [...], errors: [...] }. Non-empty errors = conformance cannot be guaranteed.
 */
export function preparePdfA(d, opts = {}) {
  const report = { fixed: [], warnings: [], errors: [] };
  const root = d.trailer.lookup("Root");
  const now = opts.now ? new Date(opts.now) : new Date(0);
  // ---- Signatures
  // Existing signatures become invalid after a full rewrite: report it as it is (signature fields are kept)
  if (opts.signed) report.warnings.push("the document's digital signatures become invalid in the PDF/A copy (it is rewritten), so the signature values were removed (the signature fields and their appearance are kept)");
  // Usage rights signatures (UR3, Reader extensions) and DocMDP become invalid after a full rewrite; the DocMDP Reference
  // digest and the large integers in the UR3 dictionary both violate PDF/A
  if (!root.lookup("Perms").isAbsent()) {
    root.removeEntry("Perms");
    report.fixed.push("removed /Perms (usage rights / certification signatures are invalid after rewriting)");
  }
  // ---- Catalog level
  for (const k of ["AA", "NeedsRendering", "Requirements", "Collection", "Threads", "SpiderInfo"]) {
    if (!root.lookup(k).isAbsent()) {
      root.removeEntry(k);
      report.fixed.push(`removed catalog /${k}`);
    }
  }
  cleanActions(d, root, "OpenAction", report);
  const names = root.lookup("Names");
  if (names.holdsDictionary())
    for (const k of ["JavaScript", "EmbeddedFiles", "AlternatePresentations", "Renditions"]) {
      if (!names.lookup(k).isAbsent()) {
        names.removeEntry(k);
        report.fixed.push(`removed /Names /${k}`);
      }
    }
  if (!root.lookup("AF").isAbsent()) root.removeEntry("AF");
  // ---- Forms
  const acro = root.lookup("AcroForm");
  if (acro.holdsDictionary()) {
    if (!acro.lookup("XFA").isAbsent()) {
      acro.removeEntry("XFA");
      report.fixed.push("removed XFA");
    }
    if (opts.formAppearances) {
      try {
        opts.formAppearances(d);
      } catch (e) {
        report.warnings.push(`form appearances: ${e?.message || e}`);
      }
    }
    if (opts.signed) {
      let removed = 0;
      const walkSig = (f, depth, ft) => {
        if (depth > 32 || !f.holdsDictionary()) return;
        const myFt = f.lookup("FT").holdsName() ? f.lookup("FT").nameValue() : ft;
        if (myFt === "Sig" && !f.lookup("V").isAbsent()) {
          f.removeEntry("V");
          removed++;
        }
        const kids = f.lookup("Kids");
        if (kids.holdsList()) for (let i = 0; i < kids.length; i++) walkSig(kids.lookup(i), depth + 1, myFt);
      };
      const fl = acro.lookup("Fields");
      if (fl.holdsList()) for (let i = 0; i < fl.length; i++) walkSig(fl.lookup(i), 0, "");
      if (removed) {
        if (!acro.lookup("SigFlags").isAbsent()) acro.removeEntry("SigFlags");
        report.fixed.push(`removed ${removed} digital signature value(s) that the rewrite would invalidate`);
      }
    }
    if (!acro.lookup("NeedAppearances").isAbsent()) {
      acro.removeEntry("NeedAppearances");
      report.fixed.push("removed NeedAppearances");
    }
  }
  // ---- Optional content configurations need a Name and must not have AS
  const ocp = root.lookup("OCProperties");
  if (ocp.holdsDictionary()) {
    const fixCfg = (c, name) => {
      if (!c.holdsDictionary()) return;
      if (!c.lookup("Name").holdsString()) c.assign("Name", d.newString(name));
      if (!c.lookup("AS").isAbsent()) c.removeEntry("AS");
    };
    fixCfg(ocp.lookup("D"), "Default");
    const cfgs = ocp.lookup("Configs");
    if (cfgs.holdsList()) for (let i = 0; i < cfgs.length; i++) fixCfg(cfgs.lookup(i), `Config ${i + 1}`);
  }
  // ---- Pages and annotations
  const n = d.pageCount();
  if (n === 0) report.errors.push("the document has no readable pages (damaged page tree), so the copy cannot be a valid PDF/A file");
  for (let i = 0; i < n; i++) {
    const page = d.pageRef(i);
    if (!page.lookup("AA").isAbsent()) {
      page.removeEntry("AA");
      report.fixed.push("removed page /AA");
    }
    if (!page.lookup("PresSteps").isAbsent()) page.removeEntry("PresSteps");
    const annots = page.lookup("Annots");
    if (!annots.holdsList()) continue;
    const arr = annots.dereference();
    for (let k = arr.v.length - 1; k >= 0; k--) {
      const a = arr.v[k];
      if (!a.holdsDictionary()) continue;
      const st = a.lookup("Subtype").nameValue();
      if (FORBIDDEN_ANNOTS.has(st)) {
        arr.v.splice(k, 1);
        report.fixed.push(`removed ${st} annotation`);
        continue;
      }
      if (!a.lookup("AA").isAbsent()) a.removeEntry("AA");
      cleanActions(d, a, "A", report);
      if (st === "Popup") continue;
      // F: set Print, clear Hidden / Invisible / NoView / ToggleNoView
      const f0 = a.lookup("F").numberValue() | 0;
      const f1 = (f0 | 4) & ~(1 | 2 | 32 | 256);
      if (f1 !== f0 || a.lookup("F").isAbsent()) a.assign("F", f1);
      if (st === "Link") continue;
      let ap = a.lookup("AP");
      const isBtn = st === "Widget" && fieldAttr(a, "FT") === "Btn";
      if (!ap.holdsDictionary() || ap.lookup("N").isAbsent()) {
        const rect = a.lookup("Rect");
        const w = rect.holdsList() ? Math.abs(rect.lookup(2).numberValue() - rect.lookup(0).numberValue()) : 0;
        const h = rect.holdsList() ? Math.abs(rect.lookup(3).numberValue() - rect.lookup(1).numberValue()) : 0;
        if (w < 0.01 || h < 0.01) {
          // Zero-size annotations (invisible signature fields and the like): PDF/A allows them to have no appearance
          continue;
        }
        if (st !== "Widget") {
          // Annotations without an appearance (highlights and the like): readers draw them themselves, and an empty appearance would
          // make them disappear, so leave them and report it as it is
          report.warnings.push(`page ${i + 1}: ${st} annotation has no appearance stream`);
          continue;
        }
        // No appearance (empty form fields and the like, where drawing form appearances produced nothing): add an empty
        // appearance (PDF/A requires /AP /N on every annotation)
        const empty = d.addStream(new Uint8Array(0), {});
        empty.assign("Type", d.newName("XObject"));
        empty.assign("Subtype", d.newName("Form"));
        empty.assign("BBox", [0, 0, +w.toFixed(3), +h.toFixed(3)]);
        ap = d.newDictionary();
        if (isBtn) {
          const sub = d.newDictionary();
          sub.assign("Off", empty);
          ap.assign("N", sub);
          a.assign("AS", d.newName("Off"));
        } else ap.assign("N", empty);
        a.assign("AP", ap);
        report.warnings.push(`page ${i + 1}: ${st} annotation had no appearance; an empty one was added (viewers that drew their own will show nothing)`);
        continue;
      }
      for (const key of ["D", "R"]) if (!ap.lookup(key).isAbsent()) ap.removeEntry(key);
      // Button fields (check boxes, radio buttons, push buttons): /N must be a state subdictionary; a single appearance stream is
      // wrapped in the current state
      const nn = ap.lookup("N");
      if (isBtn && nn.hasStream()) {
        const as = a.lookup("AS");
        const state = as.holdsName() ? as.nameValue() : "Off";
        const sub = d.newDictionary();
        sub.assign(state, nn);
        ap.assign("N", sub);
        a.assign("AS", d.newName(state));
        report.fixed.push("wrapped a button appearance in a state dictionary");
      }
    }
    arr._dirty?.();
  }
  // AA on form fields
  if (acro.holdsDictionary()) {
    const fields = acro.lookup("Fields");
    const walk = (f, depth) => {
      if (depth > 32 || !f.holdsDictionary()) return;
      if (!f.lookup("AA").isAbsent()) f.removeEntry("AA");
      cleanActions(d, f, "A", report);
      const kids = f.lookup("Kids");
      if (kids.holdsList()) for (let i = 0; i < kids.length; i++) walk(kids.lookup(i), depth + 1);
    };
    if (fields.holdsList()) for (let i = 0; i < fields.length; i++) walk(fields.lookup(i), 0);
  }
  // Actions in the outline
  const outlines = root.lookup("Outlines");
  if (outlines.holdsDictionary()) {
    const walk = (it, depth) => {
      let guard = 0;
      while (it.holdsDictionary() && guard++ < 100000 && depth < 64) {
        cleanActions(d, it, "A", report);
        walk(it.lookup("First"), depth + 1);
        it = it.lookup("Next");
      }
    };
    walk(outlines.lookup("First"), 0);
  }
  // ---- Fonts
  for (const f of allFonts(d)) {
    if (f.lookup("Subtype").nameValue() === "Type0") {
      const desc = f.lookup("DescendantFonts").lookup(0);
      if (desc.holdsDictionary() && desc.lookup("Subtype").nameValue() === "CIDFontType2" && desc.lookup("CIDToGIDMap").isAbsent()) {
        // Identity is the default anyway; PDF/A requires it to be written out
        desc.assign("CIDToGIDMap", d.newName("Identity"));
        report.fixed.push("wrote CIDToGIDMap /Identity");
      }
    }
    if (isEmbedded(f)) continue;
    const st = f.lookup("Subtype").nameValue();
    const name = f.lookup("BaseFont").nameValue();
    if (st === "Type0") {
      report.errors.push(`font "${name}" (CID) is not embedded and cannot be substituted faithfully`);
      continue;
    }
    let r;
    try {
      r = embedBase14(d, f);
    } catch (e) {
      r = `font "${name}" could not be embedded: ${e?.message || e}`;
    }
    if (r === true) report.fixed.push(`embedded substitute for font ${name}`);
    else report.errors.push(r);
  }
  // The interpreter caches the old "not embedded" font per font object: clear it, so subsetting before the save sees the newly embedded program
  clearPdfFontCache(d);
  // ---- Colour: DefaultCMYK, ExtGState, images
  const cmykProfile = loadResource("icc/CGATS001Compat-v2-micro.icc");
  let cmykCS = null;
  if (cmykProfile) {
    const s = d.addStream(cmykProfile, {});
    s.assign("N", 4);
    cmykCS = [d.newName("ICCBased"), s];
  }
  const fixedGS = new Set();
  forEachResources(d, (res) => {
    if (cmykCS) {
      let cs = res.lookup("ColorSpace");
      if (!cs.holdsDictionary()) {
        cs = d.newDictionary();
        res.assign("ColorSpace", cs);
      }
      if (cs.lookup("DefaultCMYK").isAbsent()) cs.assign("DefaultCMYK", cmykCS);
    }
    const gs = res.lookup("ExtGState");
    if (gs.holdsDictionary())
      gs.eachEntry((g) => {
        if (!g.holdsDictionary()) return;
        const k = keyOf(g);
        if (fixedGS.has(k)) return;
        fixedGS.add(k);
        for (const key of ["TR", "HTP", "HTO"]) if (!g.lookup(key).isAbsent()) g.removeEntry(key);
        const tr2 = g.lookup("TR2");
        if (!tr2.isAbsent() && tr2.nameValue() !== "Default") g.assign("TR2", d.newName("Default"));
        const bm = g.lookup("BM");
        if (bm.holdsName() && !BLEND.has(bm.nameValue())) g.assign("BM", d.newName("Normal"));
        if (bm.holdsList()) g.assign("BM", d.newName("Normal"));
        // Overprint mode 1 with ICC CMYK (DefaultCMYK) is not allowed: change it to 0
        if (g.lookup("OPM").numberValue() === 1 && (g.lookup("OP").boolValue() || g.lookup("op").boolValue())) g.assign("OPM", 0);
      });
    const xo = res.lookup("XObject");
    if (xo.holdsDictionary())
      xo.eachEntry((x, name) => {
        if (!x.holdsDictionary()) return;
        const st = x.lookup("Subtype").nameValue();
        if (st === "PS") {
          xo.removeEntry(name);
          report.fixed.push("removed PostScript XObject");
          return;
        }
        for (const key of ["OPI", "Alternates", "Ref", "PS"]) if (!x.lookup(key).isAbsent()) x.removeEntry(key);
        if (st === "Image" && x.lookup("Interpolate").boolValue()) x.assign("Interpolate", false);
      });
  });
  // ---- Streams: LZW -> Flate; external stream keys
  const rootNum = d.trailer.lookup("Root").isReference() ? d.trailer.lookup("Root").objectNumber() : -1;
  for (let num = 1; num < d.xref.length; num++) {
    const e = d.xref[num];
    if (!e || e.type === "f") continue;
    let obj;
    try {
      obj = d._entryObject(num);
    } catch {
      continue;
    }
    if (!obj || obj.t !== "dict") continue;
    if (!d._isStream(num)) {
      if (obj.v.has("Metadata") && num !== rootNum) obj.v.delete("Metadata");
      continue;
    }
    for (const key of ["F", "FFilter", "FDecodeParms"]) if (obj.v.has(key)) obj.v.delete(key);
    if (obj.v.get("Interpolate")?.v === true) obj.v.delete("Interpolate");
    const fobj = obj.v.get("Filter");
    const rawNames = fobj?.t === "name" ? [fobj.v] : fobj?.t === "array" ? fobj.v.map((x) => (x?.t === "name" ? x.v : "")) : [];
    const names2 = filterList(obj).names;
    const odd = rawNames.some((x) => x === "LZWDecode" || x === "Crypt" || FILTER_ABBR[x]);
    if (odd) {
      if (!names2.some((x) => IMAGE_CODECS.has(x))) {
        // Decode completely and write back as Flate (LZW is not allowed; abbreviated names and the Crypt filter are not allowed either)
        try {
          const raw = d._encodedStream(num).bytes;
          const decoded = decodeStream(raw, obj);
          d._writeStream(num, decoded, false);
          report.fixed.push(rawNames.includes("LZWDecode") || rawNames.includes("LZW") ? "re-encoded LZW stream" : "rewrote a stream with a non-standard filter name");
        } catch {
          report.errors.push("a stream with a filter PDF/A does not allow could not be re-encoded");
        }
      } else if (fobj.t === "name") obj.v.set("Filter", d.newName(FILTER_ABBR[fobj.v] || fobj.v));
      else fobj.v = fobj.v.map((x) => (x?.t === "name" && FILTER_ABBR[x.v] ? d.newName(FILTER_ABBR[x.v]) : x));
    } else if (!obj.v.has("Type") && !obj.v.has("Length1") && !obj.v.has("N") && (!obj.v.has("Subtype") || obj.v.get("Subtype")?.v === "Form") && !names2.some((x) => IMAGE_CODECS.has(x))) {
      // Inline images in content streams (BI ... ID): /I true -> false
      try {
        const raw = d._encodedStream(num).bytes;
        const decoded = decodeStream(raw, obj);
        const fixed = fixInlineInterpolate(decoded);
        if (fixed) {
          d._writeStream(num, fixed, false);
          report.fixed.push("turned off Interpolate on inline images");
        }
      } catch {
        /* Streams that cannot be decoded are kept as they are */
      }
    }
    // Only the catalog may carry XMP; object-level metadata (Photoshop, xmpMM and similar properties on images or pages) is removed
    if (obj.v.has("Metadata") && num !== rootNum) obj.v.delete("Metadata");
    const t = obj.v.get("Type");
    if (t?.t === "name" && t.v === "FontDescriptor") {
      /* not a stream */
    }
  }
  // Names must be valid UTF-8 (6.1.8): font names in legacy encodings such as GBK are converted to UTF-8 (only values change,
  // not dictionary keys, so resource names in content streams are not affected)
  let renamed = 0;
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let gbk = null;
  try {
    gbk = new TextDecoder("gbk", { fatal: true });
  } catch {
    gbk = null;
  }
  // Names of unembedded fonts are not changed: the rendering substitute is chosen by this name (for example "FangSong");
  // such fonts do not conform anyway
  const keepNames = new Set();
  for (const f of allFonts(d)) {
    if (isEmbedded(f)) continue;
    const keep = (x) => {
      if (!x.holdsDictionary()) return;
      keepNames.add(x.lookup("BaseFont").v); // Internal Latin-1 byte string (nameValue() decodes it)
      const fd = x.lookup("FontDescriptor");
      if (fd.holdsDictionary()) keepNames.add(fd.lookup("FontName").v);
    };
    keep(f);
    if (f.lookup("Subtype").nameValue() === "Type0") keep(f.lookup("DescendantFonts").lookup(0));
  }
  const fixName = (o) => {
    const v = o.v;
    if (!/[\x80-\xff]/.test(v) || keepNames.has(v)) return;
    const b = Uint8Array.from(v, (ch) => ch.charCodeAt(0) & 255);
    try {
      utf8.decode(b);
      return;
    } catch {
      /* Not UTF-8 */
    }
    let text = null;
    if (gbk)
      try {
        text = gbk.decode(b);
      } catch {
        text = null;
      }
    if (text == null) text = v.replace(/[\x80-\xff]/g, (ch) => "_" + ch.charCodeAt(0).toString(16).toUpperCase());
    const u = new TextEncoder().encode(text);
    let out = "";
    for (const x of u) out += String.fromCharCode(x);
    o.v = out;
    renamed++;
  };
  const walkNames = (o, depth) => {
    if (!o || depth > 64) return;
    if (o.t === "name") fixName(o);
    else if (o.t === "array") for (const x of o.v) walkNames(x, depth + 1);
    else if (o.t === "dict") for (const x of o.v.values()) walkNames(x, depth + 1);
  };
  for (let num = 1; num < d.xref.length; num++) {
    const e = d.xref[num];
    if (!e || e.type === "f") continue;
    try {
      walkNames(d._entryObject(num), 0);
    } catch {
      /* Skip objects that cannot be read */
    }
  }
  if (renamed) report.fixed.push(`re-encoded ${renamed} non-UTF-8 name(s) (font names) as UTF-8`);
  // CIDSet / CharSet: may be inaccurate after subsetting, and can be omitted in PDF/A-2
  for (let num = 1; num < d.xref.length; num++) {
    const e = d.xref[num];
    if (!e || e.type === "f" || !e.loaded) continue;
    const obj = e.obj;
    if (obj?.t === "dict" && obj.v.get("Type")?.v === "FontDescriptor") {
      obj.v.delete("CIDSet");
      obj.v.delete("CharSet");
    }
  }
  // ---- OutputIntent sRGB
  const icc = loadResource("icc/sRGB-v2-micro.icc");
  if (!icc) report.errors.push("sRGB ICC profile missing");
  else {
    const prof = d.addStream(icc, {});
    prof.assign("N", 3);
    const oi = d.newDictionary();
    oi.assign("Type", d.newName("OutputIntent"));
    oi.assign("S", d.newName("GTS_PDFA1"));
    oi.assign("OutputConditionIdentifier", d.newString("sRGB IEC61966-2.1"));
    oi.assign("Info", d.newString("sRGB IEC61966-2.1"));
    oi.assign("DestOutputProfile", prof);
    root.assign("OutputIntents", [d.addObject(oi)]);
    report.fixed.push("added sRGB OutputIntent");
  }
  // ---- Document information + XMP
  let infoRef = d.trailer.lookup("Info");
  if (!infoRef.holdsDictionary()) {
    infoRef = d.addObject(d.newDictionary());
    d.trailer.assign("Info", infoRef);
  }
  const info = infoRef.dereference();
  const get = (k) => (info.lookup(k).holdsString() ? info.lookup(k).stringValue() : "");
  const created = parsePdfDate(get("CreationDate")) || now;
  const vals = {
    Title: get("Title"),
    Author: get("Author"),
    Subject: get("Subject"),
    Keywords: get("Keywords"),
    Creator: get("Creator"),
    Producer: opts.producer || "Wrivy PDF",
    CreateDate: xmpDateOf(created),
    ModifyDate: xmpDateOf(now),
  };
  info.assign("Producer", d.newString(vals.Producer));
  info.assign("CreationDate", d.newString(pdfDateOf(created)));
  info.assign("ModDate", d.newString(pdfDateOf(now)));
  for (const k of ["Trapped"]) if (!info.lookup(k).isAbsent()) info.removeEntry(k);
  // Non-standard keys are allowed in PDF/A-2; standard keys with empty strings are removed (they are not in XMP either)
  for (const k of ["Title", "Author", "Subject", "Keywords", "Creator"]) if (info.lookup(k).holdsString() && !get(k)) info.removeEntry(k);
  const xmp = new TextEncoder().encode(buildXMP(vals));
  const meta = d.addRawStream(xmp, {});
  meta.assign("Type", d.newName("Metadata"));
  meta.assign("Subtype", d.newName("XML"));
  root.assign("Metadata", meta);
  report.fixed.push("wrote XMP metadata (pdfaid part 2, conformance B)");
  // ---- File ID (deterministic: from the page count and time)
  const idOld = d.trailer.lookup("ID");
  if (!idOld.holdsList()) {
    const id = md5(new TextEncoder().encode(`wrivy-pdfa|${n}|${vals.ModifyDate}|${vals.Title}`));
    d.trailer.assign("ID", [d.newByteString(id), d.newByteString(id)]);
  }
  return report;
}
