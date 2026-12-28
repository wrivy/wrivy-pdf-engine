// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { transformOwnedLayouts } from "./layout.mjs";
import * as pdf from "./pdf/index.mjs";
import {
  splitPage,
  liveUnits,
  inspect,
  install,
  editGroup,
  groupDisplayMatrix,
  groupCompositing,
  moveUnits,
} from "./object-order.mjs";
import { binary, bytes, operators } from "./content-tokens.mjs";
import { rasterize } from "./raster.mjs";
import { layerReference } from "./optional-content.mjs";
import { TagRelocator, attachObjectTag } from "./structure-tree.mjs";
const read = (o) => {
  const b = o.decodedBytes();
  return binary(b.asUint8Array());
};
const copy = (d, o) => {
  const n = d.newDictionary();
  o.eachEntry((v, k) => n.assign(k, v));
  return n;
};
const clean = (d, o) => {
  const n = copy(d, o);
  for (const k of ["Length", "Filter", "DecodeParms", "StructParents"])
    n.removeEntry(k);
  return n;
};
const pathOps = new Set(["m", "l", "c", "v", "y", "h", "re"]),
  paintOps = new Set(["S", "s", "f", "F", "f*", "B", "B*", "b", "b*"]);
const finite = (x, label) => {
  if (!Number.isFinite(x)) throw new Error(label + " must be a finite number");
  return x;
};
const color = (hex) => {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error("Color must be #RRGGBB");
  return [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .join(" ");
};
function nativeOwners(form, seen = new Set(), out = new Set()) {
  const id = form.objectNumber() || form.identityKey;
  if (seen.has(id) || !form.hasStream()) return out;
  seen.add(id);
  const owner = form.lookup("WrivyTextId").stringValue();
  if (owner) out.add(owner);
  const res = form.lookup("Resources");
  for (const op of operators(read(form), form._doc, res, true))
    if (op.op === "Do")
      nativeOwners(res.lookup("XObject", op.args[0]?.value), seen, out);
  return out;
}
function inScope(page, path, action, write = false) {
  if (
    !Array.isArray(path) ||
    path.some((n) => !Number.isInteger(n) || n < 0) ||
    path.length > 64
  )
    throw new Error("Invalid object group path");
  if (!path.length) return action(page);
  const units = liveUnits(page, splitPage(page)),
    unit = units[path[0]];
  if (!unit?.group) throw new Error("This object is not a group that can be entered");
  const groupMatrix = groupDisplayMatrix(page, unit);
  const changed = editGroup(page, unit, (scope) => {
    const localToParent = pdf.Affine.compose(
      pdf.Affine.inverse(scope.getTransform()),
      groupMatrix,
    );
    scope.scopeToPage = pdf.Affine.compose(
      localToParent,
      page.scopeToPage || pdf.Affine.unit,
    );
    scope.scopeUids = [...(page.scopeUids || []), unit.id];
    return inScope(scope, path.slice(1), action, write);
  });
  if (write) {
    units[path[0]] = changed.unit;
    install(page, units);
  }
  return changed.result;
}
function inventory(page) {
  // Filtering already needs a full paint pass. Reuse it whenever all
  // units survived; only a shorter stack needs remapped paint indices.
  const all = splitPage(page),
    { stats } = inspect(page, all),
    units = liveUnits(page, all, stats);
  return { units, stats: units.length === all.length ? stats : inspect(page, units).stats };
}
export function objectModel(page, path = [], options = {}) {
  return inScope(page, path, (scope) => {
    const { units, stats } = inventory(scope),
      bounds = scope.getBounds();
    let png;
    if (options.preview !== false) {
      const pix = scope.render({ transform: pdf.Affine.unit, channels: pdf.ColorModel.rgb, alpha: false, annotations: true });
      png = pix.asPNG().slice();
    }
    const root = scope.rootPage || scope, rootBounds = root.getBounds();
    return {
      pageRotation: root.getObject().inherited("Rotate").numberValue(),
      width: bounds[2] - bounds[0],
      height: bounds[3] - bounds[1],
      png,
      pageWidth: rootBounds[2] - rootBounds[0],
      pageHeight: rootBounds[3] - rootBounds[1],
      scopeToPage: scope.scopeToPage || pdf.Affine.unit,
      path,
      scopeUids: scope.scopeUids || [],
      objects: units.map((u, i) => describeUnit(u, i, stats[i], bounds)),
    };
  });
}
function describeUnit(u, i, paint, bounds) {
  return {
    id: i,
    // Stable id of an object unit (WrivyObjectUnit): unchanged within the same bytes; used to identify objects when changing hierarchy or deleting
    uid: u.id,
    kind: u.group
      ? "group"
      : paint.glyphs
        ? "text"
        : paint.images.length
          ? "image"
          : paint.shading
            ? "shading"
            : "vector",
    text: paint.text.slice(0, 100),
    rect: paint.rect || bounds,
    visible: !!(paint.paint || paint.glyphs),
    paths: paint.paths.map(({ signature, ...p }) => p),
    images: paint.images.length,
    shading: paint.shading,
    group: !!u.group,
    clipping: !!u.group && !u.group.lookup("WrivyClipOffset").isAbsent(),
    transparency: !!u.group && !u.group.lookup("Group").isAbsent(),
    // nothing but path ink (no clip, mask, pattern, transparency group,
    // image, shading or glyph): the editor can redraw it on screen
    inkOnly:
      !u.group &&
      paint.inks > 0 &&
      paint.inks === paint.paint &&
      !paint.glyphs &&
      !paint.clipped &&
      !paint.masked &&
      !paint.tiled &&
      !paint.groups,
    layer: u.ref.lookup("OC").objectNumber() || null,
    tagged: u.tagged || false,
  };
}
function validatePath(source, d) {
  const ops = operators(source, d, d.newDictionary());
  const counts = { m: 2, l: 2, c: 6, v: 4, y: 4, h: 0, re: 4 };
  if (!ops.length || !["m", "re"].includes(ops[0].op))
    throw new Error("A path must start with m or re");
  for (const op of ops)
    if (
      !(op.op in counts) ||
      op.args.length !== counts[op.op] ||
      op.args.some((a) => a.type !== "number" || !Number.isFinite(a.value))
    )
      throw new Error("A path may only contain m/l/c/v/y/h/re operators with finite coordinates");
  return source.trim() + "\n";
}
/** Rewrite only selected vector path paint; original clipping, fonts, images,
 * shadings, resource dictionaries and group semantics are not device-replayed. */
function rewriteVectors(page, root, operation) {
  const d = page._doc,
    references = new Map();
  let pathIndex = 0,
    matched = false;
  const wanted = operation.pathIndex ?? 0;
  const desiredPath =
    operation.path !== undefined ? validatePath(operation.path, d) : null;
  function walk(form, ancestors = new Set()) {
    if (form.lookup("Subtype").nameValue() !== "Form") return form;
    const k = form.objectNumber() || form.identityKey;
    if (ancestors.has(k)) throw new Error("Cyclic Form reference");
    const source = read(form),
      res = copy(d, form.lookup("Resources")),
      xs = copy(d, res.lookup("XObject")),
      edits = [];
    res.assign("XObject", xs);
    let start = null,
      geometry = [];
    for (const op of operators(source, d, res, true)) {
      if (pathOps.has(op.op)) {
        start ??= op.start;
        geometry.push(op);
      } else if (paintOps.has(op.op)) {
        const index = pathIndex++;
        if (index === wanted) {
          matched = true;
          let commands = desiredPath || "";
          if (operation.fill !== undefined && operation.fill !== null)
            commands += color(operation.fill) + " rg\n";
          if (operation.stroke !== undefined && operation.stroke !== null)
            commands += color(operation.stroke) + " RG\n";
          if (operation.strokeWidth !== undefined) {
            if (finite(operation.strokeWidth, "Stroke width") < 0)
              throw new Error("The stroke width must not be negative");
            commands += operation.strokeWidth + " w\n";
          }
          const fill =
            operation.fill === undefined
              ? !["S", "s"].includes(op.op)
              : operation.fill !== null;
          const stroke =
            operation.stroke === undefined
              ? ["S", "s", "B", "B*", "b", "b*"].includes(op.op)
              : operation.stroke !== null;
          const even = operation.evenOdd ?? op.op.includes("*");
          const paint = fill
            ? stroke
              ? even
                ? "B*"
                : "B"
              : even
                ? "f*"
                : "f"
            : stroke
              ? "S"
              : "n";
          if (["s", "b", "b*"].includes(op.op)) commands += "h\n";
          edits.push({ ...op, text: commands + paint });
          if (desiredPath) {
            for (const p of geometry) edits.push({ ...p, text: "" });
          }
        }
        start = null;
        geometry = [];
      } else if (op.op === "n") {
        start = null;
        geometry = [];
      } else if (op.op === "Do") {
        const name = op.args[0]?.value,
          old = res.lookup("XObject", name),
          next = walk(old, new Set([...ancestors, k]));
        if (next !== old) xs.assign(name, next);
      }
    }
    if (
      !edits.length &&
      listSame(res.lookup("XObject"), form.lookup("Resources", "XObject"))
    )
      return form;
    let out = "",
      at = 0;
    for (const e of edits.sort((a, b) => a.start - b.start)) {
      out += source.slice(at, e.start) + e.text;
      at = e.end;
    }
    out += source.slice(at);
    const fields = clean(d, form);
    fields.assign("Resources", res);
    fields.assign("WrivyEditableVector", true);
    const g = fields.lookup("WrivyGroupRef");
    if (references.has(g.objectNumber()))
      fields.assign("WrivyGroupRef", references.get(g.objectNumber()));
    const next = d.addStream(bytes(out), fields);
    references.set(form.objectNumber(), next);
    new TagRelocator(page).register(form, next);
    return next;
  }
  const result = walk(root);
  if (!matched) throw new Error("The selected object has no editable path");
  return result;
}
function listSame(a, b) {
  if (a.length !== b.length) return false;
  let equal = true;
  a.eachEntry((v, k) => {
    if (v.objectNumber() !== b.lookup(k).objectNumber()) equal = false;
  });
  return equal;
}
export function changeObject(page, path, index, op, readback = false) {
  return inScope(
    page,
    path,
    (scope) => {
      const units = liveUnits(scope, splitPage(scope)),
        d = scope._doc,
        unit = units[index];
      if (op.type === "create") {
        const geometry = validatePath(op.path, d),
          // no colour given: a black outline, never an invented fill
          fill = op.fill === undefined ? null : op.fill,
          stroke = op.stroke === undefined ? (fill ? null : "#000000") : op.stroke,
          lineWidth = op.strokeWidth ?? 1;
        if (!Number.isFinite(lineWidth) || lineWidth < 0)
          throw new Error("Invalid stroke width");
        const paint = fill ? (stroke ? "B" : "f") : stroke ? "S" : "n";
        const text = `q /Artifact BMC ${pdf.Affine.inverse(scope.getTransform()).join(" ")} cm ${fill ? color(fill) + " rg" : ""} ${stroke ? color(stroke) + " RG" : ""} ${lineWidth} w ${geometry} ${paint} EMC Q`;
        const id = crypto.randomUUID(),
          ref = d.addStream(bytes(text), {
            Type: "XObject",
            Subtype: "Form",
            BBox: scope.getObject().inherited("MediaBox"),
            Resources: {},
            WrivyObjectUnit: d.newString(id),
            WrivyEditableVector: true,
            WrivyDecorative: true,
          });
        units.push({ id, ref });
        install(scope, units);
        return { index: units.length - 1 };
      }
      if (op.type === "arrange") {
        // Whole-stack permutation from the 3D "Reorder Objects" view:
        // op.order lists every current object index, back (first) to front.
        const order = op.order;
        if (
          !Array.isArray(order) ||
          order.length !== units.length ||
          order.some((n) => !Number.isInteger(n) || n < 0 || n >= units.length) ||
          new Set(order).size !== units.length
        )
          throw new Error("The object order changed; read the object list again");
        if (order.every((n, i) => n === i)) return { index };
        install(
          scope,
          order.map((n) => units[n]),
        );
        return { index: index >= 0 ? order.indexOf(index) : index };
      }
      if (!unit) throw new Error("The selected object changed");
      // Repaint only the final native unit in its own scope. This captures
      // actual bounds and colors after transforms, not the requested values.
      const finish = (at) => {
        if (!readback) return { index: at };
        const { stats } = inspect(scope, [unit]);
        return { index: at, object: describeUnit(unit, at, stats[0], scope.getBounds()) };
      };
      if (op.type === "order")
        return finish(moveUnits(scope, units, new Set([index]), op.direction));
      if (op.type === "delete") {
        units.splice(index, 1);
        install(scope, units);
        return { index: Math.min(index, units.length - 1) };
      }
      if (op.type === "tag") {
        if (unit.tagged)
          throw new Error("This object is already tagged; change its role or description in the structure tree");
        // Only this occurrence receives a tag; never mutate a reused source Form.
        let source = read(unit.ref);
        if (unit.ref.lookup("WrivyDecorative").boolValue()) {
          const ops = operators(source, d, unit.ref.lookup("Resources"), true),
            begin = ops.findIndex(
              (o) => o.op === "BMC" && o.args[0]?.value === "Artifact",
            );
          if (begin >= 0) {
            let depth = 1,
              end = begin + 1;
            for (; end < ops.length; end++) {
              if (["BMC", "BDC"].includes(ops[end].op)) depth++;
              if (ops[end].op === "EMC" && !--depth) break;
            }
            if (end < ops.length)
              source =
                source.slice(0, ops[begin].start) +
                source.slice(ops[begin].end, ops[end].start) +
                source.slice(ops[end].end);
          }
        }
        const fields = clean(d, unit.ref);
        fields.removeEntry("WrivyDecorative");
        const clone = d.addStream(bytes(source), fields);
        attachObjectTag(scope, clone, op);
        unit.ref = clone;
        install(scope, units);
        return { index };
      }
      if (op.type === "path" || op.type === "style") {
        unit.ref = rewriteVectors(scope, unit.ref, op);
        unit.group = unit.ref.lookup("WrivyGroupRef").isAbsent()
          ? null
          : unit.ref.lookup("WrivyGroupRef");
      } else {
        const fields = clean(d, unit.ref),
          source = read(unit.ref);
        if (op.type === "transform") {
          let matrix = op.matrix;
          if (
            !Array.isArray(matrix) ||
            matrix.length !== 6 ||
            !matrix.every(Number.isFinite) ||
            Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) < 1e-8
          )
            throw new Error("The object transform must be finite and invertible");
          const pdfMatrix = pdf.Affine.compose(
            pdf.Affine.compose(scope.getTransform(), matrix),
            pdf.Affine.inverse(scope.getTransform()),
          );
          const original = unit.ref.lookup("Matrix").toNative();
          fields.assign(
            "Matrix",
            pdf.Affine.compose(
              Array.isArray(original) ? original : pdf.Affine.unit,
              pdfMatrix,
            ),
          );
          transformOwnedLayouts(
            scope.rootPage || scope,
            nativeOwners(unit.ref),
            scope.rootPage ? null : pdfMatrix,
          );
        } else if (op.type === "layer") {
          if (op.layer === null) fields.removeEntry("OC");
          else fields.assign("OC", layerReference(d, op.layer));
        } else if (op.type === "opacity") {
          const opacity = finite(op.opacity, "Opacity");
          if (opacity < 0 || opacity > 1)
            throw new Error("Opacity must be between 0 and 1");
          const res = copy(d, fields.lookup("Resources")),
            gs = copy(d, res.lookup("ExtGState"));
          const name =
            "WrivyObjectOpacity" + crypto.randomUUID().replace(/-/g, "");
          gs.assign(name, {
            Type: "ExtGState",
            ca: opacity,
            CA: opacity,
            BM: op.blend || "Normal",
          });
          res.assign("ExtGState", gs);
          fields.assign("Resources", res);
          // Apply alpha to a Form invocation, not each overlapping path separately.
          if (op.blend && !pdf.CanvasSink.BLEND_MODES.includes(op.blend))
            throw new Error("Unknown blend mode");
          const inner = d.addStream("/Original Do", {
            Type: "XObject",
            Subtype: "Form",
            BBox: unit.ref.lookup("BBox"),
            Group: { S: "Transparency", I: false, K: false },
            Resources: { XObject: { Original: unit.ref } },
          });
          fields.removeEntry("Matrix");
          fields.assign("Resources", {
            XObject: { Artwork: inner },
            ExtGState: { [name]: gs.lookup(name) },
          });
          const next = d.addStream(`q /${name} gs /Artwork Do Q`, fields);
          // The original tagged content still lives in Artwork; the wrapper has no MCIDs.
          unit.ref = next;
          install(scope, units);
          return { index };
        } else throw new Error("Unknown object operation");
        const next = d.addStream(bytes(source), fields);
        new TagRelocator(scope).register(unit.ref, next);
        unit.ref = next;
      }
      install(scope, units);
      return finish(index);
    },
    true,
  );
}

