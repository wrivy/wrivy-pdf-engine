// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Reading and writing the PDF outline (/Outlines tree) and generating it from headings.
// This changes the outline in the file, so other readers see it too.
//
// Read: readOutline(d) -> { items: [Node] }, Node = { id, title, page, top, left, zoom, fit, url, action, open,
//   bold, italic, color, items }. id = "o<object number>" (stable within the same bytes; a full rewrite with garbage>=2
//   renumbers objects, so writes also carry the title t0 seen at read time as a fingerprint, and a mismatch is treated as a new item).
// Write: writeOutline(d, tree) replaces the outline with a whole new tree. Items in the tree with an id that matches keep
//   their original object (keys we do not know, such as /A, /SE and /StructParent, are kept; only Title, link fields and
//   the destination change); items without an id are created. Old items not in the new tree are only unlinked (objects no
//   longer referenced are not written when a save runs with cleanup enabled). Destination: when dest is given, an explicit
//   /Dest [page /XYZ left top zoom] is written (/Fit without top); old items without dest keep their original action.
// Generate: outlineHeadings(d, opts) finds headings from the font size and weight given by text extraction (excluding
//   headers and footers) and returns a tree with levels; the caller confirms it before calling writeOutline.
import { Affine, transformPoint } from "./pdf/geometry.mjs";

const MAX_ITEMS = 20000;
const MAX_DEPTH = 48;
const MAX_TITLE = 1000;

/* ------------------------------------------------------------------ read */

function pageNumbers(d) {
  const map = new Map();
  const n = d.pageCount();
  for (let i = 0; i < n; i++) {
    const ref = d.pageRef(i);
    if (ref.isReference()) map.set(ref.objectNumber(), i);
  }
  return map;
}

function makeResolver(d) {
  let pages, names;
  const pageOf = (first) => {
    if (first.isReference()) {
      pages ||= pageNumbers(d);
      const i = pages.get(first.objectNumber());
      return i === undefined ? null : i;
    }
    // Remote destinations, and some generators that write a page index
    const n = first.numberValue();
    return first.holdsNumber() && Number.isInteger(n) && n >= 0 && n < d.pageCount() ? n : null;
  };
  const num = (o) => (o && o.holdsNumber() ? o.numberValue() : null);
  function resolve(dest, depth = 0) {
    if (!dest || depth > 16 || dest.isAbsent()) return null;
    if (dest.holdsDictionary()) return resolve(dest.lookup("D"), depth + 1);
    if (dest.holdsName() || dest.holdsString()) {
      const key = dest.holdsName() ? dest.nameValue() : dest.stringValue();
      names ||= d.readNameTree("Dests");
      const hit = names[key] || d.getTrailer().lookup("Root", "Dests", key);
      const r = resolve(hit, depth + 1);
      return r ? { ...r, named: key } : null;
    }
    if (!dest.holdsList()) return null;
    const page = pageOf(dest.lookup(0));
    if (page === null) return null;
    const fit = dest.lookup(1).nameValue() || "XYZ";
    const out = { page, fit, left: null, top: null, zoom: null };
    if (fit === "XYZ") {
      out.left = num(dest.lookup(2));
      out.top = num(dest.lookup(3));
      const z = num(dest.lookup(4));
      out.zoom = z && z > 0 ? z : null;
    } else if (fit === "FitH" || fit === "FitBH") out.top = num(dest.lookup(2));
    else if (fit === "FitV" || fit === "FitBV") out.left = num(dest.lookup(2));
    else if (fit === "FitR") {
      out.left = num(dest.lookup(2));
      out.top = num(dest.lookup(5));
    }
    return out;
  }
  return resolve;
}

