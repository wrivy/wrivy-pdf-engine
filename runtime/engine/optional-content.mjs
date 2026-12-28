// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { binary, bytes, operators, operandObject } from "./content-tokens.mjs";
const list = (o) =>
  o.holdsList()
    ? Array.from({ length: o.length }, (_, i) => o.lookup(i))
    : o.isAbsent()
      ? []
      : [o];
const id = (o) => (o.isReference() ? o.objectNumber() : 0);
const copy = (d, o) => {
  const n = d.newDictionary();
  o.eachEntry((v, k) => n.assign(k, v));
  return n;
};
const arr = (d, items) => {
  const a = d.newArray();
  items.forEach((v) => a.appendItem(v));
  return a;
};
const reset = (a, values) => {
  for (let i = a.length - 1; i >= 0; i--) a.removeEntry(i);
  for (const v of values) a.appendItem(v);
};
const read = (o) => {
  const b = o.decodedBytes();
  return binary(b.asUint8Array());
};
function catalog(d, create = false) {
  const root = d.getTrailer().lookup("Root");
  let oc = root.lookup("OCProperties");
  if (oc.isAbsent() && create) {
    oc = d.newDictionary();
    oc.assign("OCGs", []);
    oc.assign("D", {
      Name: d.newString("Default"),
      BaseState: "ON",
      Order: [],
      ON: [],
      OFF: [],
    });
    root.assign("OCProperties", oc);
  }
  return oc;
}
function cloneConfig(d, o) {
  if (o.lookup("Type").nameValue() === "OCG") return o;
  if (o.holdsList())
    return arr(
      d,
      list(o).map((v) => cloneConfig(d, v)),
    );
  if (o.holdsDictionary()) {
    const n = d.newDictionary();
    o.eachEntry((v, k) => n.assign(k, cloneConfig(d, v)));
    return n;
  }
  return o;
}
function configs(oc) {
  return [oc.lookup("D"), ...list(oc.lookup("Configs"))];
}
function includes(a, ref) {
  return list(a).some((v) => id(v) === id(ref));
}
function visible(config, ref) {
  if (includes(config.lookup("OFF"), ref)) return false;
  if (includes(config.lookup("ON"), ref)) return true;
  return config.lookup("BaseState").nameValue() !== "OFF";
}
function setVisible(d, config, ref, on) {
  for (const [k, add] of [
    ["ON", on],
    ["OFF", !on],
  ]) {
    const next = list(config.lookup(k)).filter((v) => id(v) !== id(ref));
    if (add) next.push(ref);
    config.assign(k, arr(d, next));
  }
}
function usage(d, layer, category, value) {
  const u = copy(d, layer.lookup("Usage")),
    c = copy(d, u.lookup(category));
  c.assign(category + "State", value ? "ON" : "OFF");
  u.assign(category, c);
  layer.assign("Usage", u);
}
function orderModel(order, known, seen = new Set(), path = "") {
  const out = [];
  for (let i = 0; i < order.length; i++) {
    const item = order.lookup(i),
      p = path + "/" + i;
    if (item.holdsList()) {
      if (item.lookup(0).holdsString())
        out.push({
          folder: p,
          name: item.lookup(0).stringValue(),
          children: orderModel(item, known, seen, p),
        });
      else if (out.length)
        out.at(-1).children.push(...orderModel(item, known, seen, p));
      else out.push(...orderModel(item, known, seen, p));
    } else if (known.has(id(item)) && !seen.has(id(item))) {
      seen.add(id(item));
      out.push({ id: id(item), children: [] });
    }
  }
  return out;
}
export function layerModel(d) {
  const oc = catalog(d);
  if (oc.isAbsent()) return { layers: [], order: [], name: "", configs: [] };
  const config = oc.lookup("D").isAbsent() ? d.newDictionary() : oc.lookup("D"),
    // Some producers list the same OCG twice in /OCGs; it is one layer.
    all = list(oc.lookup("OCGs")).filter(
      (ref, i, refs) => refs.findIndex((r) => id(r) === id(ref)) === i,
    ),
    known = new Set(all.map(id));
  const layers = all.map((ref) => ({
    id: id(ref),
    name: ref.lookup("Name").stringValue(),
    visible: visible(config, ref),
    locked: includes(config.lookup("Locked"), ref),
    print: ref.lookup("Usage", "Print", "PrintState").nameValue() !== "OFF",
    export: ref.lookup("Usage", "Export", "ExportState").nameValue() !== "OFF",
    intent: list(ref.lookup("Intent")).map((v) => v.nameValue()),
    radio: list(config.lookup("RBGroups")).findIndex((g) => includes(g, ref)),
  }));
  const seen = new Set(),
    order = orderModel(config.lookup("Order"), known, seen);
  for (const ref of all)
    if (!seen.has(id(ref))) order.push({ id: id(ref), children: [] });
  return {
    layers,
    order,
    name: config.lookup("Name").stringValue(),
    configs: list(oc.lookup("Configs")).map((c, i) => ({
      id: i,
      name: c.lookup("Name").stringValue(),
    })),
  };
}
function findOrder(order, reference) {
  for (let i = 0; i < order.length; i++) {
    const item = order.lookup(i);
    if (item.holdsList()) {
      const found = findOrder(item, reference);
      if (found) return found;
    } else if (id(item) === reference) return { array: order, index: i };
  }
  return null;
}
function folderAt(order, path) {
  const indices = String(path).split("/").filter(Boolean).map(Number);
  if (!indices.length || indices.some((n) => !Number.isInteger(n) || n < 0))
    throw new Error("Invalid layer folder path");
  let parent = order;
  for (const n of indices.slice(0, -1)) {
    parent = parent.lookup(n);
    if (!parent.holdsList()) throw new Error("The layer folder changed");
  }
  const index = indices.at(-1),
    node = parent.lookup(index);
  if (!node.holdsList() || !node.lookup(0).holdsString())
    throw new Error("The layer folder changed");
  return { parent, index, node };
}
function hasArray(array, target) {
  if (array.identityKey === target.identityKey) return true;
  return list(array).some((v) => v.holdsList() && hasArray(v, target));
}
function automate(d, config, layer, event, category) {
  const entries = list(config.lookup("AS"));
  let setting = entries.find(
    (s) =>
      s.lookup("Event").nameValue() === event &&
      list(s.lookup("Category")).some((c) => c.nameValue() === category),
  );
  if (!setting) {
    setting = d._toPDFObject({
      Event: event,
      Category: [category],
      OCGs: [layer],
    });
    entries.push(setting);
  } else if (!includes(setting.lookup("OCGs"), layer))
    setting.assign("OCGs", arr(d, [...list(setting.lookup("OCGs")), layer]));
  config.assign("AS", arr(d, entries));
}
function removeFromOrder(d, order, reference) {
  const values = [];
  for (let i = 0; i < order.length; i++) {
    const v = order.lookup(i);
    if (v.holdsList()) values.push(removeFromOrder(d, v, reference));
    else if (id(v) !== reference) values.push(v);
  }
  return arr(d, values);
}
/** Remove only this layer's membership constraint. Other groups in an OCMD/VE
 * retain their own conditions; contents themselves are never rasterised/deleted. */