/** Isolated sprites of the objects in one scope, for the 3D "Reorder
 * Objects" view: each requested object is rendered ALONE (every other paint
 * unit removed) on a transparent background, cropped to its own bounds.
 * Rects are in scope page units (top-left origin, like `objectModel`).
 * Nothing is written: the page's Contents/Resources are restored. */
export function objectSprites(page, path = [], ids = null, options = {}) {
  return inScope(page, path, (scope) => {
    // The view asks in batches: split the page once per document/page and
    // reuse it (the split adds Form XObjects to the document; splitting for
    // every batch would grow a shared revision document needlessly). Only
    // the top level is cached; group scopes live on a temporary page.
    const d = scope._doc,
      key = !path.length && Number.isInteger(options.page) ? options.page : null;
    d.__spriteSplits ??= new Map();
    let split = key !== null ? d.__spriteSplits.get(key) : null;
    if (!split) {
      split = inventory(scope);
      if (key !== null) {
        if (d.__spriteSplits.size > 8) d.__spriteSplits.clear();
        d.__spriteSplits.set(key, split);
      }
    }
    const { units, stats } = split,
      obj = scope.getObject(),
      contents = obj.lookup("Contents"),
      resources = obj.lookup("Resources"),
      b = scope.getBounds(),
      width = b[2] - b[0],
      height = b[3] - b[1];
    const want = (Array.isArray(ids) ? ids : units.map((_, i) => i))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < units.length)
      .slice(0, Math.max(1, Math.min(400, options.limit ?? 400)));
    // One budget for the whole set: big pages / many objects get smaller
    // sprites instead of an unbounded transfer.
    const scale = Math.max(
      0.1,
      Math.min(
        options.scale ?? 1.5,
        4,
        Math.sqrt((options.budget ?? 24_000_000) / Math.max(1, width * height * (options.rest ? 1 : Math.max(1, want.length / 4)))),
      ),
    );
    const sprites = [];
    let rest, below, above, groupLook, pathSplit;
    try {
      if (options.rest) {
        // Everything EXCEPT the requested objects, on white: the page the 3D
        // view lands on when it shows only a subset of the objects.
        const keep = new Set(want);
        install(
          scope,
          units.filter((_, i) => !keep.has(i)),
          "preview",
        );
        try {
          rest = rasterize(
            width,
            height,
            { scale, clip: [0, 0, width, height], offset: [0, 0] },
            {},
            (dev) => scope.paintContent(dev, pdf.Affine.shift(-b[0], -b[1])),
          );
        } catch (e) {
          if (e instanceof WebAssembly.RuntimeError) throw e;
        }
        if (rest && !rest.empty)
          rest.rect = [
            rest.rect[0] + b[0],
            rest.rect[1] + b[1],
            rest.rect[2] + b[0],
            rest.rect[3] + b[1],
          ];
        else rest = undefined;
      }
      // One object lifted off the page: everything under it (on white) and
      // everything over it (transparent), so the editor can move, scale or
      // fade the object's sprite between them on screen with no engine call.
      if (options.layers && want.length === 1) {
        const n = want[0],
          lift = (sel, alpha) => {
            install(scope, units.filter((_, i) => sel(i)), "preview");
            let raster = null;
            try {
              raster = rasterize(
                width,
                height,
                { scale, clip: [0, 0, width, height], offset: [0, 0] },
                alpha ? { alpha: true } : {},
                (dev) => scope.paintContent(dev, pdf.Affine.shift(-b[0], -b[1])),
              );
            } catch (e) {
              if (e instanceof WebAssembly.RuntimeError) throw e;
            }
            if (!raster || raster.empty) return undefined;
            raster.rect = [
              raster.rect[0] + b[0],
              raster.rect[1] + b[1],
              raster.rect[2] + b[0],
              raster.rect[3] + b[1],
            ];
            return raster;
          };
        // inside a group the page around it is drawn separately: the
        // group's own content under the object stays transparent
        below = lift((i) => i < n, !!options.layersAlpha);
        above = lift((i) => i > n, true);
        // a container: how it is composited into this scope, so the editor
        // can apply its opacity / blend to the content drawn inside it
        if (units[n].group) groupLook = groupCompositing(scope, units[n]);
        // One path of the object lifted out of it (colour / path edits of a
        // complex object): the object's ink before and after that path, and
        // the clip the path is painted under.
        if (Number.isInteger(options.splitPath) && options.splitPath >= 0)
          pathSplit = splitObjectPath(scope, units[n], options.splitPath, (keep) => {
            install(scope, [units[n]], "preview");
            const r = stats[n].rect;
            if (!r || !(r[2] > r[0]) || !(r[3] > r[1])) return undefined;
            const pad = 1 / scale;
            let raster = null;
            try {
              raster = rasterize(
                width,
                height,
                {
                  scale,
                  clip: [r[0] - b[0] - pad, r[1] - b[1] - pad, r[2] - b[0] + pad, r[3] - b[1] + pad],
                  offset: [0, 0],
                },
                { alpha: true },
                (dev) =>
                  scope.paintContent(
                    pathFilter(dev, keep),
                    pdf.Affine.shift(-b[0], -b[1]),
                  ),
              );
            } catch (e) {
              if (e instanceof WebAssembly.RuntimeError) throw e;
            }
            if (!raster || raster.empty) return undefined;
            // nothing painted on that side of the path
            let ink = false;
            for (let i = 3; i < raster.pixels.length; i += 4)
              if (raster.pixels[i]) {
                ink = true;
                break;
              }
            if (!ink) return undefined;
            raster.rect = [
              raster.rect[0] + b[0],
              raster.rect[1] + b[1],
              raster.rect[2] + b[0],
              raster.rect[3] + b[1],
            ];
            return raster;
          });
      }
      for (const n of options.rest ? [] : want) {
        const r = stats[n].rect;
        if (!r || !(r[2] > r[0]) || !(r[3] > r[1])) {
          sprites.push({ id: n, raster: null });
          continue;
        }
        const pad = 1 / scale,
          // inventory rects are in identity page space; the
          // raster grid starts at the page box origin.
          clip = [
            r[0] - b[0] - pad,
            r[1] - b[1] - pad,
            r[2] - b[0] + pad,
            r[3] - b[1] + pad,
          ];
        install(scope, [units[n]], "preview");
        let raster = null;
        try {
          raster = rasterize(
            width,
            height,
            { scale, clip, offset: [0, 0] },
            { alpha: true },
            (dev) => scope.paintContent(dev, pdf.Affine.shift(-b[0], -b[1])),
          );
        } catch (e) {
          if (e instanceof WebAssembly.RuntimeError) throw e;
        }
        if (raster && !raster.empty)
          raster.rect = [
            raster.rect[0] + b[0],
            raster.rect[1] + b[1],
            raster.rect[2] + b[0],
            raster.rect[3] + b[1],
          ];
        sprites.push({
          id: n,
          raster: raster && !raster.empty ? raster : null,
        });
      }
    } finally {
      obj.assign("Contents", contents);
      obj.assign("Resources", resources);
    }
    return {
      width,
      height,
      origin: [b[0], b[1]],
      scale,
      count: units.length,
      sprites,
      ...(rest ? { rest } : {}),
      ...(below ? { below } : {}),
      ...(above ? { above } : {}),
      ...(groupLook ? { group: groupLook } : {}),
      ...(pathSplit ? { split: pathSplit } : {}),
      scopeToPage: scope.scopeToPage || pdf.Affine.unit,
    };
  });
}