function itemModel(item, resolve) {
  const a = item.lookup("A");
  let action = null,
    target = null,
    url = null;
  if (!item.lookup("Dest").isAbsent()) {
    action = "goto";
    target = resolve(item.lookup("Dest"));
  } else if (a.holdsDictionary()) {
    const s = a.lookup("S").nameValue();
    if (s === "GoTo") {
      action = "goto";
      target = resolve(a.lookup("D"));
    } else if (s === "URI") {
      action = "uri";
      url = a.lookup("URI").stringValue() || null;
    } else if (s === "Named") action = "named";
    else action = "other";
  }
  const f = item.lookup("F").numberValue() || 0;
  const c = item.lookup("C");
  let color = null;
  if (c.holdsList() && c.length === 3) {
    const rgb = [0, 1, 2].map((i) => c.lookup(i).numberValue() || 0);
    if (rgb.some((v) => v > 0)) color = rgb;
  }
  return {
    title: item.lookup("Title").stringValue(),
    page: target ? target.page + 1 : null,
    top: target?.top ?? null,
    left: target?.left ?? null,
    zoom: target?.zoom ?? null,
    fit: target?.fit ?? null,
    named: target?.named ?? null,
    url,
    action,
    bold: !!(f & 2),
    italic: !!(f & 1),
    color,
  };
}

/** Walks the outline tree (guarding against cycles, limiting depth and count), returns { items, byNum: Map<object number, PdfValue> } */
function walkOutline(d, withModel) {
  const root = d.getTrailer().lookup("Root", "Outlines");
  const byNum = new Map();
  const resolve = withModel ? makeResolver(d) : null;
  let count = 0;
  const seen = new Set();
  function kids(parent, depth) {
    const out = [];
    if (depth > MAX_DEPTH) return out;
    let ref = parent.lookup("First");
    while (!ref.isAbsent() && count < MAX_ITEMS) {
      const num = ref.isReference() ? ref.objectNumber() : null;
      const obj = ref.dereference();
      if (!obj.holdsDictionary()) break;
      const key = num ?? obj.identityKey;
      if (seen.has(key)) break; // Cycle
      seen.add(key);
      count++;
      if (num !== null) byNum.set(num, obj);
      const node = withModel ? { id: num !== null ? `o${num}` : null, ...itemModel(obj, resolve) } : { id: num !== null ? `o${num}` : null };
      const cnt = obj.lookup("Count");
      node.open = !cnt.holdsNumber() || cnt.numberValue() > 0;
      node.items = kids(obj, depth + 1);
      out.push(node);
      ref = obj.lookup("Next");
    }
    return out;
  }
  const items = root.holdsDictionary() ? kids(root, 0) : [];
  return { items, byNum, root };
}

export function readOutline(d) {
  return { items: walkOutline(d, true).items };
}

/* ------------------------------------------------------------------ write */

const cleanTitle = (t) =>
  String(t ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, MAX_TITLE);

function destArray(d, dest) {
  const n = d.pageCount();
  const page = Math.round(Number(dest.page));
  if (!Number.isInteger(page) || page < 1 || page > n) throw new Error(`Outline target page ${dest.page} does not exist`);
  const ref = d.pageRef(page - 1);
  const fin = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const top = fin(dest.top),
    left = fin(dest.left),
    zoom = fin(dest.zoom);
  if (top === null && left === null && zoom === null) return [ref, d.newName("Fit")];
  return [ref, d.newName("XYZ"), left, top, zoom && zoom > 0 ? zoom : null];
}

const KEEP_OUT = ["Title", "Parent", "Prev", "Next", "First", "Last", "Count"];

/**
 * Replaces the file's outline with a whole new tree. tree: [{ id?, t0?, title, open?, dest?: {page, top?, left?, zoom?} | null,
 * fallback?, url?, bold?, italic?, color?, items? }]. dest === null removes the destination; old items without dest keep
 * their original action, and new items (including old items whose object number does not match) fall back to fallback.
 * Returns the model after the write (new items get ids).
 */
