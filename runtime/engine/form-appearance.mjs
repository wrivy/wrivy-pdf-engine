// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
/* Rebuilding the appearances (/AP) of AcroForm fields.
 *
 * When pdf.js saves a form it draws appearances with the field's DA font. Characters the DA font lacks (a CJK value with
 * Helvetica, an unembedded KozMin and so on) show up as boxes or blanks in other readers, and after flattening (which only
 * merges the existing /AP into the page content stream) they are lost for good. This module draws the appearances of text,
 * combo box and list box fields again from the field values, with glyphs from the bundled Noto Sans SC (Latin and CJK),
 * embedding only the glyphs in use (embedSubset), with ToUnicode (copyable and searchable). Check boxes and radio buttons
 * only get /AS aligned with /V (they already have appearances).
 *
 * No form JavaScript is run (calculate, format, validate): values are drawn and kept as they are, and /AA actions are left alone.
 *
 * Which fields are redrawn (mode):
 *   "wide"    : the value has characters above U+00FF (which the single-byte DA font cannot draw), or there is no
 *               appearance, or NeedAppearances is set;
 *   "missing" : only fields without an appearance, or NeedAppearances (used before flattening, so every field with a value can be drawn);
 *   "all"     : every text and choice field with a value is redrawn.
 */
import { subsetTrueType } from "./pdf/font/subset.mjs";

const FF_MULTILINE = 1 << 12,
  FF_COMB = 1 << 24;

const num = (o, d = 0) => (o && o.holdsNumber && o.holdsNumber() ? o.numberValue() : d);
const fmt = (v) => {
  if (!isFinite(v)) v = 0;
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};
const hex4 = (n) => n.toString(16).padStart(4, "0");

function colorOps(arr, stroke) {
  if (!arr || !arr.holdsList || !arr.holdsList() || !arr.length) return "";
  const c = [];
  for (let i = 0; i < arr.length; i++) c.push(num(arr.lookup(i)));
  const op = c.length === 1 ? "g" : c.length === 3 ? "rg" : c.length === 4 ? "k" : "";
  if (!op) return "";
  return `${c.map(fmt).join(" ")} ${stroke ? op.toUpperCase() : op}\n`;
}

/** DA: font size (0 = auto) and text colour */
function parseDA(da) {
  const out = { size: 0, color: "0 g" };
  if (!da) return out;
  const tf = /\/[^\s/]+\s+([-\d.]+)\s+Tf/.exec(da);
  if (tf) out.size = Math.max(0, parseFloat(tf[1]) || 0);
  if (!isFinite(out.size)) out.size = 0;
  const cols = [...da.matchAll(/((?:[-\d.]+\s+){1,4})(g|rg|k)\b/g)];
  if (cols.length) {
    const last = cols[cols.length - 1];
    const n = last[1].trim().split(/\s+/).length;
    if ((last[2] === "g" && n === 1) || (last[2] === "rg" && n === 3) || (last[2] === "k" && n === 4))
      out.color = `${last[1].trim()} ${last[2]}`;
  }
  return out;
}

function inherited(obj, key, doc) {
  let o = obj;
  for (let i = 0; i < 32 && o.holdsDictionary(); i++) {
    const v = o.lookup(key);
    if (!v.isAbsent()) return v;
    o = o.lookup("Parent");
  }
  if (key === "DA" || key === "Q") {
    const v = doc.getTrailer().lookup("Root", "AcroForm", key);
    if (!v.isAbsent()) return v;
  }
  return null;
}

/** Value (text or choice field): array of strings (several for a multi-select list box) */
function valuesOf(v) {
  if (!v || v.isAbsent()) return [];
  if (v.holdsString() || v.holdsName()) return [v.stringValue()];
  if (v.holdsList()) {
    const out = [];
    for (let i = 0; i < v.length; i++) {
      const x = v.lookup(i);
      if (x.holdsString() || x.holdsName()) out.push(x.stringValue());
    }
    return out;
  }
  if (v.hasStream && v.hasStream()) {
    try {
      return [new TextDecoder("utf-8").decode(v.decodedBytes().asUint8Array())];
    } catch {
      return [];
    }
  }
  return [];
}
/** Options: [{ e: export value, d: display text }] */
function optionsOf(opt) {
  const out = [];
  if (!opt || !opt.holdsList || !opt.holdsList()) return out;
  for (let i = 0; i < opt.length; i++) {
    const o = opt.lookup(i);
    if (o.holdsList()) out.push({ e: o.lookup(0).stringValue(), d: o.lookup(1).stringValue() });
    else {
      const s = o.holdsString() || o.holdsName() ? o.stringValue() : "";
      out.push({ e: s, d: s });
    }
  }
  return out;
}

