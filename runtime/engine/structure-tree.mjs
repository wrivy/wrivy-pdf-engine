// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { operators, binary, bytes, operandObject } from "./content-tokens.mjs";

const key = (o) => (o.isReference() ? `R${o.objectNumber()}` : `P${o.identityKey}`);
const same = (a, b) => !a.isAbsent() && !b.isAbsent() && key(a) === key(b);
const array = (d, values) => {
  const a = d.newArray();
  for (const v of values) a.appendItem(v);
  return a;
};
export function parentTree(d) {
  const result = new Map(),
    seen = new Set();
  function visit(node) {
    if (node.isAbsent() || seen.has(key(node))) return;
    seen.add(key(node));
    const nums = node.lookup("Nums");
    for (let i = 0; i + 1 < nums.length; i += 2)
      result.set(nums.lookup(i).numberValue(), nums.lookup(i + 1));
    node.lookup("Kids").eachEntry(visit);
  }
  visit(d.getTrailer().lookup("Root", "StructTreeRoot", "ParentTree"));
  return result;
}
export function writeParentTree(d, entries) {
  const root = d.getTrailer().lookup("Root", "StructTreeRoot");
  if (root.isAbsent()) return;
  const nums = [];
  for (const [n, v] of [...entries].sort((a, b) => a[0] - b[0]))
    nums.push(n, v);
  root.assign("ParentTree", d.addObject({ Nums: array(d, nums) }));
  root.assign(
    "ParentTreeNextKey",
    Math.max(
      root.lookup("ParentTreeNextKey").numberValue(),
      0,
      Math.max(-1, ...entries.keys()) + 1,
    ),
  );
}
function content(o) {
  if (!o.hasStream()) return "";
  const b = o.decodedBytes();
  return binary(b.asUint8Array());
}
function properties(op, resources, d) {
  const value = op.args[1];
  if (value?.type === "name") return resources.lookup("Properties", value.value);
  // Dictionary token values are native PDFObjects (the lexer parses them).
  return value?.type === "dict" ? operandObject(d, value) : null;
}
/* Content scans (marked-content operands and painted XObject names) are
 * cached by the STORED bytes of the content streams. reconcileStructure()
 * re-validates the whole structure tree after every edit, which used to
 * inflate and tokenize every content stream of every page (seconds on a
 * textbook); unchanged streams now cost one hash of their stored bytes.
 * The key is content-addressed (two independent 32-bit hashes, length and
 * filter), so documents and revisions can share it safely. */
const scans = new Map();
const SCAN_LIMIT = 8192;
function digest(b) {
  let h1 = 0x811c9dc5,
    h2 = 0x9e3779b9;
  for (let i = 0; i < b.length; i++) {
    const v = b[i];
    h1 = Math.imul(h1 ^ v, 0x01000193);
    h2 = Math.imul(h2 ^ v, 0x5bd1e995);
    h2 ^= h2 >>> 15;
  }
  return (h1 >>> 0).toString(36) + "." + (h2 >>> 0).toString(36);
}
function fingerprint(o) {
  if (!o.hasStream()) return "-";
  const raw = o.encodedBytes();
  const b = raw.asUint8Array(),
    filter = o.lookup("Filter"),
    parms = o.lookup("DecodeParms");
  return (
    b.length +
    ":" +
    digest(b) +
    (filter.isAbsent() ? "" : ":" + filter.toString()) +
    (parms.isAbsent() ? "" : ":" + parms.toString())
  );
}
function scan(d, owner, resources) {
  const c = owner.hasStream() ? null : owner.lookup("Contents"),
    parts = owner.hasStream()
      ? [owner]
      : c.holdsList()
        ? Array.from({ length: c.length }, (_, i) => c.lookup(i))
        : [c];
  let key;
  try {
    key = parts.map(fingerprint).join("|");
  } catch {
    key = null;
  }
  let entry = key === null ? undefined : scans.get(key);
  if (entry) {
    scans.delete(key);
    scans.set(key, entry);
    return entry;
  }
  const s = owner.hasStream()
    ? content(owner)
    : c.holdsList()
      ? parts.map(content).join("\n")
      : content(c);
  const marks = [],
    painted = [];
  let inline = false;
  for (const op of operators(s, d, resources, true))
    if (op.op === "BDC") marks.push(op.args);
    else if (op.op === "Do") painted.push(op.args[0]?.value);
    else if (op.op === "BI") inline = true;
  entry = { marks, painted };
  // Finding the end of an inline image may consult the resources (colour
  // space, filter): only scans without inline images depend on bytes alone.
  if (key !== null && !inline) {
    scans.set(key, entry);
    if (scans.size > SCAN_LIMIT) scans.delete(scans.keys().next().value);
  }
  return entry;
}
function mcids(d, marks, res) {
  const out = [];
  for (const args of marks) {
    const p = properties({ args }, res, d);
    if (p?.lookup && p.lookup("MCID").holdsNumber()) out.push(p.lookup("MCID").numberValue());
  }
  return [...new Set(out)];
}
export function markedIDs(d, owner, res = owner.inherited("Resources")) {
  return mcids(d, scan(d, owner, res).marks, res);
}
/** Re-home marked content when its ORIGINAL bytes are isolated in a Form.
 * /Pg, /Stm, /MCID and ParentTree are updated together; logical reading order,
 * roles, RoleMap, namespaces, language, Alt, ActualText and attributes remain.
 * Plans are committed only after the actual page install, never during tracing.
 */
