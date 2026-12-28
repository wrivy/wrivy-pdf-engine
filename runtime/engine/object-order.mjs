// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { TagRelocator, markedIDs } from "./structure-tree.mjs";
import { usedXObjects } from "./content-resources.mjs";
import * as pdf from "./pdf/index.mjs";
import { moveText } from "./pdf/interpret.mjs";
import { binary, bytes, operators } from "./content-tokens.mjs";
import { collectGlyphs } from "./glyph-model.mjs";

const copy = (d, obj) => {
  const next = d.newDictionary();
  obj.eachEntry((v, k) => next.assign(k, v));
  return next;
};
const read = (obj) => {
  const b = obj.decodedBytes();
  return binary(b.asUint8Array());
};
/** Object unit ids are derived from content (no longer random): the same bytes split on any side and through any call path
 *  (reading objects, drafts, writing) give the same unit ids, so "identify objects by uid" is reliable.
 *  n = sequence number within this page split (so units with the same content are not duplicates either). */
function unitId(source, n) {
  let a = 0x811c9dc5 ^ n,
    b = 0x01000193 + n * 0x9e3779b1,
    c = 0x7feb352d,
    e = 0x846ca68b;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    a = Math.imul(a ^ ch, 16777619);
    b = Math.imul(b ^ ch, 0x85ebca6b);
    c = Math.imul(c + ch, 0xc2b2ae35) ^ (c >>> 13);
    e = Math.imul(e ^ (ch + i), 0x27d4eb2f);
  }
  const x = [a, b, c, e ^ source.length].map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}-8${x.slice(17, 20)}-${x.slice(20, 32)}`;
}
const pathOps = new Set(["m", "l", "c", "v", "y", "h", "re"]);
const paintOps = new Set(["S", "s", "f", "F", "f*", "B", "B*", "b", "b*"]);
const textState = new Set(["Tc", "Tw", "Tz", "TL", "Tf", "Tr", "Ts"]);
const deviceColors = ["G", "g", "RG", "rg", "K", "k"];
const stateOps = new Set([
  "cm",
  "w",
  "J",
  "j",
  "M",
  "d",
  "ri",
  "i",
  "gs",
  "CS",
  "cs",
  "SC",
  "SCN",
  "sc",
  "scn",
  ...deviceColors,
  ...textState,
]);
/** Source-preserving paint units. Marked content is a scope, NOT a demand for
 * q/Q. Text clipping is carried as clipping-only native text, not rasterised.
 * Compositing Forms remain containers; their children can be edited in scope.
 *
 * Text objects are grouped by the paragraphs of text editing. When one BT...ET holds several paragraphs (pdfTeX often
 * writes a whole page of body text as one BT), it is cut before the line-positioning operators (Td / TD / Tm / T* / ' / ");
 * neighbouring text objects that belong to the same paragraph (Word and others write one BT per line) are combined into
 * one unit. Paragraphs come from the registered paragraph splitter (analyze in core.mjs, the same as text editing), and the
 * result is cached per page content.
 * Without a splitter, in a scoped page (inside a group), or when the glyph check fails, it is exactly as before: one unit per BT. */
export function splitPage(page) {
  const joins = paragraphJoins(page);
  return runSplit(page, joins ? { joins } : {});
}

let segmenter = null,
  segmenting = false;
const joinCache = new Map();
/** Registered by core.mjs: (page) => { paragraphs, drawn } (drawn = the glyphs at analysis time, one to one with the glyphs of inspect) */
export function setTextSegmenter(fn) {
  segmenter = fn;
  joinCache.clear();
}
const sameGlyph = (g, o) =>
  g.c === o.c &&
  g.gid === o.gid &&
  g.matrix.every((n, j) => Math.abs(n - o.matrix[j]) <= 0.05);
/** Whether each text record (numbered in traversal order) should be merged into the previous text record; null = one unit per BT as before. */
function paragraphJoins(page) {
  if (!segmenter || segmenting || page.rootPage || page.scopeSource || !Number.isInteger(page.index))
    return null;
  const key = page.index + "|" + pageSalt(page);
  if (joinCache.has(key)) return joinCache.get(key);
  let joins = null;
  segmenting = true;
  try {
    const probe = runSplit(page, { probe: true });
    const records = probe.records;
    // Splitting into paragraphs is only worth it when a BT can be cut or there are neighbouring text objects that can be merged
    if (records.some((r) => r.cont || r.gapOk || r.softOk)) {
      const { glyphs, stats } = inspect(page, probe.units),
        seg = segmenter(page);
      const drawn = glyphs.drawn;
      if (seg && seg.drawn.length === drawn.length && drawn.every((g, i) => sameGlyph(g, seg.drawn[i]))) {
        const paraOf = new Map();
        seg.paragraphs.forEach((p, n) => {
          for (const id of p._sourceIds || []) paraOf.set(id, n);
          for (const c of p._chars || []) if (c._glyph?.sourceId !== undefined) paraOf.set(c._glyph.sourceId, n);
        });
        const paras = records.map(() => new Set());
        for (const g of drawn) {
          const n = paraOf.get(g.sourceId);
          if (n === undefined) continue;
          for (const t of new Set(g.sourceTags)) {
            const s = probe.units[t]?.textSerial;
            if (s !== undefined) paras[s].add(n);
          }
        }
        approveSoftLinks(records, probe.units, stats);
        joins = groupRecords(records, paras);
      }
    }
  } catch (e) {
    // A failed split does not affect object editing: fall back to one unit per BT
    joins = null;
  } finally {
    segmenting = false;
  }
  if (joinCache.size > 48) joinCache.delete(joinCache.keys().next().value);
  joinCache.set(key, joins);
  return joins;
}
/** A soft connection (paths between two lines) only counts when all the paths in between lie within the combined vertical
 *  extent of the two lines (widened by half a line above and below): line backgrounds and underlines join the paragraph;
 *  full-page backgrounds and rules do not. */
function approveSoftLinks(records, units, stats) {
  const at = new Map();
  units.forEach((u, i) => u.textSerial !== undefined && !at.has(u.textSerial) && at.set(u.textSerial, i));
  for (let s = 1; s < records.length; s++) {
    const r = records[s];
    if (!r.softOk) continue;
    r.softOk = false;
    const a = at.get(s - 1),
      b = at.get(s);
    const ra = stats[a]?.rect,
      rb = stats[b]?.rect;
    if (a === undefined || b === undefined || b <= a || !ra || !rb) continue;
    const pad = Math.max(ra[3] - ra[1], rb[3] - rb[1]) * 0.5 + 2,
      box = [Math.min(ra[0], rb[0]) - pad, Math.min(ra[1], rb[1]) - pad, Math.max(ra[2], rb[2]) + pad, Math.max(ra[3], rb[3]) + pad];
    let ok = true;
    for (let i = a + 1; i < b && ok; i++) {
      const q = stats[i];
      if (units[i].textSerial !== undefined || units[i].group || q.images.length || q.shading || q.glyphs) ok = false;
      // Vertically within the two lines (each widened by half a line) and overlapping them horizontally: a line background is
      // often wider than the text of the last line, so horizontal containment is not required
      else if (q.rect && !(q.rect[1] >= box[1] && q.rect[3] <= box[3] && q.rect[0] < box[2] && q.rect[2] > box[0])) ok = false;
    }
    r.softOk = ok;
  }
}
/** Paragraph -> runs of consecutive text records. Returns the set of record numbers to merge into the previous record. */
export function groupRecords(records, paras) {
  const linked = (s) => records[s].cont || records[s].gapOk || records[s].softOk;
  const group = new Array(records.length);
  const sets = [];
  for (let s = 0; s < records.length; s++) {
    const cur = sets.length - 1,
      p = paras[s];
    const mine = sets[cur];
    if (
      s > 0 &&
      linked(s) &&
      mine &&
      (records[s].softOk
        ? [...p].some((n) => mine.has(n))
        : !p.size || !mine.size || [...p].some((n) => mine.has(n)))
    ) {
      p.forEach((n) => mine.add(n));
      group[s] = cur;
    } else {
      sets.push(new Set(p));
      group[s] = sets.length - 1;
    }
  }
  // A paragraph split into several non-adjacent groups (another paragraph in between): if everything in between connects,
  // merge the whole range from its first to its last record into one unit, so a paragraph is only ever in one unit.
  // Groups are contiguous ranges, merged with a union-find over ranges (a union of ranges is still a range)
  const parent = group.map((g, s) => s);
  const find = (s) => {
    let r = s;
    while (parent[r] !== r) r = parent[r];
    while (parent[s] !== r) [s, parent[s]] = [parent[s], r];
    return r;
  };
  for (let s = 1; s < records.length; s++) if (group[s] === group[s - 1]) parent[find(s)] = find(s - 1);
  const span = new Map();
  for (let s = 0; s < records.length; s++)
    for (const n of paras[s]) {
      const w = span.get(n);
      if (!w) span.set(n, [s, s]);
      else w[1] = s;
    }
  for (const [first, last] of span.values()) {
    let ok = true;
    for (let s = first + 1; s <= last && ok; s++) if (!linked(s)) ok = false;
    if (ok) for (let s = first + 1; s <= last; s++) parent[find(s)] = find(s - 1);
  }
  const joins = new Set();
  for (let s = 1; s < records.length; s++) if (find(s) === find(s - 1)) joins.add(s);
  return joins;
}
function pageSalt(page) {
  const cs = page.getObject().lookup("Contents");
  let source = "";
  if (cs.holdsList())
    cs.eachEntry((c) => {
      source += read(c) + "\n";
    });
  else if (cs.hasStream()) source = read(cs);
  return unitId(page.scopeSource ?? source, 0);
}
const positionOps = new Set(["Td", "TD", "Tm", "T*", "'", '"']);
const showOps = new Set(["Tj", "TJ", "'", '"']);
// Line matrices are written as float64 as is (they read back bit for bit): rounding to 6 digits moves the first glyph of a
// line into another subpixel bucket and changes the rendering slightly
const fmt = (n) => {
  if (Object.is(n, -0) || n === 0) return "0";
  const s = String(n);
  if (!/e/i.test(s)) return s;
  return Math.abs(n) < 1e-9 ? "0" : n.toFixed(20).replace(/\.?0+$/, "");
};
/** The line spacing last set in the text state (BT ... TL ET, or derived from TD). */
const leadingOf = (state) => {
  const m = [...state.matchAll(/(-?(?:\d+\.?\d*|\.\d+))\s+TL\b/g)].at(-1);
  return m ? Math.fround(Number(m[1])) : 0;
};

function runSplit(page, mode) {
  const d = page._doc,
    obj = page.getObject(),
    tags = new TagRelocator(page),
    probe = !!mode.probe,
    joins = mode.joins || null,
    records = [];
  let count = 0,
    unitCount = 0,
    // Also salt with the whole page content: the same bytes still give the same ids, but units split after the page changed
    // do not collide with units split earlier that already carry ids (a collision would mix up paragraphs or objects)
    salt = "";
  const replayLayer = d.addObject({
    Type: "OCG",
    Name: d.newString("WrivyClipReplay"),
  });
  function split(text, resources, dict, ancestors = new Set()) {
    resources = copy(d, resources);
    const props = copy(d, resources.lookup("Properties"));
    let replayName = "WrivyClipReplay";
    while (!props.lookup(replayName).isAbsent()) replayName += "X";
    props.assign(replayName, replayLayer);
    resources.assign("Properties", props);
    const ops = operators(text, d, resources, true),
      result = [],
      pending = [],
      stack = [],
      marks = [];
    let state = "",
      lastColor = null,
      path = "",
      pathState = null,
      clip = "",
      mode = page.inheritedTextMode || 0,
      // Whether anything that cannot join the same unit appeared after the previous text record (another unit, a path, the
      // stack or marked content closing outside it)
      lastText = null,
      broken = true,
      // Only ordinary paths appeared after the previous text record (such as the white rectangles Word draws behind each line):
      // between two lines of the same paragraph they can be merged into the paragraph
      softBroken = false,
      // The CTM is only known at the page's top level (used to detect "a clip the size of the whole page"); null inside groups and nested Forms
      ctm =
        dict.lookup("Type").nameValue() === "Page" && !page.scopeSource && !page.rootPage
          ? pdf.Affine.unit
          : null;
    /** Word and others wrap each paragraph in `q 0 0 W H re W* n ... Q`: a clip box covering the whole page clips nothing, so
     *  it is recorded in the prefix as ordinary graphics state (the unit still carries the clip and the rendering does
     *  not change), instead of wrapping every paragraph in a clip group. */
    const coversPage = (p) => {
      if (!ctm) return false;
      const m = /^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+re\s*$/.exec(p);
      if (!m) return false;
      const [x, y, w, h] = m.slice(1).map(Number);
      if (![x, y, w, h].every(Number.isFinite)) return false;
      const r = pdf.Bounds.mapped([Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)], ctm),
        box = page._usedBox ? page._usedBox("CropBox") : obj.inherited("MediaBox").toNative(),
        e = 0.5;
      return r[0] <= box[0] + e && r[1] <= box[1] + e && r[2] >= box[2] - e && r[3] >= box[3] - e;
    };
    const materialize = (ink, prefix, res, inherited, activeMarks) => {
      if (++count > 100000)
        throw new Error("The page has more than 100000 drawing objects; stopped to avoid running out of memory");
      const fields =
        dict.lookup("Type").nameValue() === "Page"
          ? d.newDictionary()
          : copy(d, dict);
      for (const k of [
        "Length",
        "Filter",
        "DecodeParms",
        "Matrix",
        "Group",
        "OC",
        "StructParents",
        "WrivyTextId",
        "WrivyUnderlineId",
        "WrivyObjectUnit",
        "WrivyGroupRef",
        "WrivyClipOffset",
        "WrivyClipTailEnd",
        "WrivyInheritedTextMode",
        // describes the Form together with its /Matrix, which stays on the
        // wrapper (see split below); a unit never carries it
        "WrivyImageEdit",
        "Parent",
        "Contents",
        "Type",
        "Annots",
      ])
        fields.removeEntry(k);
      fields.assign("Type", "XObject");
      fields.assign("Subtype", "Form");
      if (fields.lookup("BBox").isAbsent())
        fields.assign("BBox", obj.inherited("MediaBox"));
      const body =
        prefix +
        activeMarks.join("") +
        ink +
        "\n" +
        "EMC\n".repeat(activeMarks.length);
      let balance = 0;
      for (const o of operators(body, d, res, true)) {
        if (o.op === "q") balance++;
        else if (o.op === "Q") balance--;
      }
      const source = "q\n" + body + "Q\n".repeat(Math.max(0, balance) + 1);
      fields.assign("Resources", usedXObjects(d, source, res));
      const id = unitId(salt + source, unitCount++);
      fields.assign("WrivyObjectUnit", d.newString(id));
      if (inherited.owner) fields.assign("WrivyTextId", d.newString(inherited.owner));
      if (inherited.underline)
        fields.assign("WrivyUnderlineId", d.newString(inherited.underline));
      if (inherited.group) fields.assign("WrivyGroupRef", inherited.group);
      const ref = d.addStream(bytes(source), fields);
      if (!probe) tags.register(dict, ref);
      const unit = {
        id,
        ref,
        ...inherited,
        tagPlan: tags,
        tagged: !ref.lookup("StructParents").isAbsent(),
      };
      delete unit.textSerial;
      if (probe && inherited.textSerial !== undefined) unit.textSerial = inherited.textSerial;
      result.push(unit);
    };
    const emit = (ink, prefix = state, res = resources, inherited = {}, soft = false) => {
      if (soft) softBroken = true;
      else broken = true;
      pending.push({ ink, prefix, res, inherited, soft, marks: inherited.noMarks ? [] : marks.slice() });
    };
    /** Text record: the range [from, to) of the source (completed into a full BT...ET with header / trailer). cont = a later piece of the same BT. */
    const textRecord = (from, to, header, trailer, prefix, cont) => {
      // Equal marked-content depth is enough: the prefix of the merged unit carries every mark opened by the previous record,
      // the EMC / BDC in between (Word writes one /Span <</MCID n>> per paragraph) stay in the unit as they are, and EMCs are
      // added at the end to the same depth, so marks still pair up
      const sameMarks = lastText && lastText.marks.length === marks.length;
      const rec = {
        text: true,
        from,
        to,
        header,
        trailer,
        prefix,
        marks: marks.slice(),
        depth: stack.length,
        serial: records.length,
        cont,
        // Leaving and re-entering q/Q does not matter: the prefix is the complete state accumulated from the start of the page,
        // and the Q / q in between stay in the merged unit as they are
        gapOk: !cont && !broken && !softBroken && !!sameMarks && !path,
        softOk: !cont && !broken && softBroken && !!sameMarks && !path,
      };
      records.push({ cont: rec.cont, gapOk: rec.gapOk, softOk: rec.softOk });
      pending.push(rec);
      lastText = rec;
      broken = false;
      softBroken = false;
    };
    const flush = () => {
      const joined = (r) =>
        probe ? false : joins ? joins.has(r.serial) && (r.cont || r.gapOk || r.softOk) : r.cont;
      for (let k = 0; k < pending.length; k++) {
        const p = pending[k];
        if (p.stable) {
          result.push(p.stable);
          continue;
        }
        if (!p.text) {
          materialize(p.ink, p.prefix, p.res, p.inherited, p.marks);
          continue;
        }
        let last = p;
        for (;;) {
          let m = k + 1;
          // Soft connection: the path units in between all lie in the source range [from, to) and are merged with it
          while (m < pending.length && !pending[m].text && !pending[m].stable && pending[m].soft) m++;
          const next = pending[m];
          if (!next?.text || !joined(next) || (m > k + 1 && !next.softOk)) break;
          last = next;
          k = m;
        }
        materialize(
          p.header + text.slice(p.from, last.to) + last.trailer,
          p.prefix,
          resources,
          probe ? { textSerial: p.serial } : {},
          p.marks,
        );
      }
      return result;
    };
    const dependencyGroup = (at, before, program) => {
      let end = at + 1,
        depth = 0;
      for (; end < ops.length; end++) {
        if (ops[end].op === "q") depth++;
        if (ops[end].op === "Q" && --depth < 0) break;
      }
      const start = ops[at].end,
        finish = end < ops.length ? ops[end].start : text.length;
      const tail = text.slice(start, finish);
      const prefix = "q\n" + before + marks.join("") + program;
      for (const o of ops.slice(at + 1, end)) {
        if (o.op === "BMC" || o.op === "BDC")
          marks.push(text.slice(o.start, o.end) + "\n");
        else if (o.op === "EMC") marks.pop();
      }
      let balance = 0;
      for (const o of operators(prefix + tail, d, resources, true)) {
        if (o.op === "q") balance++;
        else if (o.op === "Q") balance--;
      }
      const suffix =
        "\n" +
        "EMC\n".repeat(marks.length) +
        "Q\n".repeat(Math.max(0, balance));
      const group = d.addStream(bytes(prefix + tail + suffix), {
        Type: "XObject",
        Subtype: "Form",
        BBox: dict.lookup("BBox").isAbsent()
          ? obj.inherited("MediaBox")
          : dict.lookup("BBox"),
        Resources: resources,
        WrivyClipOffset: prefix.length,
        WrivyClipTailEnd: prefix.length + tail.length,
        WrivyInheritedTextMode: mode,
      });
      if (!probe) tags.register(dict, group);
      const res = copy(d, resources),
        xs = copy(d, resources.lookup("XObject"));
      let name = "WrivyClipped";
      while (!xs.lookup(name).isAbsent()) name += "X";
      xs.assign(name, group);
      res.assign("XObject", xs);
      emit(`/${name} Do`, "", res, { group, noMarks: true });
      return end;
    };
    const change = (op, raw, insideText = false) => {
      if (op.op === "q") {
        stack.push({ state, mode, ctm });
        state += "q\n";
      } else if (op.op === "Q") {
        const previous = stack.pop();
        if (previous) {
          state = previous.state;
          mode = previous.mode;
          ctm = previous.ctm;
        }
      } else if (stateOps.has(op.op)) {
        if (op.op === "cm" && ctm) {
          const m = op.args.slice(0, 6).map((a) => Number(a?.value));
          ctm = m.length === 6 && m.every(Number.isFinite) ? pdf.Affine.compose(m, ctm) : null;
        }
        // Charts often set a device color for every bar. Each paint already
        // captured its own prefix; replaying every old color for every later
        // unit makes splitting quadratic. Only replace an adjacent setter of
        // the same kind, never through a transform, clip or saved state.
        if (deviceColors.includes(op.op)) {
          const before = lastColor?.op === op.op && lastColor.after === state ? lastColor.before : state;
          state = before + raw;
          lastColor = { op: op.op, before, after: state };
        } else state += insideText && textState.has(op.op) ? `BT ${raw} ET\n` : raw;
        if (op.op === "Tr") mode = op.args[0]?.value || 0;
      } else if (insideText && op.op === "TD") {
        // `tx ty TD` also sets the leading to -ty (text state, kept across BT/ET). After splitting into separate units, the
        // T* / ' / " in later text objects need it; without it a whole line shifts (on page 1 of USCIS Form I-9 "(mm/dd/yyyy)"
        // moved down 8.4 pt and the glyph check refused the edit)
        const ty = Number(op.args[1]?.value);
        if (Number.isFinite(ty)) state += `BT ${-ty} TL ET\n`;
      } else if (insideText && op.op === '"') {
        // `aw ac (...) "` also sets character spacing and word spacing
        const aw = Number(op.args[0]?.value),
          ac = Number(op.args[1]?.value);
        if (Number.isFinite(aw) && Number.isFinite(ac)) state += `BT ${aw} Tw ${ac} Tc ET\n`;
      }
    };
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i],
        raw = text.slice(op.start, op.end) + "\n";
      if (op.op === "q" || op.op === "Q") {
        change(op, raw);
        if (path) path += raw;
      } else if (pathOps.has(op.op)) {
        if (!path) pathState = state;
        path += raw;
      } else if (op.op === "W" || op.op === "W*") clip = raw;
      else if (op.op === "n" && clip && pathState === state && coversPage(path)) {
        state += path + clip + "n\n";
        path = "";
        pathState = null;
        clip = "";
      } else if (paintOps.has(op.op) || op.op === "n") {
        if (op.op !== "n") emit(path + clip + raw, pathState ?? state, resources, {}, !clip);
        else broken = true;
        if (clip) {
          const end = dependencyGroup(
            i,
            pathState ?? state,
            path + clip + "n\n",
          );
          path = "";
          pathState = null;
          clip = "";
          i = end - 1;
          continue;
        }
        path = "";
        pathState = null;
        clip = "";
      } else if (op.op === "BT") {
        let j = i + 1;
        while (j < ops.length && ops[j].op !== "ET") j++;
        if (j === ops.length) throw new Error("A PDF text object has no ET operator");
        const before = state;
        let clips = false,
          replay = "BT\n" + (mode >= 4 ? 7 : 3) + " Tr\n";
        const textModes = [];
        // Paragraph cut points (before line positioning, with no mark or q open inside the BT), with the state and line matrix at each cut
        const cuts = [{ at: i + 1, prefix: before, tlm: null }];
        let tlm = [1, 0, 0, 1, 0, 0],
          tl = leadingOf(before),
          splittable = !path,
          innerMarks = 0,
          shown = false;
        // Accumulate the line matrix in single precision like the interpreter (Td/TD/T* in interpret.mjs), so the Tm rewritten
        // after the cut is bit-identical and the rendering is not off by a subpixel
        const num = (a) => Math.fround(Number(a?.value));
        const move = (tx, ty) => {
          if (!Number.isFinite(tx) || !Number.isFinite(ty)) return (splittable = false);
          tlm = moveText(tlm, tx, ty);
        };
        for (let k = i + 1; k < j; k++) {
          const o = ops[k];
          if (splittable && shown && !innerMarks && positionOps.has(o.op)) {
            cuts.push({ at: k, prefix: state, tlm: tlm.slice() });
            shown = false;
          }
          const r = text.slice(o.start, o.end) + "\n";
          if (o.op === "q") textModes.push(mode);
          if (o.op === "Q") mode = textModes.pop() ?? mode;
          if (o.op === "q" || o.op === "Q") splittable = false;
          if (o.op === "Tr") mode = o.args[0]?.value || 0;
          if (["Tj", "TJ", "'", '"'].includes(o.op) && mode >= 4) clips = true;
          if (!["BMC", "BDC", "EMC", "MP", "DP"].includes(o.op))
            replay += o.op === "Tr" ? (mode >= 4 ? 7 : 3) + " Tr\n" : r;
          if (o.op === "BMC" || o.op === "BDC") innerMarks++;
          else if (o.op === "EMC") innerMarks--;
          else if (o.op === "TL") {
            tl = num(o.args[0]);
            if (!Number.isFinite(tl)) splittable = false;
          } else if (o.op === "Td") move(num(o.args[0]), num(o.args[1]));
          else if (o.op === "TD") {
            move(num(o.args[0]), num(o.args[1]));
            tl = -num(o.args[1]);
          } else if (o.op === "Tm") {
            const m = o.args.slice(0, 6).map(num);
            if (m.length === 6 && m.every(Number.isFinite)) tlm = m;
            else splittable = false;
          } else if (o.op === "T*" || o.op === "'" || o.op === '"') move(0, -tl);
          if (showOps.has(o.op)) shown = true;
          change(o, r, true);
        }
        replay += "ET\n";
        if (clips) {
          // A text clip is a compositing dependency, not independent per-object
          // opacity. Keep its mask ONCE around all dependent siblings. Replaying
          // it independently would multiply antialiased edge coverage.
          emit(text.slice(op.start, ops[j].end), before);
          const end = dependencyGroup(
            j,
            path ? pathState + path : before,
            `/Artifact << /ActualText () >> BDC /OC /${replayName} BDC\n` +
              replay +
              `EMC EMC BT ${mode} Tr ET\n`,
          );
          path = "";
          pathState = null;
          clip = "";
          i = end - 1;
          continue;
        }
        if (!splittable) cuts.length = 1;
        cuts.forEach((c, n) => {
          const next = cuts[n + 1];
          textRecord(
            n ? ops[c.at].start : op.start,
            next ? ops[next.at - 1].end : ops[j].end,
            n ? "BT\n" + c.tlm.map(fmt).join(" ") + " Tm\n" : "",
            next ? "\nET" : "",
            c.prefix,
            n > 0,
          );
        });
        if (path) {
          // Text may set colour/line state without consuming the current path.
          for (const o of ops.slice(i + 1, j))
            if (stateOps.has(o.op))
              path += textState.has(o.op)
                ? `BT ${text.slice(o.start, o.end)} ET\n`
                : text.slice(o.start, o.end) + "\n";
        }
        i = j;
      } else if (op.op === "BMC" || op.op === "BDC") marks.push(raw);
      else if (op.op === "EMC") {
        marks.pop();
      } else if (op.op === "Do") {
        const form = resources.lookup("XObject", op.args[0]?.value),
          kind = form.lookup("Subtype").nameValue();
        const owner = form.lookup("WrivyTextId").stringValue(),
          underline = form.lookup("WrivyUnderlineId").stringValue(),
          stable = form.lookup("WrivyObjectUnit").stringValue();
        if (stable && !state.replace(/[qQ\s]/g, "") && !marks.length) {
          broken = true;
          pending.push({
            stable: {
              id: stable,
              ref: form,
              owner,
              underline,
              group: form.lookup("WrivyGroupRef").isAbsent()
                ? null
                : form.lookup("WrivyGroupRef"),
              tagged: !form.lookup("StructParents").isAbsent(),
              tagPlan: tags,
            },
          });
        } else if (
          kind !== "Form" ||
          owner ||
          underline ||
          !form.lookup("Group").isAbsent() ||
          !form.lookup("OC").isAbsent() ||
          !form.lookup("WrivyClipOffset").isAbsent()
        ) {
          emit(raw, state, resources, {
            owner,
            underline,
            group: kind === "Form" && !owner && !underline ? form : null,
          });
        } else {
          const key = form.isReference() ? form.objectNumber() : form.identityKey;
          if (ancestors.has(key) || ancestors.size > 64)
            throw new Error("PDF Form XObjects form a cycle or nest deeper than 64 levels");
          const own = form.lookup("Resources"),
            children = split(
              read(form),
              own.isAbsent() ? resources : own,
              form,
              new Set([...ancestors, key]),
            );
          for (const child of children) {
            const wrapper = {
              Type: "XObject",
              Subtype: "Form",
              BBox: form.lookup("BBox"),
              Resources: { XObject: { Child: child.ref } },
            };
            if (!form.lookup("Matrix").isAbsent())
              wrapper.Matrix = form.lookup("Matrix");
            // an image-edit Form is recognised by its marker and its Matrix;
            // keep both on the same form
            if (form.lookup("WrivyImageEdit").boolValue()) wrapper.WrivyImageEdit = true;
            const wrapped = d.addStream("/Child Do", wrapper),
              res = copy(d, resources),
              xs = copy(d, resources.lookup("XObject"));
            let name = "WrivyChild";
            while (!xs.lookup(name).isAbsent()) name += "X";
            xs.assign(name, wrapped);
            res.assign("XObject", xs);
            const inherited = {
              owner: child.owner,
              underline: child.underline,
              group: child.group,
            };
            if (child.textSerial !== undefined) inherited.textSerial = child.textSerial;
            emit(`/${name} Do`, state, res, inherited);
          }
        }
      } else if (op.op === "BI" || op.op === "sh") emit(raw);
      else if (stateOps.has(op.op)) {
        change(op, raw);
        if (path) path += raw;
      }
      // BX/EX permit extension operators. DP/MP are marked-content points and
      // have no graphics-state effects; keep them attached to the next unit.
      else if (["DP", "MP"].includes(op.op)) state += raw;
    }
    return flush();
  }
  const cs = obj.lookup("Contents");
  let source = "";
  if (cs.holdsList())
    cs.eachEntry((c) => {
      source += read(c) + "\n";
    });
  else if (cs.hasStream()) source = read(cs);
  salt = unitId(page.scopeSource ?? source, 0);
  const units = split(
    page.scopeSource ?? source,
    obj.inherited("Resources"),
    page.sourceOwner || obj,
  );
  return probe ? { units, records } : units;
}