class Shaper {
  constructor(font) {
    this.font = font;
    this.asc = font.ascender || 0.88;
    this.desc = font.descender || -0.12;
    if (this.desc > 0) this.desc = -this.desc;
  }
  glyphs(text) {
    const out = [];
    const used = (this.used ??= new Map());
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp < 0x20 && cp !== 9) continue;
      let gid = this.font.glyphForCodePoint(cp === 9 ? 32 : cp);
      if (!gid && cp === 0x3000) gid = this.font.glyphForCodePoint(32);
      if (gid && !used.has(gid)) used.set(gid, cp === 9 ? " " : ch);
      out.push({ ch, gid, adv: gid ? this.font.glyphAdvance(gid) : 0.5 });
    }
    return out;
  }
  width(text) {
    let w = 0;
    for (const g of this.glyphs(text)) w += g.adv;
    return w;
  }
  hex(text) {
    return this.glyphs(text)
      .map((g) => hex4(g.gid))
      .join("");
  }
}

/** Multi-line: split at \n, then wrap by width (CJK can break between any characters, Latin text by word) */
function wrap(sh, text, size, maxW) {
  const lines = [];
  for (const para of String(text).replace(/\r\n?/g, "\n").split("\n")) {
    if (!para) {
      lines.push("");
      continue;
    }
    const tokens = para.match(/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]|[^\s\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+|\s+/g) || [];
    let line = "";
    for (const t of tokens) {
      const next = line + t;
      if (line && sh.width(next) * size > maxW && !/^\s+$/.test(t)) {
        lines.push(line.replace(/\s+$/, ""));
        line = t.replace(/^\s+/, "");
        // A single word wider than the line: break it character by character
        while (line && sh.width(line) * size > maxW && [...line].length > 1) {
          let cut = "";
          for (const ch of line) {
            if (sh.width(cut + ch) * size > maxW && cut) break;
            cut += ch;
          }
          lines.push(cut);
          line = line.slice(cut.length);
        }
      } else line = next;
    }
    lines.push(line.replace(/\s+$/, ""));
  }
  return lines;
}

function widgetBox(a) {
  const r = a.lookup("Rect");
  const x0 = num(r.lookup(0)),
    y0 = num(r.lookup(1)),
    x1 = num(r.lookup(2)),
    y1 = num(r.lookup(3));
  const rot = ((num(a.lookup("MK", "R")) % 360) + 360) % 360;
  const w = Math.abs(x1 - x0),
    h = Math.abs(y1 - y0);
  return rot % 180 ? { w: h, h: w, rot, rw: w, rh: h } : { w, h, rot, rw: w, rh: h };
}
function rotMatrix(rot, rw, rh) {
  if (rot === 90) return [0, 1, -1, 0, rw, 0];
  if (rot === 180) return [-1, 0, 0, -1, rw, rh];
  if (rot === 270) return [0, -1, 1, 0, 0, rh];
  return null;
}

function frame(a, w, h) {
  let s = "";
  const bg = colorOps(a.lookup("MK", "BG"), false);
  if (bg) s += `${bg}0 0 ${fmt(w)} ${fmt(h)} re f\n`;
  const bcArr = a.lookup("MK", "BC");
  const bc = colorOps(bcArr, true);
  let bw = 0;
  const bs = a.lookup("BS", "W");
  if (bs.holdsNumber()) bw = bs.numberValue();
  else if (bc) bw = 1;
  if (bc && bw > 0) s += `${fmt(bw)} w\n${bc}${fmt(bw / 2)} ${fmt(bw / 2)} ${fmt(w - bw)} ${fmt(h - bw)} re S\n`;
  return { ops: s, bw };
}