export class TagRelocator {
  constructor(page) {
    this.page = page.rootPage || page;
    this.d = page._doc;
    this.pageRef = this.page.getObject();
    this.tree = parentTree(this.d);
    this.moves = new Map();
    this.additions = new Map();
    this.page.tagPlans ||= [];
    for (const plan of this.page.tagPlans)
      for (const [k, v] of plan.additions) this.tree.set(k, v);
    this.page.tagNext = Math.max(
      this.page.tagNext || 0,
      Math.max(-1, ...this.tree.keys()) + 1,
    );
    this.page.tagPlans.push(this);
    this.committed = false;
  }
  register(source, target) {
    const parent = source.lookup("StructParents");
    if (!parent.holdsNumber()) return;
    const parents = this.tree.get(parent.numberValue());
    if (!parents?.holdsList()) return;
    const ids = markedIDs(this.d, target).filter(
      (id) => !parents.lookup(id).isAbsent(),
    );
    if (!ids.length) return;
    this.d._needsCanonicalSave = true;
    const targetKey = this.page.tagNext++,
      refs = [];
    target.assign("StructParents", targetKey);
    for (const id of ids) {
      while (refs.length <= id) refs.push(null);
      const elem = parents.lookup(id);
      refs[id] = elem;
      const k = key(source) + ":" + id;
      if (!this.moves.has(k))
        this.moves.set(k, {
          source,
          id,
          elem,
          parent: parent.numberValue(),
          targets: [],
        });
      this.moves.get(k).targets.push(
        this.d._toPDFObject({
          Type: "MCR",
          Pg: this.pageRef,
          Stm: target,
          MCID: id,
        }),
      );
    }
    this.additions.set(targetKey, array(this.d, refs));
  }
  commit() {
    if (this.committed || !this.moves.size) return;
    this.committed = true;
    this.tree = parentTree(this.d);
    const d = this.d,
      used = new Set(),
      pageIds = new Map();
    // Resource reachability, not current OCG visibility: hidden tagged artwork
    // still owns its structure. Follow invoked Forms rather than stale resource entries.
    function visit(owner, res, seen = new Set()) {
      const k = key(owner);
      if (seen.has(k)) return;
      seen.add(k);
      used.add(k);
      const c = owner.lookup("Contents"),
        s = owner.hasStream()
          ? content(owner)
          : c.holdsList()
            ? Array.from({ length: c.length }, (_, i) =>
                content(c.lookup(i)),
              ).join("\n")
            : content(c);
      for (const op of operators(s, d, res, true))
        if (op.op === "Do") {
          const f = res.lookup("XObject", op.args[0]?.value);
          if (f.lookup("Subtype").nameValue() === "Form")
            visit(
              f,
              f.lookup("Resources").isAbsent() ? res : f.lookup("Resources"),
              seen,
            );
        }
      // Tagged Forms can also be reached through soft masks and patterns.
      res.lookup("ExtGState").eachEntry((g) => {
        const f = g.lookup("SMask", "G");
        if (f.hasStream()) visit(f, f.lookup("Resources"), seen);
      });
      res.lookup("Pattern").eachEntry((f) => {
        if (f.hasStream()) visit(f, f.lookup("Resources"), seen);
      });
    }
    for (let i = 0; i < d.pageCount(); i++) {
      const p = d.pageRef(i);
      pageIds.set(key(p), new Set(markedIDs(d, p)));
      visit(p, p.inherited("Resources"));
    }
    for (const m of this.moves.values()) {
      const isPage = m.source.lookup("Type").nameValue() === "Page";
      const keep = isPage
        ? pageIds.get(key(m.source))?.has(m.id)
        : used.has(key(m.source));
      const inheritedPage = m.elem.lookup("Pg");
      function rewrite(k) {
        if (k.holdsList())
          return array(
            d,
            Array.from({ length: k.length }, (_, i) =>
              rewrite(k.lookup(i)),
            ).flat(),
          );
        let match =
          k.holdsNumber() &&
          isPage &&
          k.numberValue() === m.id &&
          (inheritedPage.isAbsent() || same(inheritedPage, m.source));
        if (
          k.holdsDictionary() &&
          k.lookup("MCID").holdsNumber() &&
          k.lookup("MCID").numberValue() === m.id
        ) {
          const stm = k.lookup("Stm");
          match = isPage
            ? stm.isAbsent() &&
              (k.lookup("Pg").isAbsent()
                ? same(inheritedPage, m.source)
                : same(k.lookup("Pg"), m.source))
            : same(stm, m.source);
        }
        return match ? [...(keep ? [k] : []), ...m.targets] : k;
      }
      const old = m.elem.lookup("K"),
        next = rewrite(old);
      m.elem.assign("K", Array.isArray(next) ? array(d, next) : next);
      if (!keep) {
        const values = this.tree.get(m.parent);
        if (values?.holdsList()) values.assign(m.id, null);
      }
    }
    for (const [n, a] of this.additions) this.tree.set(n, a);
    writeParentTree(d, this.tree);
  }
}
export function structureModel(d) {
  const root = d.getTrailer().lookup("Root", "StructTreeRoot"),
    seen = new Set();
  if (root.isAbsent())
    return {
      tagged: false,
      language: d.getTrailer().lookup("Root", "Lang").stringValue(),
      children: [],
    };
  const visit = (node) => {
    if (node.holdsList())
      return Array.from({ length: node.length }, (_, i) =>
        visit(node.lookup(i)),
      ).flat();
    if (!node.holdsDictionary() || node.lookup("S").isAbsent() || seen.has(key(node)))
      return [];
    seen.add(key(node));
    return [
      {
        id: node.objectNumber(),
        role: node.lookup("S").nameValue(),
        alt: node.lookup("Alt").stringValue(),
        actualText: node.lookup("ActualText").stringValue(),
        language: node.lookup("Lang").stringValue(),
        children: visit(node.lookup("K")),
      },
    ];
  };
  return {
    tagged: !root.isAbsent(),
    language: d.getTrailer().lookup("Root", "Lang").stringValue(),
    children: visit(root.lookup("K")),
  };
}
export function changeStructure(d, operation) {
  const root = d.getTrailer().lookup("Root", "StructTreeRoot");
  if (root.isAbsent())
    throw new Error("The document has no structure tree yet; tag an object first");
  const node = d.newIndirect(operation.id);
  if (node.lookup("S").isAbsent()) throw new Error("The structure element does not exist");
  if (operation.role !== undefined) {
    if (!/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(operation.role))
      throw new Error("Invalid structure role");
    node.assign("S", d.newName(operation.role));
  }
  for (const [property, field] of [
    ["Alt", "alt"],
    ["Lang", "language"],
    ["ActualText", "actualText"],
  ])
    if (operation[field] !== undefined)
      node.assign(property, d.newString(operation[field]));
  if (operation.direction) {
    const parent = node.lookup("P"),
      kids = parent.lookup("K");
    if (kids.holdsList()) {
      const values = Array.from({ length: kids.length }, (_, i) => kids.lookup(i));
      const at = values.findIndex((v) => same(v, node)),
        dest = Math.max(
          0,
          Math.min(
            values.length - 1,
            at + (operation.direction === "up" ? -1 : 1),
          ),
        );
      if (at >= 0) {
        values.splice(at, 1);
        values.splice(dest, 0, node);
        parent.assign("K", array(d, values));
      }
    }
  }
}