export function writeOutline(d, tree) {
  if (!Array.isArray(tree)) throw new Error("The outline must be an array");
  const catalog = d.getTrailer().lookup("Root");
  const { byNum, root } = walkOutline(d, false);
  const used = new Set();
  let total = 0;
  function build(nodes, parent, depth) {
    if (depth > MAX_DEPTH) throw new Error("The outline is nested too deeply");
    const refs = [];
    let visible = 0;
    for (const n of nodes) {
      if (!n || typeof n !== "object") continue;
      if (++total > MAX_ITEMS) throw new Error("The outline has too many items");
      const num = typeof n.id === "string" && /^o\d+$/.test(n.id) ? Number(n.id.slice(1)) : null;
      let obj = num !== null && !used.has(num) ? byNum.get(num) : undefined;
      // Fingerprint: if the title seen at read time does not match (a full rewrite renumbered objects), treat it as a new item
      // instead of changing another item
      if (obj && typeof n.t0 === "string" && obj.lookup("Title").stringValue() !== n.t0) obj = undefined;
      let ref;
      const reused = !!obj;
      if (obj) {
        used.add(num);
        ref = d.newIndirect(num);
        for (const k of KEEP_OUT) if (k !== "Title") obj.removeEntry(k);
      } else {
        ref = d.addObject({});
        obj = ref.dereference();
      }
      obj.assign("Title", d.newString(cleanTitle(n.title)));
      obj.assign("Parent", parent);
      if (n.url) {
        obj.removeEntry("Dest");
        obj.assign("A", { S: "URI", URI: d.newString(String(n.url)) });
      } else if (n.dest === null) {
        obj.removeEntry("Dest");
        obj.removeEntry("A");
      } else {
        // No dest: old items that are kept keep their original action; new items (including those whose object number does not
        // match) fall back to fallback (the destination seen at read time)
        const dest = n.dest && typeof n.dest === "object" ? n.dest : !reused && n.fallback && typeof n.fallback === "object" ? n.fallback : null;
        if (dest) {
          obj.removeEntry("A");
          const arr = d.newArray();
          for (const v of destArray(d, dest)) arr.appendItem(v);
          obj.assign("Dest", arr);
        }
      }
      if (n.bold !== undefined || n.italic !== undefined) {
        const f = (n.italic ? 1 : 0) | (n.bold ? 2 : 0);
        if (f) obj.assign("F", f);
        else obj.removeEntry("F");
      }
      if (n.color !== undefined) {
        if (Array.isArray(n.color) && n.color.length === 3 && n.color.some((v) => v > 0)) obj.assign("C", n.color.map((v) => Math.max(0, Math.min(1, Number(v) || 0))));
        else obj.removeEntry("C");
      }
      const kids = Array.isArray(n.items) ? n.items : [];
      const sub = build(kids, ref, depth + 1);
      if (sub.refs.length) {
        obj.assign("First", sub.refs[0]);
        obj.assign("Last", sub.refs[sub.refs.length - 1]);
        // Open: positive = number of descendants visible when expanded; closed: negative, absolute value = descendants visible when expanded again
        const open = n.open !== false;
        obj.assign("Count", open ? sub.visible : -sub.visible);
        if (open) visible += sub.visible;
      }
      visible += 1;
      refs.push(ref);
    }
    refs.forEach((r, i) => {
      const o = r.dereference();
      if (i > 0) o.assign("Prev", refs[i - 1]);
      if (i + 1 < refs.length) o.assign("Next", refs[i + 1]);
    });
    return { refs, visible };
  }
  let outlines = root.holdsDictionary() ? catalog.lookup("Outlines") : null;
  if (!tree.length) {
    catalog.removeEntry("Outlines");
    if (catalog.lookup("PageMode").nameValue() === "UseOutlines") catalog.removeEntry("PageMode");
    return readOutline(d);
  }
  let rootRef;
  if (outlines && catalog.lookup("Outlines").isReference()) rootRef = catalog.lookup("Outlines");
  else {
    rootRef = d.addObject({ Type: "Outlines" });
    catalog.assign("Outlines", rootRef);
  }
  const rootObj = rootRef.dereference();
  for (const k of ["First", "Last", "Count"]) rootObj.removeEntry(k);
  rootObj.assign("Type", d.newName("Outlines"));
  const top = build(tree, rootRef, 0);
  if (top.refs.length) {
    rootObj.assign("First", top.refs[0]);
    rootObj.assign("Last", top.refs[top.refs.length - 1]);
    rootObj.assign("Count", top.visible);
  }
  return readOutline(d);
}

/* ------------------------------------------------------------------ generate from headings */

const LETTER = /[\p{L}\p{N}]/u;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const boldName = (name) => /bold|black|heavy|semibold|demibold|demi\b|extrabold|[-,]bd\b|w[6-9]\b/i.test(name || "");

function joinText(a, b) {
  if (!a) return b;
  if (CJK.test(a.slice(-1)) || CJK.test(b[0] || "")) return a + b;
  if (a.endsWith("-")) return a.slice(0, -1) + b;
  return a + " " + b;
}