/** Text or combo box: one or more lines of text */
function textContent(sh, a, flags, text, da, q, maxLen, w, h, bw) {
  const pad = Math.max(1, bw) + 1;
  const innerW = Math.max(1, w - 2 * pad),
    innerH = Math.max(1, h - 2 * pad);
  const multiline = !!(flags & FF_MULTILINE);
  const comb = !!(flags & FF_COMB) && maxLen > 0 && !multiline;
  let size = da.size;
  const lineGap = 1.15;
  let lines;
  if (multiline) {
    if (!size) {
      size = 12;
      for (; size > 4; size -= 0.5) {
        lines = wrap(sh, text, size, innerW);
        if (lines.length * size * lineGap <= innerH) break;
      }
    }
    lines = wrap(sh, text, size, innerW);
  } else {
    const one = String(text).replace(/[\r\n]+/g, " ");
    if (!size) {
      size = Math.max(4, Math.min(12, innerH / (sh.asc - sh.desc)));
      const tw = sh.width(one);
      if (!comb && tw > 0 && tw * size > innerW) size = Math.max(4, innerW / tw);
    }
    lines = [one];
  }
  let ops = `/Tx BMC\nq\n${fmt(pad - 1)} ${fmt(pad - 1)} ${fmt(w - 2 * pad + 2)} ${fmt(h - 2 * pad + 2)} re W n\nBT\n/FormFont ${fmt(size)} Tf\n${da.color}\n`;
  if (comb) {
    const cell = w / maxLen;
    const y = (h - (sh.asc - sh.desc) * size) / 2 - sh.desc * size;
    let i = 0;
    for (const g of sh.glyphs(lines[0])) {
      if (i >= maxLen) break;
      const x = cell * i + (cell - g.adv * size) / 2;
      ops += `1 0 0 1 ${fmt(x)} ${fmt(y)} Tm <${hex4(g.gid)}> Tj\n`;
      i++;
    }
  } else {
    const lh = size * lineGap;
    let y = multiline ? h - pad - sh.asc * size : (h - (sh.asc - sh.desc) * size) / 2 - sh.desc * size;
    for (const line of lines) {
      const lw = sh.width(line) * size;
      const x = q === 1 ? (w - lw) / 2 : q === 2 ? w - pad - lw : pad;
      if (line) ops += `1 0 0 1 ${fmt(x)} ${fmt(y)} Tm <${sh.hex(line)}> Tj\n`;
      y -= lh;
    }
  }
  return ops + "ET\nQ\nEMC\n";
}

/** List box: draws the options line by line from TI, with a background on selected lines (as pdf.js does) */
function listContent(sh, a, options, selected, da, w, h, bw) {
  const pad = Math.max(1, bw) + 1;
  const size = da.size || 12;
  const lh = size * 1.15;
  const ti = Math.max(0, num(a.lookup("TI")) | 0);
  let ops = `/Tx BMC\nq\n${fmt(pad - 1)} ${fmt(pad - 1)} ${fmt(w - 2 * pad + 2)} ${fmt(h - 2 * pad + 2)} re W n\n`;
  let y = h - pad;
  const sel = new Set(selected);
  const rows = [];
  for (let i = ti; i < options.length && y - lh > -lh; i++, y -= lh) rows.push({ o: options[i], top: y });
  for (const r of rows)
    if (sel.has(r.o.e) || sel.has(r.o.d)) ops += `0.600006 0.756866 0.854904 rg\n${fmt(pad)} ${fmt(r.top - lh)} ${fmt(w - 2 * pad)} ${fmt(lh)} re f\n`;
  ops += `BT\n/FormFont ${fmt(size)} Tf\n${da.color}\n`;
  for (const r of rows) {
    const base = r.top - lh + (lh - (sh.asc - sh.desc) * size) / 2 - sh.desc * size;
    ops += `1 0 0 1 ${fmt(pad + 1)} ${fmt(base)} Tm <${sh.hex(r.o.d)}> Tj\n`;
  }
  return ops + "ET\nQ\nEMC\n";
}