export function reconcileStructure(d) {
  const root = d.getTrailer().lookup("Root", "StructTreeRoot");
  if (root.isAbsent()) return;
  const scopes = new Map(),
    annotations = new Set();
  // MCIDs in a Form without StructParents belong to the page that draws it (ISO 32000-1 14.7.4.3), so they are recorded in
  // the page's range too. They used to be recorded only under the Form, and the Spans on the page were removed in bulk as "content gone".
  const visit = (owner, resources, seen = new Set(), inherit = null) => {
    const k = key(owner);
    if (seen.has(k)) return;
    seen.add(k);
    // One scan per scope gives both its marked-content ids and its XObjects.
    const { marks, painted } = scan(d, owner, resources);
    const ids = mcids(d, marks, resources);
    scopes.set(k, { owner, ids: new Set(ids) });
    if (inherit) for (const id of ids) inherit.ids.add(id);
    const scope = owner.lookup("StructParents").holdsNumber() || !inherit ? scopes.get(k) : inherit;
    annotations.add(k);
    for (const name of painted) {
      const f = resources.lookup("XObject", name);
      annotations.add(key(f));
      if (f.lookup("Subtype").nameValue() === "Form")
        visit(
          f,
          f.lookup("Resources").isAbsent() ? resources : f.lookup("Resources"),
          seen,
          f.lookup("StructParents").holdsNumber() ? null : scope,
        );
    }
    resources.lookup("ExtGState").eachEntry((gs) => {
      const f = gs.lookup("SMask", "G");
      if (f.hasStream()) visit(f, f.lookup("Resources"), seen);
    });
    resources.lookup("Pattern").eachEntry((f) => {
      if (f.hasStream()) visit(f, f.lookup("Resources"), seen);
    });
  };
  for (let n = 0; n < d.pageCount(); n++) {
    const p = d.pageRef(n);
    visit(p, p.inherited("Resources"));
    p.lookup("Annots").eachEntry((a) => annotations.add(key(a)));
  }
  const seen = new Set();
  function repair(k, inheritedPage) {
    if (k.holdsList())
      return array(
        d,
        Array.from({ length: k.length }, (_, i) =>
          repair(k.lookup(i), inheritedPage),
        ).filter((x) => x !== null),
      );
    if (k.holdsNumber())
      return scopes.get(key(inheritedPage))?.ids.has(k.numberValue()) ? k : null;
    if (!k.holdsDictionary()) return k;
    if (!k.lookup("S").isAbsent()) {
      if (seen.has(key(k))) return k;
      seen.add(key(k));
      const p = k.lookup("Pg").isAbsent() ? inheritedPage : k.lookup("Pg"),
        next = repair(k.lookup("K"), p);
      if (next === null) k.assign("K", []);
      else k.assign("K", next);
      return k;
    }
    if (k.lookup("Type").nameValue() === "OBJR")
      return annotations.has(key(k.lookup("Obj"))) ? k : null;
    if (k.lookup("MCID").holdsNumber()) {
      const stm = k.lookup("Stm"),
        p = k.lookup("Pg").isAbsent() ? inheritedPage : k.lookup("Pg"),
        scope = stm.isAbsent() ? p : stm;
      return scopes.get(key(scope))?.ids.has(k.lookup("MCID").numberValue())
        ? k
        : null;
    }
    return k;
  }
  root.assign("K", repair(root.lookup("K"), d.newNull()) || []);
  const tree = parentTree(d),
    live = new Map();
  for (const { owner, ids } of scopes.values())
    if (owner.lookup("StructParents").holdsNumber())
      live.set(owner.lookup("StructParents").numberValue(), ids);
  for (const [n, value] of tree)
    if (value.holdsList()) {
      const ids = live.get(n);
      if (!ids) {
        tree.delete(n);
        continue;
      }
      for (let i = 0; i < value.length; i++)
        if (!ids.has(i)) value.assign(i, null);
    }
  writeParentTree(d, tree);
}
export function attachObjectTag(
  page,
  form,
  { role = "Figure", alt = "", language = "", actualText } = {},
) {
  const d = page._doc,
    catalog = d.getTrailer().lookup("Root");
  let root = catalog.lookup("StructTreeRoot");
  if (root.isAbsent()) {
    root = d.addObject({
      Type: "StructTreeRoot",
      K: [],
      ParentTree: { Nums: [] },
      ParentTreeNextKey: 0,
    });
    catalog.assign("StructTreeRoot", root);
    catalog.assign("MarkInfo", { Marked: true });
  }
  if (!/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(role)) throw new Error("Invalid structure role");
  const tree = parentTree(d),
    number = Math.max(-1, ...tree.keys()) + 1;
  const pageRef = (page.rootPage || page).getObject();
  const node = d.addObject({
    Type: "StructElem",
    S: role,
    P: root,
    Pg: pageRef,
    K: { Type: "MCR", Pg: pageRef, Stm: form, MCID: 0 },
  });
  if (alt) node.assign("Alt", d.newString(alt));
  if (language) node.assign("Lang", d.newString(language));
  if (actualText !== undefined) node.assign("ActualText", d.newString(actualText));
  const kids = root.lookup("K"),
    entries = kids.holdsList()
      ? Array.from({ length: kids.length }, (_, i) => kids.lookup(i))
      : kids.isAbsent()
        ? []
        : [kids];
  root.assign("K", array(d, [...entries, node]));
  form.assign("StructParents", number);
  tree.set(number, array(d, [node]));
  const s = content(form);
  form.replaceDecoded(bytes(`/${role} << /MCID 0 >> BDC\n` + s + "\nEMC"));
  writeParentTree(d, tree);
  return node.objectNumber();
}
export function replaceTaggedAnnotation(d, previous, next) {
  if (!previous?.lookup("StructParent").holdsNumber()) return;
  const element = parentTree(d).get(previous.lookup("StructParent").numberValue());
  if (!element) return;
  const visit = (k) => {
    if (k.holdsList()) k.eachEntry(visit);
    else if (
      k.holdsDictionary() &&
      k.lookup("Type").nameValue() === "OBJR" &&
      same(k.lookup("Obj"), previous)
    )
      k.assign("Obj", next);
  };
  visit(element.lookup("K"));
}