const walkPath = (path) => {
  const commands = [];
  path.walk({
    moveTo: (...p) => commands.push(["m", ...p]),
    lineTo: (...p) => commands.push(["l", ...p]),
    curveTo: (...p) => commands.push(["c", ...p]),
    closePath: () => commands.push(["h"]),
  });
  return commands;
};

/** Counts path paints the way `inspect` groups them into path records (a
 * fill and a stroke of the same path under the same matrix are one record)
 * and forwards to `dev` only the paints `keep(record)` accepts. */
function pathFilter(dev, keep) {
  let index = -1,
    last = null;
  const on = (path, ctm) => {
    const s = JSON.stringify([walkPath(path), ctm]);
    if (s !== last) {
      index++;
      last = s;
    }
    return keep(index);
  };
  // A plain callback device (not the raster device itself, which would
  // render the page natively in one piece): the interpreter runs the content
  // into it and every call but the dropped path paints reaches `dev`.
  const callbacks = {};
  for (const name of DEVICE_CALLS)
    callbacks[name] = (...a) => dev[name](...a);
  callbacks.paintShape = (paint) => {
    if (on(paint.path, paint.transform)) dev.paintShape(paint);
  };
  callbacks.outlineShape = (paint) => {
    if (on(paint.path, paint.transform)) dev.outlineShape(paint);
  };
  return new pdf.CanvasSink(callbacks);
}
const DEVICE_CALLS = [
  "limitToShape",
  "limitToOutline",
  "paintGlyphs",
  "outlineGlyphs",
  "limitToGlyphs",
  "limitToGlyphOutline",
  "hiddenGlyphs",
  "paintGradient",
  "paintBitmap",
  "paintStencil",
  "limitToStencil",
  "restoreClip",
  "openMask",
  "sealMask",
  "openComposite",
  "sealComposite",
  "openPattern",
  "sealPattern",
  "openLayer",
  "sealLayer",
  "openMarkedText",
  "sealMarkedText",
];