function removeMembership(d, oc, reference, seen = new Set()) {
  if (oc.isAbsent()) return null;
  if (id(oc) === reference) return null;
  if (oc.lookup("Type").nameValue() !== "OCMD") return oc;
  const k = id(oc) || oc.identityKey;
  if (seen.has(k)) return oc;
  seen.add(k);
  function expression(e) {
    if (id(e) === reference) return null;
    if (!e.holdsList()) return e;
    const op = e.lookup(0).nameValue(),
      rest = list(e).slice(1).map(expression).filter(Boolean);
    if (!rest.length) return null;
    if (op !== "Not" && rest.length === 1) return rest[0];
    return arr(d, [op, ...rest]);
  }
  const ve = oc.lookup("VE"),
    groups = list(oc.lookup("OCGs")).filter((r) => id(r) !== reference);
  if (!ve.isAbsent()) {
    const next = expression(ve);
    if (!next) return null;
    if (!next.holdsList()) return next;
    oc.assign("VE", next);
  } else if (!groups.length) return null;
  oc.assign("OCGs", arr(d, groups));
  return oc;
}
function detachContent(d, reference) {
  function rewrite(source, res) {
    const edits = [];
    for (const op of operators(source, d, res, true))
      if (op.op === "BDC" && op.args[0]?.value === "OC") {
        const p = op.args[1],
          old =
            p?.type === "name"
              ? res.lookup("Properties", p.value)
              : operandObject(d, p);
        const next = removeMembership(d, old, reference);
        if (!next) edits.push({ ...op, text: "/Artifact BMC" });
        else if (next !== old) {
          const name = "WrivyMembership" + crypto.randomUUID().replace(/-/g, "");
          res.lookup("Properties").assign(name, next);
          edits.push({ ...op, text: `/OC /${name} BDC` });
        }
      }
    let out = "",
      at = 0;
    for (const e of edits) {
      out += source.slice(at, e.start) + e.text;
      at = e.end;
    }
    return out + source.slice(at);
  }
  function resources(original, ancestors = new Set()) {
    const res = copy(d, original),
      props = copy(d, res.lookup("Properties")),
      xs = copy(d, res.lookup("XObject"));
    res.assign("Properties", props);
    res.assign("XObject", xs);
    xs.eachEntry((form, name) => {
      if (form.lookup("Subtype").nameValue() !== "Form") return;
      const key = id(form) || form.identityKey;
      if (ancestors.has(key)) return;
      // Own resources make shared Form processing context-independent.
      const own = form.lookup("Resources"),
        nextRes = resources(
          own.isAbsent() ? res : own,
          new Set([...ancestors, key]),
        );
      const text = rewrite(read(form), nextRes),
        fields = copy(d, form);
      for (const k of ["Length", "Filter", "DecodeParms"]) fields.removeEntry(k);
      const nextOC = removeMembership(d, fields.lookup("OC"), reference);
      if (nextOC) fields.assign("OC", nextOC);
      else fields.removeEntry("OC");
      fields.assign("Resources", nextRes);
      // Keep stream identity for tagged Forms. Shared own-resource Forms have
      // identical membership semantics at all invocations.
      if (!own.isAbsent()) {
        form.assign("Resources", nextRes);
        if (nextOC) form.assign("OC", nextOC);
        else form.removeEntry("OC");
        form.replaceDecoded(bytes(text));
        xs.assign(name, form);
      } else {
        const clone = d.addStream(bytes(text), fields);
        xs.assign(name, clone);
      }
    });
    return res;
  }
  for (let n = 0; n < d.pageCount(); n++) {
    const page = d.pageRef(n),
      res = resources(page.inherited("Resources"));
    const source = list(page.lookup("Contents")).map(read).join("\n");
    page.assign("Contents", d.addStream(bytes(rewrite(source, res)), {}));
    page.assign("Resources", res);
    page.lookup("Annots").eachEntry((a) => {
      const next = removeMembership(d, a.lookup("OC"), reference);
      if (next) a.assign("OC", next);
      else a.removeEntry("OC");
    });
  }
}
export function changeLayers(d, op) {
  const oc = catalog(d, true),
    config = oc.lookup("D"),
    all = list(oc.lookup("OCGs"));
  const ref = all.find((r) => id(r) === op.id);
  const name = () => {
    const n = String(op.name || "").trim();
    if (!n) throw new Error("Layer and configuration names must not be empty");
    return d.newString(n);
  };
  if (op.type === "create") {
    const layer = d.addObject({ Type: "OCG", Name: name(), Intent: "View" });
    oc.assign("OCGs", arr(d, [...all, layer]));
    if (config.lookup("Order").isAbsent()) config.assign("Order", all);
    config.lookup("Order").appendItem(layer);
    setVisible(d, config, layer, true);
    return id(layer);
  }
  if (op.type === "saveConfig") {
    const saved = cloneConfig(d, config);
    saved.assign("Name", name());
    oc.assign("Configs", arr(d, [...list(oc.lookup("Configs")), d.addObject(saved)]));
    return;
  }
  if (op.type === "selectConfig" || op.type === "deleteConfig") {
    const cs = list(oc.lookup("Configs"));
    if (!Number.isInteger(op.index) || !cs[op.index])
      throw new Error("The configuration does not exist");
    if (op.type === "selectConfig") oc.assign("D", cloneConfig(d, cs[op.index]));
    else {
      cs.splice(op.index, 1);
      oc.assign("Configs", arr(d, cs));
    }
    return;
  }
  if (config.lookup("Order").isAbsent()) config.assign("Order", arr(d, all));
  if (op.type === "folder") {
    const folder = arr(d, [name()]);
    config.lookup("Order").appendItem(folder);
    return;
  }
  if (op.type === "renameFolder" || op.type === "deleteFolder") {
    const found = folderAt(config.lookup("Order"), op.folder);
    if (op.type === "renameFolder") found.node.assign(0, name());
    else {
      const a = list(found.parent);
      a.splice(found.index, 1, ...list(found.node).slice(1));
      reset(found.parent, a);
    }
    return;
  }
  if (!ref) throw new Error("The layer does not exist");
  if (op.type === "rename") ref.assign("Name", name());
  else if (op.type === "visibility") {
    if (includes(config.lookup("Locked"), ref))
      throw new Error("Unlock the layer visibility first");
    setVisible(d, config, ref, !!op.visible);
    usage(d, ref, "View", !!op.visible);
    if (op.visible)
      for (const group of list(config.lookup("RBGroups")))
        if (includes(group, ref))
          for (const other of list(group))
            if (id(other) !== id(ref)) {
              setVisible(d, config, other, false);
              usage(d, other, "View", false);
            }
  } else if (op.type === "lock") {
    const a = list(config.lookup("Locked")).filter((r) => id(r) !== id(ref));
    if (op.locked) a.push(ref);
    config.assign("Locked", arr(d, a));
  } else if (op.type === "usage") {
    if (op.print !== undefined) {
      usage(d, ref, "Print", !!op.print);
      for (const c of configs(oc)) automate(d, c, ref, "Print", "Print");
    }
    if (op.export !== undefined) {
      usage(d, ref, "Export", !!op.export);
      for (const c of configs(oc)) automate(d, c, ref, "Export", "Export");
    }
  } else if (op.type === "radio") {
    const groups = list(config.lookup("RBGroups")).map((g) =>
      list(g).filter((r) => id(r) !== id(ref)),
    );
    if (Number.isInteger(op.group) && op.group >= 0) {
      while (groups.length <= op.group) groups.push([]);
      groups[op.group].push(ref);
    }
    config.assign(
      "RBGroups",
      arr(
        d,
        groups.map((g) => arr(d, g)),
      ),
    );
  } else if (op.type === "move") {
    let order = config.lookup("Order");
    if (order.isAbsent()) {
      order = arr(d, all);
      config.assign("Order", order);
    }
    const found = findOrder(order, id(ref));
    if (!found) throw new Error("The layer is not in the current configuration order");
    const values = list(found.array),
      block = [values[found.index]];
    if (
      values[found.index + 1]?.holdsList() &&
      !values[found.index + 1].lookup(0).holdsString()
    )
      block.push(values[found.index + 1]);
    const folder =
      typeof op.parent === "string" && op.parent.startsWith("folder:")
        ? folderAt(order, op.parent.slice(7)).node
        : null;
    if (
      op.parent === op.id ||
      (typeof op.parent === "number" && findOrder(arr(d, block), op.parent)) ||
      (folder && block.some((v) => v.holdsList() && hasArray(v, folder)))
    )
      throw new Error("A layer cannot be moved into its own children");
    if (
      op.parent !== undefined &&
      op.parent !== null &&
      !folder &&
      !findOrder(order, op.parent)
    )
      throw new Error("The parent layer does not exist");
    values.splice(found.index, block.length);
    reset(found.array, values);
    if (op.parent !== undefined) {
      let parent = folder || order;
      if (op.parent !== null && !folder) {
        const dest = findOrder(order, op.parent);
        let next = dest.array.lookup(dest.index + 1);
        if (!next.holdsList() || next.lookup(0).holdsString()) {
          const a = list(dest.array);
          next = d.newArray();
          a.splice(dest.index + 1, 0, next);
          reset(dest.array, a);
        }
        parent = next;
      }
      for (const v of block) parent.appendItem(v);
    } else {
      let at = found.index;
      if (op.direction === "up") {
        at = Math.max(0, at - 1);
        if (values[at]?.holdsList() && !values[at].lookup(0).holdsString())
          at = Math.max(0, at - 1);
      } else if (op.direction === "down" && at < values.length) {
        at++;
        if (values[at]?.holdsList() && !values[at].lookup(0).holdsString()) at++;
      }
      values.splice(at, 0, ...block);
      reset(found.array, values);
    }
  } else if (op.type === "delete") {
    detachContent(d, id(ref));
    oc.assign(
      "OCGs",
      arr(
        d,
        all.filter((r) => id(r) !== id(ref)),
      ),
    );
    for (const c of configs(oc)) {
      for (const k of ["ON", "OFF", "Locked"])
        c.assign(
          k,
          arr(
            d,
            list(c.lookup(k)).filter((r) => id(r) !== id(ref)),
          ),
        );
      c.assign("Order", removeFromOrder(d, c.lookup("Order"), id(ref)));
      c.assign(
        "RBGroups",
        arr(
          d,
          list(c.lookup("RBGroups")).map((g) =>
            arr(
              d,
              list(g).filter((r) => id(r) !== id(ref)),
            ),
          ),
        ),
      );
      c.lookup("AS").eachEntry((a) =>
        a.assign(
          "OCGs",
          arr(
            d,
            list(a.lookup("OCGs")).filter((r) => id(r) !== id(ref)),
          ),
        ),
      );
    }
  } else throw new Error("Unknown layer operation");
}
export function layerReference(d, reference) {
  const layer = list(catalog(d).lookup("OCGs")).find((r) => id(r) === reference);
  if (!layer) throw new Error("The target layer does not exist");
  return layer;
}