/** A Type0 font containing only the glyphs in use (CIDFontType2, CIDToGIDMap Identity: glyph ids stay the same and unused glyphs are emptied), with ToUnicode. */
function embedSubset(d, font, used) {
  const program = font.program;
  const gids = [0, ...[...used.keys()].sort((x, y) => x - y)];
  const file = subsetTrueType(program.bytes, gids, {});
  let tag = 0x811c9dc5;
  for (const g of gids) tag = Math.imul(tag ^ g, 16777619);
  let prefix = "";
  for (let i = 0; i < 6; i++) {
    prefix += String.fromCharCode(65 + ((tag >>> 0) % 26));
    tag = Math.imul(tag ^ (tag >>> 13), 0x5bd1e995);
  }
  const base = `${prefix}+NotoSansSC-Regular`;
  const w = [];
  for (const g of gids.slice(1)) w.push(g, [Math.round(font.glyphAdvance(g) * 1000)]);
  const asc = Math.round((font.ascender || 0.88) * 1000),
    desc = Math.round((font.descender || -0.12) * 1000);
  const fd = d.addObject({
    Type: "FontDescriptor",
    FontName: base,
    Flags: 4,
    FontBBox: [-1000, desc - 300, 3000, asc + 300],
    ItalicAngle: 0,
    Ascent: asc,
    Descent: desc < 0 ? desc : -desc,
    CapHeight: 733,
    StemV: 80,
    FontFile2: d.addRawStream(file, { Length1: file.length }),
  });
  const cid = d.addObject({
    Type: "Font",
    Subtype: "CIDFontType2",
    BaseFont: base,
    CIDSystemInfo: { Registry: "(Adobe)", Ordering: "(Identity)", Supplement: 0 },
    FontDescriptor: fd,
    CIDToGIDMap: "Identity",
    DW: 1000,
    W: w,
  });
  const h4 = (n) => n.toString(16).padStart(4, "0");
  let cmap =
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def /CMapType 2 def\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n";
  const entries = [...used];
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    cmap += `${chunk.length} beginbfchar\n`;
    for (const [g, ch] of chunk)
      cmap += `<${h4(g)}> <${[...ch].map((c) => { const cp = c.codePointAt(0); if (cp < 0x10000) return h4(cp); const v = cp - 0x10000; return h4(0xd800 + (v >> 10)) + h4(0xdc00 + (v & 0x3ff)); }).join("")}>\n`;
    cmap += "endbfchar\n";
  }
  cmap += "endcmap CMapName currentdict /CMap defineresource pop end end";
  return d.addObject({
    Type: "Font",
    Subtype: "Type0",
    BaseFont: base,
    Encoding: "Identity-H",
    DescendantFonts: [cid],
    ToUnicode: d.addStream(cmap, {}),
  });
}

/** The catalog has no /AcroForm but the pages have form Widgets (page extraction and imposition tools often drop the
 *  AcroForm): build an AcroForm from the page annotations (Fields = the top-level parent field of each Widget, without
 *  duplicates); otherwise other readers do not recognize these fields, and appearance redrawing and flattening do not see
 *  them. If there is no Widget with /FT, do nothing and return null. */
export function repairAcroForm(d) {
  const root = d.getTrailer().lookup("Root");
  const have = root.lookup("AcroForm");
  if (!have.isAbsent()) return have;
  const tops = [];
  const seen = new Set();
  const n = d.pageCount();
  for (let i = 0; i < n; i++) {
    const page = d.page(i);
    const annots = page.getObject().lookup("Annots");
    if (!annots.holdsList()) continue;
    for (let k = 0; k < annots.length; k++) {
      const a = annots.lookup(k);
      if (!a.holdsDictionary() || a.lookup("Subtype").nameValue() !== "Widget") continue;
      let top = a,
        hasFT = !a.lookup("FT").isAbsent();
      for (let depth = 0; depth < 32; depth++) {
        const p = top.lookup("Parent");
        if (!p.holdsDictionary()) break;
        top = p;
        if (!p.lookup("FT").isAbsent()) hasFT = true;
      }
      if (!hasFT || !top.isReference()) continue;
      const id = top.objectNumber();
      if (seen.has(id)) continue;
      seen.add(id);
      tops.push(top);
    }
  }
  if (!tops.length) return null;
  const fields = d.newArray();
  for (const t of tops) fields.appendItem(t);
  const af = d.newDictionary();
  af.assign("Fields", fields);
  af.assign("DA", d.newString("/Helv 0 Tf 0 g"));
  root.assign("AcroForm", d.addObject(af));
  d._version = (d._version || 0) + 1;
  return root.lookup("AcroForm");
}

/* Fonts named in DA (such as `/Helvetica 17 Tf` written by pdf-lib, or Acrobat's `/Helv 0 Tf`) must be in AcroForm /DR /Font,
 * or readers cannot find the font when they redraw appearances (pdf.js: `Font "Helvetica" is not available -- attempting to fallback`).
 * Missing ones get a Type1 font dictionary for the matching standard 14 font (not embedded; readers use their own
 * substitutes, and pdf.js uses the Foxit / Liberation substitutes in standard_fonts); unknown names are treated as Helvetica. */