export function install(page, units, mode = false) {
  const trace = mode === true;
  const d = page._doc,
    obj = page.getObject(),
    res = copy(d, obj.inherited("Resources"));
  const xs = d.newDictionary(),
    properties = copy(d, res.lookup("Properties"));
  const tag = "WrivyOrder:" + crypto.randomUUID() + ":";
  let stream = "";
  units.forEach((unit, i) => {
    xs.assign("WrivyUnit" + i, unit.ref);
    if (trace) {
      properties.assign(
        "WrivyTrace" + i,
        // Bookkeeping must not introduce a layer that is disabled by the document's base state.
        d.addObject({ Type: "OCMD", Name: d.newString(tag + i), VE: [d.newName("And")] }),
      );
      stream += `/OC /WrivyTrace${i} BDC `;
    }
    stream += `q /WrivyUnit${i} Do Q\n`;
    if (trace) stream += "EMC\n";
  });
  res.assign("XObject", xs);
  if (trace) res.assign("Properties", properties);
  obj.assign("Resources", res);
  obj.assign(
    "Contents",
    d.addStream(
      (page.scopePrefix || "") + stream + (page.scopeSuffix || ""),
      {},
    ),
  );
  obj.assign("WrivyObjectOrder", true);
  if (!mode) d._needsCanonicalSave = true;
  if (!mode && !page.rootPage)
    for (const plan of page.tagPlans || []) plan.commit();
  return tag;
}
/** Whether `path` under `ctm` is exactly the axis-aligned box `r`. */
function isDeviceRect(path, ctm, r) {
  const pts = [];
  let ok = true;
  path.walk({
    moveTo: (x, y) => pts.push([x, y]),
    lineTo: (x, y) => pts.push([x, y]),
    curveTo: () => (ok = false),
    closePath: () => {},
  });
  if (!ok || pts.length < 4 || pts.length > 5) return false;
  const e = 0.01;
  return pts.every(([x, y]) => {
    const X = ctm[0] * x + ctm[2] * y + ctm[4],
      Y = ctm[1] * x + ctm[3] * y + ctm[5];
    return (
      (Math.abs(X - r[0]) < e || Math.abs(X - r[2]) < e) &&
      (Math.abs(Y - r[1]) < e || Math.abs(Y - r[3]) < e)
    );
  });
}
export function inspect(page, units) {
  const obj = page.getObject(),
    contents = obj.lookup("Contents"),
    res = obj.lookup("Resources");
  const tag = install(page, units, true),
    stack = [],
    stats = units.map(() => ({
      images: [],
      glyphs: 0,
      paint: 0,
      paths: [],
      rect: null,
      text: "",
      shading: false,
      // what else the unit paints / sets up besides plain path ink: the
      // editor redraws an object on screen only when it is nothing else
      inks: 0,
      clipped: false,
      masked: false,
      tiled: false,
      groups: 0,
    }));
  const current = () => {
    const name = stack.findLast((n) => n.startsWith(tag));
    return name ? Number(name.slice(tag.length)) : -1;
  };
  const openLayer = ({ name }) => stack.push(name),
    sealLayer = () => stack.pop();
  let image = 0,
    masks = 0,
    tiles = 0;
  // Device-space clip stack. A shading (`sh`, or a shading-pattern fill) has
  // no geometry of its own: what it paints is exactly the current clip
  // (∩ the shading's own BBox). Its bounds MUST therefore come from the
  // device-space clip, never from a Form's static BBox; the BBox ignores
  // the unit's /Matrix (written by move/scale/rotate), the CTM and the clip,
  // so the reported rect would never follow a transform.
  const pageBounds = page.getBounds(),
    clips = [];
  const finiteRect = (r) =>
    Array.isArray(r) &&
    r.length === 4 &&
    !pdf.Bounds.isUnbounded(r) &&
    r.every((v) => Number.isFinite(v) && Math.abs(v) < 1e9) &&
    r[0] <= r[2] &&
    r[1] <= r[3];
  const meet = (a, b) => [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  const pushClip = (r) => {
    const top = clips.at(-1) ?? null;
    clips.push(finiteRect(r) ? (top ? meet(top, r) : r) : top);
  };
  const restoreClip = () => void clips.pop();
  const bounds = (n, r) => {
    if (n < 0 || !r?.every(Number.isFinite)) return;
    const a = stats[n].rect;
    stats[n].rect = a
      ? [
          Math.min(a[0], r[0]),
          Math.min(a[1], r[1]),
          Math.max(a[2], r[2]),
          Math.max(a[3], r[3]),
        ]
      : r;
  };
  const imageCall = ({ transform: ctm }) => {
    if (masks || tiles) return;
    const n = current();
    if (n >= 0) {
      stats[n].images.push(image);
      stats[n].paint++;
      bounds(n, pdf.Bounds.mapped([0, 0, 1, 1], ctm));
    }
    image++;
  };
  const paint = () => {
    const n = current();
    if (n >= 0) stats[n].paint++;
  };
  const hex = (color) =>
    "#" +
    (color.length === 1
      ? [color[0], color[0], color[0]]
      : color.length === 4
        ? color.slice(0, 3).map((c) => 1 - Math.min(1, c + color[3]))
        : color.slice(0, 3)
    )
      .map((c) =>
        Math.round(Math.max(0, Math.min(1, c)) * 255)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("");
  const pathInk = (path, ctm, color, alpha, stroke, evenOdd = false) => {
    const n = current();
    if (n < 0) return;
    stats[n].paint++;
    stats[n].inks++;
    bounds(n, path.getBounds(stroke || null, ctm));
    const commands = [];
    path.walk({
      moveTo: (...p) => commands.push(["m", ...p]),
      lineTo: (...p) => commands.push(["l", ...p]),
      curveTo: (...p) => commands.push(["c", ...p]),
      closePath: () => commands.push(["h"]),
    });
    const signature = JSON.stringify([commands, ctm]),
      last = stats[n].paths.at(-1);
    const record =
      last?.signature === signature
        ? last
        : {
            signature,
            commands,
            matrix: ctm,
            fill: null,
            stroke: null,
            strokeWidth: 1,
            evenOdd,
            alpha,
          };
    if (record !== last) stats[n].paths.push(record);
    if (stroke) {
      record.stroke = hex(color);
      record.strokeWidth = stroke.getLineWidth();
      record.strokeAlpha = alpha ?? 1;
      record.lineCap = stroke.capName?.() || "butt";
      record.lineJoin = stroke.joinName?.() || "miter";
      record.miterLimit = stroke.getMiterLimit?.() ?? 10;
      record.dash = stroke.getDashPattern?.() || null;
      record.dashPhase = stroke.getDashPhase?.() || 0;
    } else {
      record.fill = hex(color);
      record.fillAlpha = alpha ?? 1;
    }
  };
  const mark = (key) => {
    const n = current();
    if (n >= 0) stats[n][key] = true;
  };
  const dev = new pdf.CanvasSink({
    openMask: () => {
      mark("masked");
      masks++;
    },
    sealMask: () => masks--,
    openComposite: () => {
      const n = current();
      if (n >= 0) stats[n].groups++;
    },
    openPattern: () => {
      mark("tiled");
      tiles++;
      return 0;
    },
    sealPattern: () => tiles--,
    openLayer,
    sealLayer,
    paintBitmap: imageCall,
    paintStencil: imageCall,
    paintShape: ({ path: p, evenOdd: eo, transform: m, space: cs, components: c, opacity: a }) => pathInk(p, m, c, a, null, eo),
    outlineShape: ({ path: p, pen: s, transform: m, space: cs, components: c, opacity: a }) => pathInk(p, m, c, a, s),
    paintGlyphs: ({ glyphs: t, transform: m }) => bounds(current(), t.getBounds(null, m)),
    outlineGlyphs: ({ glyphs: t, pen: s, transform: m }) => bounds(current(), t.getBounds(s, m)),
    limitToShape: ({ path: p, evenOdd: _eo, transform: m }) => {
      const r = p.getBounds(null, m);
      // A Form's BBox (or any axis-aligned rect) clips nothing when it holds
      // all of the unit's ink: judged once the unit's bounds are known.
      const n = current();
      if (n >= 0) {
        if (isDeviceRect(p, m, r)) (stats[n].clipRects ??= []).push(r);
        else stats[n].clipped = true;
      }
      pushClip(r);
    },
    limitToOutline: ({ path: p, pen: s, transform: m }) => (mark("clipped"), pushClip(p.getBounds(s, m))),
    limitToGlyphs: ({ glyphs: t, transform: m }) => (mark("clipped"), pushClip(t.getBounds(null, m))),
    limitToGlyphOutline: ({ glyphs: t, pen: s, transform: m }) => (mark("clipped"), pushClip(t.getBounds(s, m))),
    limitToStencil: ({ image: _i, transform: m }) => (
      mark("clipped"), pushClip(pdf.Bounds.mapped([0, 0, 1, 1], m))
    ),
    restoreClip,
    paintGradient: ({ gradient: s, transform: m }) => {
      // Soft-mask content is not visible ink of its own.
      if (masks) return;
      paint();
      const n = current();
      if (n < 0) return;
      stats[n].shading = true;
      const own = s.getBounds(m),
        clip = clips.at(-1) ?? pageBounds,
        r = finiteRect(own) ? meet(own, clip) : clip;
      if (r[2] > r[0] && r[3] > r[1]) bounds(n, r);
    },
  });
  try {
    const glyphs = collectGlyphs(page, "", {
      openLayer,
      sealLayer,
      text: () => false,
      source: current,
    });
    // PDFs often write word gaps as positioning instead of space glyphs; add spaces / line breaks from the end of the previous glyph
    const lastGlyph = new Map();
    for (const g of glyphs.drawn)
      for (const n of new Set(g.sourceTags))
        if (n >= 0) {
          stats[n].glyphs++;
          const prev = lastGlyph.get(n),
            [x, y] = [g.matrix[4], g.matrix[5]];
          if (prev && g.c !== " " && !stats[n].text.endsWith(" ")) {
            const size = Math.max(prev.size, g.size, 1e-6);
            if (Math.abs(y - prev.y) > size * 0.5 || x - prev.end > size * 0.18) stats[n].text += " ";
          }
          stats[n].text += g.c;
          const face = glyphs.fonts.get(g.fontId);
          const advance = face?.inkAdvance ? face.inkAdvance(g.gid) * Math.hypot(g.matrix[0], g.matrix[1]) : g.advance;
          lastGlyph.set(n, { y, end: x + (advance || 0), size: g.size });
        }
    dev._handlesType3 = true;
    page.paintContent(dev, pdf.Affine.unit);
    dev.close();
    for (const st of stats) {
      const r = st.rect;
      if (st.clipRects && r)
        for (const c of st.clipRects)
          if (c[0] > r[0] + 0.01 || c[1] > r[1] + 0.01 || c[2] < r[2] - 0.01 || c[3] < r[3] - 0.01)
            st.clipped = true;
      delete st.clipRects;
    }
    return { stats, glyphs };
  } finally {
    obj.assign("Contents", contents);
    obj.assign("Resources", res);
  }
}
function containsContent(form, seen = new Set()) {
  const k = form.objectNumber() || form.identityKey;
  if (seen.has(k)) return true;
  seen.add(k);
  if (form.lookup("Subtype").nameValue() === "Image") return true;
  if (!form.hasStream()) return false;
  const res = form.lookup("Resources");
  const hasString = (t) =>
    t?.type === "string"
      ? !!t.value.length
      : t?.type === "array" && t.value.some(hasString);
  return operators(read(form), form._doc, res, true).some(
    (o) =>
      paintOps.has(o.op) ||
      o.op === "BI" ||
      o.op === "sh" ||
      (["Tj", "TJ", "'", '"'].includes(o.op) && o.args.some(hasString)) ||
      (o.op === "Do" &&
        containsContent(res.lookup("XObject", o.args[0]?.value), new Set(seen))),
  );
}
export function liveUnits(page, units, stats = inspect(page, units).stats) {
  // Hidden OCG / zero-alpha objects are still document content, not dead text.
  return units.filter(
    (u, i) =>
      u.group ||
      u.owner ||
      u.ref.lookup("WrivyEditableVector").boolValue() ||
      stats[i].glyphs ||
      stats[i].paint ||
      containsContent(u.ref),
  );
}

function destination(index, size, direction) {
  if (direction === undefined) return Math.min(size, index);
  if (!["forward", "backward", "front", "back"].includes(direction))
    throw new Error("Unknown ordering operation");
  return direction === "front"
    ? size
    : direction === "back"
      ? 0
      : Math.max(0, Math.min(size, index + (direction === "forward" ? 1 : -1)));
}

export function captureTextOrder(page, paragraphs) {
  return captureTextOrders(page, [paragraphs])[0];
}
/** One page split computes the drawing order and structure source for several groups of paragraphs (a rewrite of several paragraphs splits the page only once). */
export function captureTextOrders(page, groups) {
  const before = collectGlyphs(page),
    units = splitPage(page),
    { glyphs } = inspect(page, units);
  if (
    before.drawn.length !== glyphs.drawn.length ||
    before.drawn.some((g, i) => {
      const other = glyphs.drawn[i];
      return (
        g.c !== other.c ||
        g.gid !== other.gid ||
        g.matrix.some((n, j) => Math.abs(n - other.matrix[j]) > 0.05)
      );
    })
  )
    throw new Error("The glyph check after splitting objects failed; the ordering change was stopped");
  install(page, units);
  return groups.map((paragraphs) => {
    const selected = new Set(
      paragraphs
        .flatMap((p) => [
          ...(p._sourceIds || []),
          ...p._chars.map((c) => c._glyph?.sourceId),
        ])
        .filter((n) => n !== undefined),
    );
    const indexes = glyphs.drawn
      .filter((g) => selected.has(g.sourceId))
      .flatMap((g) => g.sourceTags)
      .filter((n) => n >= 0);
    const last = indexes.length ? Math.max(...indexes) : units.length - 1;
    const preceding = new Set(units.slice(0, last + 1).map((u) => u.id));
    const sources = [],
      seen = new Set();
    const collect = (form) => {
      const k = form.objectNumber() || form.identityKey;
      if (seen.has(k) || !form.hasStream()) return;
      seen.add(k);
      if (
        form.lookup("StructParents").holdsNumber() &&
        markedIDs(page._doc, form).length
      )
        sources.push(form);
      form.lookup("Resources", "XObject").eachEntry(collect);
    };
    for (const n of new Set(indexes)) collect(units[n].ref);
    preceding.tagSources = sources;
    // The unit holding the original text (to tell whether it was an Artifact)
    preceding.unitRefs = [...new Set(indexes)].map((n) => units[n].ref);
    return preceding;
  });
}
export function restoreTextOrder(page, preceding, owner, direction) {
  const units = liveUnits(page, splitPage(page)),
    selected = units.filter((u) => u.owner === owner || u.underline === owner),
    rest = units.filter((u) => !selected.includes(u));
  if (!selected.length) {
    install(page, rest);
    return;
  }
  const source = preceding.tagSources?.[0];
  if (source) {
    const d = page._doc,
      mcid = markedIDs(d, source)[0];
    const plan = new TagRelocator(page);
    for (const unit of selected)
      if (unit.owner === owner) {
        unit.ref.replaceDecoded(
          bytes(`/Span << /MCID ${mcid} >> BDC\n` + read(unit.ref) + "\nEMC"),
        );
        plan.register(source, unit.ref);
      }
  }
  const at = destination(
    rest.filter((u) => preceding.has(u.id)).length,
    rest.length,
    direction,
  );
  rest.splice(at, 0, ...selected);
  install(page, rest);
}
export function reorderImage(page, imageId, direction) {
  const units = liveUnits(page, splitPage(page)),
    { stats } = inspect(page, units);
  const index = stats.findIndex((s) => s.images.includes(imageId));
  if (index < 0) throw new Error("The image object does not exist");
  const stat = stats[index];
  if (
    (stat.images.length !== 1 || stat.glyphs || stat.paint !== 1) &&
    units[index].group
  ) {
    const local = stat.images.indexOf(imageId);
    (page.rootPage || page).lastOrderScope = "group";
    const changed = editGroup(page, units[index], (scope) =>
      reorderImage(scope, local, direction),
    );
    units[index] = changed.unit;
    install(page, units);
    return inspect(page, units).stats[index].images[changed.result];
  }
  const [unit] = units.splice(index, 1),
    at = destination(index, units.length, direction);
  units.splice(at, 0, unit);
  install(page, units);
  const after = inspect(page, units);
  return after.stats[at].images[0];
}

const sameRef = (a, b) =>
  a.isReference() && b.isReference()
    ? a.objectNumber() === b.objectNumber()
    : a.identityKey === b.identityKey;
function replaceFormReference(
  page,
  root,
  previous,
  replacement,
  seen = new Set(),
) {
  if (sameRef(root, previous)) return replacement;
  if (!root.hasStream() || root.lookup("Subtype").nameValue() !== "Form") return root;
  const k = root.objectNumber() || root.identityKey;
  if (seen.has(k)) return root;
  const d = page._doc,
    res = root.lookup("Resources"),
    xs = copy(d, res.lookup("XObject"));
  let changed = false;
  xs.eachEntry((f, name) => {
    const next = replaceFormReference(
      page,
      f,
      previous,
      replacement,
      new Set([...seen, k]),
    );
    if (next !== f) {
      xs.assign(name, next);
      changed = true;
    }
  });
  if (!changed) return root;
  const nextRes = copy(d, res);
  nextRes.assign("XObject", xs);
  const fields = copy(d, root);
  for (const n of ["Length", "Filter", "DecodeParms", "StructParents"])
    fields.removeEntry(n);
  fields.assign("Resources", nextRes);
  if (sameRef(root.lookup("WrivyGroupRef"), previous))
    fields.assign("WrivyGroupRef", replacement);
  const next = d.addStream(bytes(read(root)), fields);
  new TagRelocator(page).register(root, next);
  return next;
}
/** Edit siblings inside their original transparency/clip/OCG container. Group
 * alpha, knockout, isolation, soft mask, BBox and Matrix are applied once, never
 * copied onto each child. Source references are cloned only on this occurrence. */
export function editGroup(page, unit, action) {
  const d = page._doc,
    group = unit.group,
    raw = read(group),
    clip = group.lookup("WrivyClipOffset").holdsNumber();
  const start = clip ? group.lookup("WrivyClipOffset").numberValue() : 0,
    end = clip ? group.lookup("WrivyClipTailEnd").numberValue() : raw.length;
  const prefix = raw.slice(0, start),
    suffix = raw.slice(end),
    body = raw.slice(start, end);
  const own = group.lookup("Resources"),
    res = own.isAbsent() ? unit.ref.lookup("Resources") : own;
  const index = d.pageCount();
  d._needsCanonicalSave = true;
  const rect = group.lookup("BBox").toNative();
  d.insertPage(-1, d.addPage(rect, 0, res, raw));
  const scope = d.page(index);
  scope.rootPage = page.rootPage || page;
  scope.sourceOwner = group;
  scope.scopeSource = body;
  scope.scopePrefix = prefix;
  scope.scopeSuffix = suffix;
  scope.inheritedTextMode = group.lookup("WrivyInheritedTextMode").numberValue();
  try {
    const result = action(scope),
      obj = scope.getObject(),
      content = read(obj.lookup("Contents"));
    const fields = copy(d, group);
    for (const k of ["Length", "Filter", "DecodeParms", "StructParents"])
      fields.removeEntry(k);
    fields.assign("Resources", obj.lookup("Resources"));
    if (clip) fields.assign("WrivyClipTailEnd", content.length - suffix.length);
    const replacement = d.addStream(bytes(content), fields);
    new TagRelocator(page).register(group, replacement);
    return {
      result,
      unit: {
        ...unit,
        ref: replaceFormReference(page, unit.ref, group, replacement),
        group: replacement,
      },
    };
  } finally {
    d.deletePage(index);
  }
}
export function reorderText(page, paragraphs, direction) {
  const units = liveUnits(page, splitPage(page)),
    { glyphs, stats } = inspect(page, units);
  const selected = new Set(
    paragraphs
      .flatMap((p) => [
        ...(p._sourceIds || []),
        ...p._chars.map((c) => c._glyph?.sourceId),
      ])
      .filter((n) => n !== undefined),
  );
  const indexes = new Set(
    glyphs.drawn
      .filter((g) => selected.has(g.sourceId))
      .flatMap((g) => g.sourceTags)
      .filter((n) => n >= 0),
  );
  if (!indexes.size) throw new Error("The selected text object changed; select it again");
  // A single selection inside a compositing container is ordered in that
  // container. The object inspector also exposes the container itself.
  if (indexes.size === 1) {
    const n = [...indexes][0],
      unit = units[n];
    if (unit.group && (stats[n].glyphs > selected.size || stats[n].paint > 0)) {
      const local = glyphs.drawn
        .filter((g) => g.sourceTags.includes(n))
        .map((g, i) => (selected.has(g.sourceId) ? i : -1))
        .filter((i) => i >= 0);
      (page.rootPage || page).lastOrderScope = "group";
      const changed = editGroup(page, unit, (scope) => {
        const children = splitPage(scope),
          info = inspect(scope, children);
        const chosen = local.map((i) => info.glyphs.drawn[i]).filter(Boolean);
        if (chosen.length !== local.length)
          throw new Error("Glyph indexes inside the group are inconsistent; select a child object of the group instead");
        const ids = new Set(chosen.flatMap((g) => g.sourceTags));
        moveUnits(scope, children, ids, direction);
      });
      units[n] = changed.unit;
      install(page, units);
      return;
    }
  }
  moveUnits(page, units, indexes, direction);
}
export function moveUnits(page, units, indexes, direction) {
  const picked = units.filter((u, i) => indexes.has(i)),
    rest = units.filter((u, i) => !indexes.has(i));
  const old = Math.min(...indexes),
    at = destination(old, rest.length, direction);
  rest.splice(at, 0, ...picked);
  install(page, rest);
  return at;
}

/** Locate one container invocation through its preserved wrapper chain. The
 * returned matrix maps the group's PDF coordinates into its parent display
 * coordinates, including every cm and Form Matrix (not merely its AABB). */
export function groupDisplayMatrix(page, unit) {
  const same = (a, b) =>
    a.isReference() && b.isReference()
      ? a.objectNumber() === b.objectNumber()
      : a.identityKey === b.identityKey;
  function walk(form, inherited, res, ancestors = new Set()) {
    const key = form.objectNumber() || form.identityKey;
    if (ancestors.has(key) || !form.hasStream()) return null;
    const matrix = form.lookup("Matrix").toNative();
    let ctm = pdf.Affine.compose(
      Array.isArray(matrix) ? matrix : pdf.Affine.unit,
      inherited,
    );
    if (same(form, unit.group)) return ctm;
    const own = form.lookup("Resources");
    if (!own.isAbsent()) res = own;
    const stack = [];
    for (const op of operators(read(form), page._doc, res, true)) {
      if (op.op === "q") stack.push(ctm.slice());
      else if (op.op === "Q") ctm = stack.pop() || ctm;
      else if (op.op === "cm")
        ctm = pdf.Affine.compose(
          op.args.map((a) => a.value),
          ctm,
        );
      else if (op.op === "Do") {
        const child = res.lookup("XObject", op.args[0]?.value);
        if (child.lookup("Subtype").nameValue() === "Form") {
          const result = walk(child, ctm, res, new Set([...ancestors, key]));
          if (result) return result;
        }
      }
    }
    return null;
  }
  const result = walk(
    unit.ref,
    page.getTransform(),
    page.getObject().inherited("Resources"),
  );
  if (!result) throw new Error("The page transform of the selected group was not found; the file was not changed");
  return result;
}

/** How a container invocation is composited into its parent: the product of
 * the fill alphas (`ca`) and the last blend mode set by `gs` on the wrapper
 * chain from `unit.ref` down to `unit.group`. `softMask` when any of those
 * graphics states carries an SMask (not representable as one opacity). */
export function groupCompositing(page, unit) {
  const same = (a, b) =>
    a.isReference() && b.isReference()
      ? a.objectNumber() === b.objectNumber()
      : a.identityKey === b.identityKey;
  const done = (st) => ({
    opacity: st.acc * st.ca,
    blend: st.blend !== "Normal" ? st.blend : st.outerBlend,
    softMask: st.softMask,
  });
  function walk(form, inherited, res, ancestors = new Set()) {
    const key = form.objectNumber() || form.identityKey;
    if (ancestors.has(key) || !form.hasStream()) return null;
    if (same(form, unit.group)) return done(inherited);
    const own = form.lookup("Resources");
    if (!own.isAbsent()) res = own;
    let state = { ...inherited };
    const stack = [];
    for (const op of operators(read(form), page._doc, res, true)) {
      if (op.op === "q") stack.push({ ...state });
      else if (op.op === "Q") state = stack.pop() || state;
      else if (op.op === "gs") {
        const gs = res.lookup("ExtGState", op.args[0]?.value);
        if (!gs || gs.isAbsent()) continue;
        const ca = gs.lookup("ca");
        if (ca.holdsNumber()) state.ca = ca.numberValue();
        const bm = gs.lookup("BM");
        const name = bm.holdsList() ? bm.lookup(0).nameValue() : bm.nameValue();
        if (name) state.blend = name === "Compatible" ? "Normal" : name;
        const sm = gs.lookup("SMask");
        if (!sm.isAbsent() && sm.nameValue() !== "None") state.softMask = true;
      } else if (op.op === "Do") {
        const child = res.lookup("XObject", op.args[0]?.value);
        if (child.lookup("Subtype").nameValue() !== "Form") continue;
        // a transparency group is composited with the alpha/blend current at
        // its invocation; inside it they start over
        const group =
          !same(child, unit.group) &&
          child.lookup("Group").lookup("S").nameValue() === "Transparency";
        const next = group
          ? {
              acc: state.acc * state.ca,
              ca: 1,
              blend: "Normal",
              outerBlend: state.blend !== "Normal" ? state.blend : state.outerBlend,
              softMask: state.softMask,
            }
          : state;
        const result = walk(child, next, res, new Set([...ancestors, key]));
        if (result) return result;
      }
    }
    return null;
  }
  const start = { acc: 1, ca: 1, blend: "Normal", outerBlend: "Normal", softMask: false };
  return (
    walk(unit.ref, start, page.getObject().inherited("Resources")) || done(start)
  );
}