/* ------------------------------------------------------------------ */
/* Markup layers written as optional content groups.                     */
/* Each markup layer becomes an OCG tagged /WrivyMarkup true and /WrivyId;     */
/* annotations on it carry /OC. Re-saving reuses the OCG already in the  */
/* file (matched by /WrivyId, then by name among markup OCGs), nesting goes */
/* into /D /Order as [parent [children…]], hidden layers into /D /OFF.   */
/* ------------------------------------------------------------------ */
/** Markup-layer OCGs already in the document: WrivyId → ref, name → ref. */
export function markupGroups(d) {
  const byId = new Map(),
    byName = new Map(),
    oc = catalog(d);
  if (oc.isAbsent()) return { byId, byName };
  for (const ref of list(oc.lookup("OCGs"))) {
    if (ref.lookup("WrivyMarkup").isAbsent()) continue;
    const mid = ref.lookup("WrivyId"),
      name = ref.lookup("Name").stringValue();
    if (!mid.isAbsent()) byId.set(mid.stringValue(), ref);
    if (!byName.has(name)) byName.set(name, ref);
  }
  return { byId, byName };
}

/** Registers the markup OCGs (`refs`: layer id → OCG ref, already in the
 *  document) in /OCProperties and arranges them by `layers`
 *  ([{id, name, hidden, parent}], parents first). */