/** Path record `k` of one unit: the clip paths it is painted under (in the
 * same identity-run space as the object model's path matrices) and the
 * object's ink before / after it. Undefined when the path sits inside a
 * transparency group, a soft mask or a pattern, or under a clip that is not
 * a plain path (text, image mask, stroke); those are not representable as
 * canvas clip + normal compositing. */
function splitObjectPath(scope, unit, k, render) {
  let index = -1,
    last = null,
    groups = 0,
    masks = 0,
    tiles = 0,
    found = null;
  // Painting page content does not emit a composite event for the page
  // dictionary itself. Nested forms, however, emit their own events.
  if (scope.getObject().lookup("Group", "S").nameValue() === "Transparency") return undefined;
  const clips = [];
  const probe = new pdf.CanvasSink({
    paintShape: ({ path: p, evenOdd: _eo, transform: m }) => hit(p, m),
    outlineShape: ({ path: p, pen: _s, transform: m }) => hit(p, m),
    limitToShape: ({ path: p, evenOdd: eo, transform: m }) =>
      clips.push({ commands: walkPath(p), matrix: m, evenOdd: !!eo }),
    limitToOutline: () => clips.push(null),
    limitToGlyphs: () => clips.push(null),
    limitToGlyphOutline: () => clips.push(null),
    limitToStencil: () => clips.push(null),
    restoreClip: () => void clips.pop(),
    openMask: () => masks++,
    sealMask: () => {
      masks--;
      clips.push(null);
    },
    openComposite: () => groups++,
    sealComposite: () => groups--,
    openPattern: () => {
      tiles++;
      return 0;
    },
    sealPattern: () => tiles--,
  });
  function hit(p, m) {
    const s = JSON.stringify([walkPath(p), m]);
    if (s !== last) {
      index++;
      last = s;
    }
    if (index === k && !found)
      found = {
        complex: groups > 0 || masks > 0 || tiles > 0 || clips.some((c) => !c),
        clips: clips.filter(Boolean).map((c) => ({ ...c })),
      };
  }
  install(scope, [unit], "preview");
  scope.paintContent(probe, pdf.Affine.unit);
  probe.close();
  if (!found || found.complex) return undefined;
  const before = render((i) => i < k),
    after = render((i) => i > k);
  return {
    path: k,
    clips: found.clips,
    ...(before ? { below: before } : {}),
    ...(after ? { above: after } : {}),
  };
}