const STD14_ALIAS = {
  Helv: "Helvetica", HeBo: "Helvetica-Bold", HeOb: "Helvetica-Oblique", HeBO: "Helvetica-BoldOblique",
  TiRo: "Times-Roman", TiBo: "Times-Bold", TiIt: "Times-Italic", TiBI: "Times-BoldItalic",
  Cour: "Courier", CoBo: "Courier-Bold", CoOb: "Courier-Oblique", CoBO: "Courier-BoldOblique",
  Symb: "Symbol", ZaDb: "ZapfDingbats",
};
export function standardFontFor(name) {
  if (STD14_ALIAS[name]) return STD14_ALIAS[name];
  const n = String(name).replace(/^[A-Z]{6}\+/, "");
  const bold = /bold|black|heavy|semibold|demi/i.test(n),
    italic = /italic|oblique|slant/i.test(n);
  if (/^(symbol)$/i.test(n)) return "Symbol";
  if (/zapf|dingbat/i.test(n)) return "ZapfDingbats";
  if (/cour|mono|consol/i.test(n)) return "Courier" + (bold && italic ? "-BoldOblique" : bold ? "-Bold" : italic ? "-Oblique" : "");
  if (/times|roman|serif|georgia|garamond|minion/i.test(n) && !/sans/i.test(n))
    return bold && italic ? "Times-BoldItalic" : bold ? "Times-Bold" : italic ? "Times-Italic" : "Times-Roman";
  return "Helvetica" + (bold && italic ? "-BoldOblique" : bold ? "-Bold" : italic ? "-Oblique" : "");
}
const daFont = (da) => /\/([^\s/()<>\[\]{}%]+)\s+[-\d.]+\s+Tf/.exec(da || "")?.[1] || null;
function ensureDAFonts(d, af, names) {
  if (!names.size) return 0;
  let dr = af.lookup("DR");
  if (dr.isAbsent() || !dr.holdsDictionary()) {
    dr = d.newDictionary();
    af.assign("DR", dr);
    dr = af.lookup("DR");
  }
  let fonts = dr.lookup("Font");
  if (fonts.isAbsent() || !fonts.holdsDictionary()) {
    fonts = d.newDictionary();
    dr.assign("Font", fonts);
    fonts = dr.lookup("Font");
  }
  let added = 0;
  for (const name of names) {
    if (!fonts.lookup(name).isAbsent()) continue;
    const base = standardFontFor(name);
    fonts.assign(
      name,
      d.addObject({
        Type: "Font",
        Subtype: "Type1",
        BaseFont: base,
        ...(base === "Symbol" || base === "ZapfDingbats" ? {} : { Encoding: "WinAnsiEncoding" }),
      }),
    );
    added++;
  }
  return added;
}