export function registerMarkupGroups(d, refs, layers) {
  if (!refs.size) return;
  const oc = catalog(d, true),
    known = list(oc.lookup("OCGs"));
  for (const ref of refs.values())
    if (!known.some((r) => id(r) === id(ref))) known.push(ref);
  oc.assign("OCGs", arr(d, known));
  let config = oc.lookup("D");
  if (config.isAbsent()) {
    config = d.newDictionary();
    oc.assign("D", config);
  }
  if (!config.lookup("Order").holdsList()) config.assign("Order", d.newArray());
  // Rebuild /Order as plain JS so nested arrays can be inserted.
  const toJs = (a) => list(a).map((v) => (v.holdsList() ? toJs(v) : v));
  const order = toJs(config.lookup("Order"));
  const where = (items, ref) => {
    for (let i = 0; i < items.length; i++) {
      const v = items[i];
      if (Array.isArray(v)) {
        const f = where(v, ref);
        if (f) return f;
      } else if (id(v) === id(ref)) return { items, index: i };
    }
    return null;
  };
  const drop = (items, ref) => {
    const f = where(items, ref);
    if (f) f.items.splice(f.index, 1);
  };
  for (const l of layers) {
    const ref = refs.get(l.id);
    if (!ref) continue;
    const parent = l.parent ? refs.get(l.parent) : null;
    const at = where(order, ref);
    const under = parent && where(order, parent);
    // already placed correctly?
    if (at && (!parent || (under && Array.isArray(under.items[under.index + 1]) && under.items[under.index + 1] === at.items))) continue;
    if (at) drop(order, ref);
    if (parent && under) {
      const next = under.items[under.index + 1];
      if (Array.isArray(next) && !(next[0] && !Array.isArray(next[0]) && next[0].holdsString?.())) next.push(ref);
      else under.items.splice(under.index + 1, 0, [ref]);
    } else order.push(ref);
  }
  const fromJs = (items) =>
    arr(
      d,
      items.filter((v) => !Array.isArray(v) || v.length).map((v) => (Array.isArray(v) ? fromJs(v) : v)),
    );
  config.assign("Order", fromJs(order));
  for (const l of layers) {
    const ref = refs.get(l.id);
    if (!ref) continue;
    ref.assign("Name", d.newString(l.name));
    setVisible(d, config, ref, !l.hidden);
  }
}