/** Text lines of a page: { text, size, bold, top (PDF coordinates), x0, y0d (top edge in device coordinates), block, lines (line count of the block) } */
function pageLines(d, index) {
  const page = d.page(index);
  const lines = [];
  let s;
  const inv = Affine.inverse(page.getTransform());
  const bounds = page.getBounds();
  const height = Math.max(1, bounds[3] - bounds[1]);
  s = page.extractText();
  let block = -1,
    cur = null,
    blockLines = [];
  const flushBlock = () => {
    for (const l of blockLines) l.lines = blockLines.length;
    blockLines = [];
  };
  s.visit({
    sectionStart() {
      flushBlock();
      block++;
    },
    rowStart({ bounds: bbox, writingMode: wmode, direction: dir }) {
      // Only horizontal left-to-right lines count (rotated side text and vertical text are not headings)
      const flat = !wmode && (!dir || (dir[0] > 0.9 && Math.abs(dir[1]) < 0.1));
      cur = flat ? { bbox, text: "", sizes: new Map(), bold: 0, chars: 0 } : null;
    },
    character({ value: c, anchor: origin, face: font, points: size }) {
      if (!cur) return;
      cur.text += c;
      if (c.trim()) {
        const k = Math.round(size * 2) / 2;
        cur.sizes.set(k, (cur.sizes.get(k) || 0) + 1);
        cur.chars++;
        let b = false;
        try {
          b = (typeof font?.isBold === "function" ? font.isBold() : !!font?.isBold) || boldName(font?.getName?.() ?? font?.name);
        } catch {}
        if (b) cur.bold++;
      }
    },
    rowEnd() {
      if (!cur) return;
      const text = cur.text.replace(/\s+/g, " ").trim();
      if (text && cur.chars) {
        let size = 0,
          best = -1;
        for (const [k, v] of cur.sizes) if (v > best || (v === best && k > size)) ((best = v), (size = k));
        const [x0, y0] = cur.bbox;
        const p = transformPoint(x0, y0, inv);
        const line = { text, size, chars: cur.chars, bold: cur.bold * 2 >= cur.chars, top: Math.round(p[1] * 100) / 100, x0, y0d: y0, rel: (y0 - bounds[1]) / height, relEnd: (cur.bbox[3] - bounds[1]) / height, block: `${index}:${block}`, page: index };
        lines.push(line);
        blockLines.push(line);
      }
      cur = null;
    },
    sectionEnd() {},
  });
  flushBlock();
  return lines;
}