/* ------------------------------------------------------------------ */
/* Keeping the structure tree consistent when editing text                    */
/* An edited paragraph is written as a new Form (writeParagraph in core.mjs). In documents with a structure tree: */
/*  - the new Form has its own StructParents, and its content is wrapped in `/<role> <</MCID 0>> BDC ... EMC`; */
/*    an MCR {Pg, Stm: Form, MCID 0} is attached to the original structure element (at the original content's position), */
/*    and the element's Alt / ActualText / Lang / attributes stay as they are (an ActualText equal to the old text */
/*    is replaced with the new text, so screen readers do not read the old text); */
/*  - text that was an Artifact (headers, footers and the like) gets its new content wrapped as an Artifact too; */
/*  - new paragraphs and previously untagged text: a new P after the last block-level element of the page (same parent). */
/*  - a paragraph that spanned several structure elements (one P per line, inline Spans): the content goes to the first */
/*    (except link, annotation and label elements), and the other emptied elements are removed after reconcileStructure. */
/* ------------------------------------------------------------------ */
const INLINE_ROLES = new Set([
  "Span", "Link", "Lbl", "Quote", "Code", "Em", "Strong", "Reference", "Note", "Annot",
  "Sub", "BibEntry", "Ruby", "RB", "RT", "RP", "Warichu", "WT", "WP", "Formula",
]);
const CONTAINER_PARTS = new Set(["TD", "TH", "TR", "THead", "TBody", "TFoot", "LI", "LBody", "TOCI", "Caption"]);
const NOT_TARGET = new Set(["Link", "Annot", "Reference", "Note", "Lbl"]);
const kidsOf = (k) =>
  k.holdsList() ? Array.from({ length: k.length }, (_, i) => k.lookup(i)) : k.isAbsent() ? [] : [k];