/** Redraws form field appearances (fonts are embedded directly as subsets of the glyphs in use). Returns { changed, fields, forms, xfaRemoved }. */
export function refreshFormAppearances(d, font, opts = {}) {
  const mode = opts.mode || "wide";
  const af = repairAcroForm(d);
  if (!af || af.isAbsent()) return { changed: 0, fields: [] };
  const na = af.lookup("NeedAppearances");
  const needApp = na.holdsBoolean() && na.boolValue();
  const sh = new Shaper(font);
  const daFonts = new Set();
  const afDA = daFont(af.lookup("DA").holdsString() ? af.lookup("DA").stringValue() : "");
  if (afDA) daFonts.add(afDA);
  // In wide mode with NeedAppearances set (pdf.js sets it when it stores a CJK value its DA font cannot draw): draw every
  // text and choice field and align check box /AS as in missing mode, then remove NeedAppearances. If it stayed, readers
  // (pdf.js, Acrobat) would redraw our CJK appearances with the single-byte DA font as boxes, and pdf.js drops the form
  // appearances of the whole page when it meets an empty combo box (`Expected value to be a string`).
  const fillAll = mode === "missing" || (mode === "wide" && needApp);
  let fontRef = null;
  const pending = [];
  const forms = [];
  const fields = [];
  let changed = 0;
  const n = d.pageCount();
  for (let i = 0; i < n; i++) {
    const page = d.page(i);
    let widgets = [];
    try {
      widgets = page.getWidgets();
    } catch {
      widgets = [];
    }
    for (const w of widgets) {
      const a = w.getObject();
      if (!a.holdsDictionary()) continue;
      const type = w.getFieldType();
      const flags = w.getFieldFlags();
      if (type === "checkbox" || type === "radiobutton") {
        if (mode === "wide" && !needApp) continue;
        // /AS follows /V: if V is one of this control's on-state names, select it, otherwise Off (the appearance dictionary already has it)
        const v = inherited(a, "V", d);
        const on = w.getOnStates();
        if (!v || !on.length) continue;
        const name = v.holdsName() ? v.nameValue() : v.holdsString() ? v.stringValue() : "";
        const want = on.includes(name) ? name : "Off";
        const as = a.lookup("AS");
        if (!as.holdsName() || as.nameValue() !== want) {
          a.assign("AS", d.newName(want));
          changed++;
        }
        continue;
      }
      if (type !== "text" && type !== "combobox" && type !== "listbox") continue;
      const daName = daFont(inherited(a, "DA", d)?.stringValue() ?? "");
      if (daName) daFonts.add(daName);
      const fl = a.lookup("F").holdsNumber() ? a.lookup("F").numberValue() | 0 : 0;
      if (fl & 2) continue; // Hidden
      const vals = valuesOf(inherited(a, "V", d));
      const options = type === "text" ? [] : optionsOf(inherited(a, "Opt", d));
      const hasAP = !a.lookup("AP", "N").isAbsent();
      const display =
        type === "combobox" ? (options.find((o) => o.e === vals[0])?.d ?? vals[0] ?? "") : type === "text" ? (vals[0] ?? "") : vals.join("");
      const wide = /[^\x00-\xff]/.test(display) || (type === "listbox" && options.some((o) => /[^\x00-\xff]/.test(o.d)));
      const redo =
        mode === "all" ? true : fillAll ? !hasAP || needApp || wide : wide || (!hasAP && !!display);
      if (!redo) continue;
      if (type !== "listbox" && !display && hasAP && !needApp) continue;
      const da = parseDA(inherited(a, "DA", d)?.stringValue() ?? "");
      const q = num(inherited(a, "Q", d));
      const maxLen = num(inherited(a, "MaxLen", d)) | 0;
      const box = widgetBox(a);
      const fr = frame(a, box.w, box.h);
      let body = "";
      if (type === "listbox") body = listContent(sh, a, options, vals, da, box.w, box.h, fr.bw);
      else body = textContent(sh, a, flags, w.isPassword?.() ? "•".repeat([...display].length) : display, da, q, maxLen, box.w, box.h, fr.bw);
      pending.push({ a, content: fr.ops + body, box, mtx: rotMatrix(box.rot, box.rw, box.rh) });
      fields.push(w.getName());
      changed++;
    }
  }
  if (pending.length) {
    fontRef = embedSubset(d, font, sh.used ?? new Map());
    for (const p of pending) {
      const ap = d.addStream(p.content, {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, p.box.w, p.box.h],
        ...(p.mtx ? { Matrix: p.mtx } : {}),
        Resources: { Font: { FormFont: fontRef } },
      });
      const apDict = d.newDictionary();
      apDict.assign("N", ap);
      p.a.assign("AP", apDict);
      forms.push(ap);
    }
  }
  let xfaRemoved = false;
  // Add DA fonts to /DR (only when something changed or the file asks readers to redraw appearances; unchanged files stay as they are)
  if (changed || needApp) {
    const added = ensureDAFonts(d, af, daFonts);
    if (added && !changed) d._version = (d._version || 0) + 1;
  }
  if (changed) {
    // Form values follow the AcroForm: if the XFA of a hybrid XFA form (IRS forms and the like) is not removed, Acrobat shows the old values from the XFA
    if (opts.dropXfa !== false && !af.lookup("XFA").isAbsent()) {
      af.removeEntry("XFA");
      xfaRemoved = true;
    }
    af.removeEntry("NeedAppearances");
    d._version = (d._version || 0) + 1;
  }
  return { changed, fields, forms: forms.length, xfaRemoved };
}

// Shared with the SDK (free-text annotation appearances).
export { Shaper, wrap, embedSubset };