/** Author list, affiliation and email lines on the first page of a paper or report (the lines below the title) */
function looksLikeByline(t) {
  if (/[∗*†‡§¶✉]|@|\bORCID\b/i.test(t)) return true;
  if (/(?<!\p{Ll})(universit(y|ies|ät|à|é|at)|institut(e|o)?\b|laborator(y|ies)|department|dept\.|college|school of|faculty|academy|inc\.|ltd\b|gmbh|s\.a\.)/iu.test(t)) return true;
  if (/(\u5927\u5B66|\u5B66\u9662|\u7814\u7A76\u6240|\u7814\u7A76\u9662|\u7814\u7A76\u4E2D\u5FC3|\u5B9E\u9A8C\u5BA4|\u6709\u9650\u516C\u53F8)/.test(t)) return true;
  // A name directly followed by superscript digits: Ivanov1,3 / Grangetto1
  if ((t.match(/\p{Ll}\d+(?:,\d+)*(?=\s|,|$)/gu) || []).length >= 1 && /^\p{Lu}/u.test(t)) return true;
  // "A. Smith, B. Jones and C. Lee": three or more names separated by commas or "and"
  const parts = t.split(/\s*(?:,|;|\band\b|&|\uFF0C|\u3001)\s*/).filter(Boolean);
  if (parts.length >= 3 && parts.every((p) => /^(\p{Lu}[\p{L}.'’-]*\s?){1,4}$/u.test(p) || /^[\u4e00-\u9fff]{2,4}$/.test(p))) return true;
  // Three or more Chinese names separated by spaces
  if (/^([\u4e00-\u9fff]{2,4}\d*[*]?\s+){2,}[\u4e00-\u9fff]{2,4}\d*[*]?$/.test(t)) return true;
  return false;
}

const norm = (t) => t.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

/**
 * Finds headings by font size and weight. opts: { pages?: array of 0-based page indexes (default all, at most maxPages
 * pages), maxLevels?: 1-4 (default 3), maxItems?: default 500 }. Returns { items: tree (the same shape as the input of
 * writeOutline: title / dest / items), flat, body, scanned }.
 */
export function outlineHeadings(d, opts = {}) {
  const n = d.pageCount();
  const maxPages = Math.max(1, Math.min(opts.maxPages ?? 2000, 5000));
  const pages = (Array.isArray(opts.pages) ? opts.pages.filter((i) => Number.isInteger(i) && i >= 0 && i < n) : Array.from({ length: n }, (_, i) => i)).slice(0, maxPages);
  const maxLevels = Math.max(1, Math.min(4, opts.maxLevels ?? 3));
  const maxItems = Math.max(1, Math.min(2000, opts.maxItems ?? 500));
  const all = [];
  for (const i of pages) {
    try {
      all.push(...pageLines(d, i));
    } catch {
      /* Skip pages whose text cannot be read */
    }
  }
  // Body font size = mode weighted by character count
  const weight = new Map();
  for (const l of all) weight.set(l.size, (weight.get(l.size) || 0) + l.chars);
  let body = 0,
    bw = -1;
  for (const [k, v] of weight) if (v > bw) ((bw = v), (body = k));
  if (!body) return { items: [], flat: [], body: 0, scanned: pages.length };
  // Headers and footers: identical text on many pages, or text within the top or bottom 8% of the page that appears on >= 2
  // pages once digits are normalized (a CJK "page 3" header, a "Chapter 2" header).
  // Headings of the same pattern with different numbers in the body area (Chapter 1 / Chapter 2) do not count
  const exactOn = new Map(),
    normOn = new Map();
  const add = (m, k, p) => {
    if (!m.has(k)) m.set(k, new Set());
    m.get(k).add(p);
  };
  for (const l of all) {
    add(exactOn, l.text, l.page);
    add(normOn, norm(l.text), l.page);
  }
  const running = (l) => {
    const c = exactOn.get(l.text)?.size || 0;
    if (pages.length >= 4 && c >= 3 && c >= pages.length * 0.25) return true;
    return (l.rel < 0.08 || l.relEnd > 0.92) && (normOn.get(norm(l.text))?.size || 0) >= 2;
  };
  const big = (l) => l.size >= body * 1.12 + 0.25;
  const candidate = (l) => {
    if (l.text.length < 2 || l.text.length > 150 || !LETTER.test(l.text)) return false;
    if (/^[\d\s.,:;\-\u2013\u2014()ivxlcdm]+$/i.test(l.text) && !/[a-z]{3}/i.test(l.text) && !CJK.test(l.text)) return false; // Page numbers and bare numbers
    if (running(l)) return false;
    if (big(l)) return l.lines <= 4;
    // Bold text at the body font size: only short lines that form a block of their own (1-2 lines), to avoid whole bold paragraphs
    return l.bold && l.size >= body * 0.95 && l.lines <= 2 && l.text.length <= 90 && !/[\u3002.;\uFF1B:\uFF1A,\uFF0C]$/.test(l.text.slice(-1)) ? true : false;
  };
  // Consecutive candidate lines with the same style in one block are joined into one heading (multi-line headings)
  const heads = [];
  for (let i = 0; i < all.length; i++) {
    const l = all[i];
    if (!candidate(l)) continue;
    const prev = heads[heads.length - 1];
    // The next line in the same block, or a line with the same style in the next block right below (gap < 1.8 times the font size)
    const near = prev && prev.page === l.page && (prev.block === l.block || Math.abs(prev.bottom - l.top) < l.size * 1.8);
    if (prev && near && prev.size === l.size && prev.bold === l.bold && prev.last === i - 1 && prev.text.length + l.text.length < 200) {
      prev.text = joinText(prev.text, l.text);
      prev.last = i;
      prev.bottom = l.top;
      continue;
    }
    heads.push({ text: l.text, size: l.size, bold: l.bold, page: l.page, top: l.top, bottom: l.top, block: l.block, last: i });
  }
  // After the title on page 1 and before the first numbered heading or abstract: lines such as the author list, affiliations
  // and emails are not headings (author lines on the first page of a paper often have the same size as the title)
  const numDepth = (t) => {
    const m = /^(\d{1,3}(?:\.\d{1,3})*)\.?\s+\S/.exec(t);
    return m ? m[1].split(".").length : 0;
  };
  if (heads.length && heads[0].page === 0) {
    const FRONT_STOP = /^(abstract|summary|introduction|contents|keywords|\u6458\s*\u8981|\u76EE\s*\u5F55|\u5F15\s*\u8A00|\u524D\s*\u8A00|\u6982\s*\u8FF0)\b/i;
    let stop = heads.findIndex((h, i) => i > 0 && (h.page !== 0 || numDepth(h.text) || FRONT_STOP.test(h.text)));
    if (stop < 0) stop = heads.length;
    for (let i = stop - 1; i >= 1; i--) if (looksLikeByline(heads[i].text)) heads.splice(i, 1);
  }
  const styleKey = (h) => `${h.size}|${h.bold ? 1 : 0}`;
  // Levels: rank by style (font size descending, bold first); bold at the body font size ranks after all larger sizes
  const styles = [...new Set(heads.map(styleKey))]
    .map((k) => ({ k, size: Number(k.split("|")[0]), bold: k.endsWith("|1") }))
    .sort((a, b) => b.size - a.size || Number(b.bold) - Number(a.bold));
  const rank = new Map(styles.map((s, i) => [s.k, i]));
  const levelOf = new Map();
  const numbered = heads.filter((h) => numDepth(h.text));
  if (numbered.length >= 2) {
    // With numbering (1 / 1.1 / 1.1.1): the level follows the numbering depth, and font size only places unnumbered headings.
    // A heading with the same style as a numbered heading (ABSTRACT and 1. INTRODUCTION) takes that level; one larger than every
    // numbered style (the paper title) goes above; smaller ones go below
    const styleDepth = new Map();
    for (const h of numbered) {
      const k = styleKey(h);
      styleDepth.set(k, Math.min(styleDepth.get(k) ?? 99, numDepth(h.text)));
    }
    const numRanks = [...styleDepth.keys()].map((k) => rank.get(k)).sort((a, b) => a - b);
    const minD = Math.min(...numbered.map((h) => numDepth(h.text)));
    const maxD = Math.max(...numbered.map((h) => numDepth(h.text)));
    for (const h of heads) {
      const k = styleKey(h),
        n = numDepth(h.text),
        r = rank.get(k);
      let lv;
      if (n) lv = n;
      else if (styleDepth.has(k)) lv = styleDepth.get(k);
      else if (r < numRanks[0]) lv = minD - (numRanks[0] - r);
      else if (r > numRanks[numRanks.length - 1]) lv = maxD + (r - numRanks[numRanks.length - 1]);
      else {
        const above = styles[Math.max(...numRanks.filter((x) => x < r))].k;
        lv = styleDepth.get(above) + 0.5;
      }
      levelOf.set(h, lv);
    }
  } else {
    // Without numbering: rank by style; within one style, different numbering depths are split further (there is at most one
    // numbered heading here, so this almost never happens)
    for (const h of heads) levelOf.set(h, rank.get(styleKey(h)) + 1);
  }
  const flat = [];
  for (const h of heads) {
    flat.push({ title: h.text.slice(0, 300), level: levelOf.get(h), page: h.page + 1, top: h.top, size: h.size, bold: h.bold });
    if (flat.length >= maxItems) break;
  }
  // Renumber only the levels in use as 1..k (skipped levels leave no empty level), then cut off levels deeper than maxLevels
  const usedLv = [...new Set(flat.map((f) => f.level))].sort((a, b) => a - b);
  for (const f of flat) f.level = usedLv.indexOf(f.level) + 1;
  for (let i = flat.length - 1; i >= 0; i--) if (flat[i].level > maxLevels) flat.splice(i, 1);
  // Flat list -> tree
  const items = [];
  const stack = [{ level: 0, items }];
  for (const f of flat) {
    while (stack.length > 1 && stack[stack.length - 1].level >= f.level) stack.pop();
    const node = { title: f.title, dest: { page: f.page, top: f.top + Math.max(2, f.size * 0.2), left: null, zoom: null }, open: true, items: [] };
    stack[stack.length - 1].items.push(node);
    stack.push({ level: f.level, items: node.items });
  }
  return { items, flat, body, scanned: pages.length };
}