function isArtifactUnit(d, form) {
  const res = form.lookup("Resources");
  try {
    for (const op of operators(content(form), d, res, true))
      if ((op.op === "BMC" || op.op === "BDC") && op.args[0]?.value === "Artifact") return true;
  } catch {
    return false;
  }
  return false;
}
/** The page's last block-level element in the structure tree (in structure tree order): the new P goes after it, under the same parent. */
function pageAnchor(d, pageRef) {
  const root = d.getTrailer().lookup("Root", "StructTreeRoot");
  const seen = new Set();
  let last = null;
  const onPage = (k, pg) => {
    if (k.holdsNumber()) return !pg.isAbsent() && same(pg, pageRef);
    if (k.holdsDictionary() && k.lookup("S").isAbsent()) {
      const p = k.lookup("Pg").isAbsent() ? pg : k.lookup("Pg");
      return (k.lookup("MCID").holdsNumber() || k.lookup("Type").nameValue() === "OBJR") && !p.isAbsent() && same(p, pageRef);
    }
    return false;
  };
  const visit = (node, pg) => {
    if (!node.holdsDictionary() || node.lookup("S").isAbsent() || seen.has(key(node))) return;
    seen.add(key(node));
    const p = node.lookup("Pg").isAbsent() ? pg : node.lookup("Pg");
    const kids = kidsOf(node.lookup("K"));
    if (kids.some((k) => onPage(k, p))) last = node;
    for (const k of kids) visit(k, p);
  };
  for (const k of kidsOf(root.lookup("K"))) visit(k, d.newNull());
  if (!last) {
    // The page has no structure content yet: put it into the top-level Document (when there is exactly one), otherwise directly under the root
    const top = kidsOf(root.lookup("K")).filter((k) => k.holdsDictionary() && !k.lookup("S").isAbsent());
    return { parent: top.length === 1 && top[0].lookup("S").nameValue() === "Document" ? top[0] : root, after: null };
  }
  let e = last;
  // Inline elements and the inner elements of tables, lists and tables of contents walk up to a block-level element (a new P cannot go inside TR or L)
  while (
    (INLINE_ROLES.has(e.lookup("S").nameValue()) || CONTAINER_PARTS.has(e.lookup("S").nameValue())) &&
    e.lookup("P").holdsDictionary() &&
    !e.lookup("P").lookup("S").isAbsent()
  )
    e = e.lookup("P");
  const parent = e.lookup("P");
  return { parent: parent.holdsDictionary() ? parent : root, after: e };
}
/**
 * Before editing (before deleting text), works out which structure element the new text belongs to.
 * sources: unit Forms with StructParents (captureTextOrder().tagSources, the marked content holding the original text);
 * units: unit Forms holding the original text (to tell whether it is an Artifact). No structure tree -> null.
 */
export function textTagTarget(page, sources = [], units = [], oldText = "") {
  const d = page._doc,
    root = d.getTrailer().lookup("Root", "StructTreeRoot");
  if (root.isAbsent()) return null;
  const tree = parentTree(d),
    elems = [],
    anchors = [];
  for (const f of sources) {
    const sp = f.lookup("StructParents");
    if (!sp.holdsNumber()) continue;
    const arr = tree.get(sp.numberValue());
    if (!arr?.holdsList()) continue;
    for (const id of markedIDs(d, f)) {
      const e = arr.lookup(id);
      if (!e?.holdsDictionary() || e.lookup("S").isAbsent()) continue;
      anchors.push({ elem: e, stm: f, mcid: id });
      if (!elems.some((x) => same(x, e))) elems.push(e);
    }
  }
  if (elems.length) {
    let target = elems.find((e) => !NOT_TARGET.has(e.lookup("S").nameValue()));
    if (!target) {
      const p = elems[0].lookup("P");
      target = p.holdsDictionary() && !p.lookup("S").isAbsent() ? p : elems[0];
    }
    return {
      elem: target,
      anchors: anchors.filter((a) => same(a.elem, target)),
      emptied: elems.filter((e) => !same(e, target)),
      oldText,
    };
  }
  if (units.length && units.every((u) => isArtifactUnit(d, u))) return { artifact: true };
  const pageRef = (page.rootPage || page).getObject();
  return { create: true, ...pageAnchor(d, pageRef) };
}
const normText = (s) => (s || "").replace(/\s+/g, "");
/** Attaches a newly written paragraph Form to the structure tree (see the notes above). Returns true = tagged. */
export function tagTextForm(page, form, tag, newText = "") {
  if (!tag) return false;
  const d = page._doc,
    root = d.getTrailer().lookup("Root", "StructTreeRoot");
  if (root.isAbsent()) return false;
  const s = content(form);
  if (tag.artifact) {
    form.replaceDecoded(bytes("/Artifact BMC\n" + s + "\nEMC"));
    return true;
  }
  const pageRef = (page.rootPage || page).getObject();
  let elem = tag.elem;
  if (!elem || tag.create) {
    const parent = tag.parent && tag.parent.holdsDictionary() ? tag.parent : root;
    elem = d.addObject({ Type: "StructElem", S: "P", P: parent, Pg: pageRef, K: [] });
    const kids = kidsOf(parent.lookup("K"));
    const at = tag.after ? kids.findIndex((k) => same(k, tag.after)) : -1;
    kids.splice(at >= 0 ? at + 1 : kids.length, 0, elem);
    parent.assign("K", array(d, kids));
    tag.elem = elem;
    tag.create = false;
  }
  const tree = parentTree(d);
  const number = Math.max(-1, ...tree.keys(), root.lookup("ParentTreeNextKey").numberValue() - 1) + 1;
  const role = /^[A-Za-z][A-Za-z0-9]*$/.test(elem.lookup("S").nameValue()) ? elem.lookup("S").nameValue() : "P";
  form.replaceDecoded(bytes(`/${role} << /MCID 0 >> BDC\n` + s + "\nEMC"));
  form.assign("StructParents", number);
  tree.set(number, array(d, [elem]));
  const mcr = d.newDictionary();
  mcr.assign("Type", d.newName("MCR"));
  mcr.assign("Pg", pageRef);
  mcr.assign("Stm", form);
  mcr.assign("MCID", 0);
  // Placed at the position of the original content (the first replaced marked content), keeping the reading order inside the element
  const kids = kidsOf(elem.lookup("K"));
  let at = kids.length;
  for (const a of tag.anchors || []) {
    const i = kids.findIndex(
      (k) =>
        k.holdsDictionary() &&
        k.lookup("MCID").holdsNumber() &&
        k.lookup("MCID").numberValue() === a.mcid &&
        !k.lookup("Stm").isAbsent() &&
        same(k.lookup("Stm"), a.stm),
    );
    if (i >= 0) {
      at = Math.min(at, i);
    }
  }
  kids.splice(at, 0, mcr);
  elem.assign("K", array(d, kids));
  writeParentTree(d, tree);
  const actual = elem.lookup("ActualText");
  if (!actual.isAbsent() && tag.oldText && normText(actual.stringValue()) === normText(tag.oldText))
    elem.assign("ActualText", d.newString(newText));
  return true;
}
/** After reconcileStructure: structure elements emptied by this edit are removed from their parents (no empty Span / P is left). */
export function pruneEmptied(d, tags) {
  for (const tag of tags || [])
    for (const e of tag?.emptied || []) {
      const k = e.lookup("K");
      if (!(k.isAbsent() || (k.holdsList() && k.length === 0))) continue;
      const parent = e.lookup("P");
      if (!parent.holdsDictionary()) continue;
      const kids = kidsOf(parent.lookup("K")).filter((x) => !same(x, e));
      parent.assign("K", array(d, kids));
    }
}
