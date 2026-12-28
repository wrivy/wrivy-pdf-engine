// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Helpers shared by the public classes (not part of the public API).
import { PdfEngineError, invalid } from "../errors.mjs";

/** Key under which classes reach each other's internals. */
export const INTERNAL = Symbol("wrivy.pdf-engine.internal");

/** snake_case keys → camelCase, deeply (kernel reports use snake_case). */
export function camel(value, depth = 0) {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (Array.isArray(value)) return value.map((v) => camel(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value))
    out[k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())] = camel(v, depth + 1);
  return out;
}

export const pages0 = (list) => (Array.isArray(list) ? [...new Set(list.map((p) => p - 1))].sort((a, b) => a - b) : []);

export function isRect(r) {
  return Array.isArray(r) && r.length === 4 && r.every(Number.isFinite);
}
export function checkRect(r, what = "rect") {
  if (!isRect(r)) throw invalid(`${what} must be [x0, y0, x1, y1] with finite numbers.`);
  return r;
}
export function checkObject(v, what) {
  if (!v || typeof v !== "object") throw invalid(`${what} must be an object.`);
  return v;
}
export function checkString(v, what, { empty = false } = {}) {
  if (typeof v !== "string" || (!empty && !v)) throw invalid(`${what} must be a${empty ? "" : " non-empty"} string.`);
  return v;
}
export function checkArray(v, what) {
  if (!Array.isArray(v)) throw invalid(`${what} must be an array.`);
  return v;
}

/** Kernel link (1-based targetPage) → public link (0-based). */
export function publicLink(l) {
  const targetPage = Number.isInteger(l.targetPage) ? l.targetPage - 1 : undefined;
  return {
    id: l.id,
    rect: l.rect,
    uri: l.uri ?? "",
    kind: l.kind,
    ...(targetPage !== undefined ? { targetPage } : {}),
    label: l.label,
  };
}
/** Page model from the kernel with 0-based link targets. */
export function publicModel(model) {
  if (!model || !Array.isArray(model.links)) return model;
  return { ...model, links: model.links.map(publicLink) };
}

const hex = (c) =>
  Array.isArray(c) && c.length === 3
    ? "#" + c.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("")
    : null;
/** Outline items from the kernel (flat, 1-based page) → public items (dest, 0-based). */
export function outlineOut(items) {
  return (items || []).map((it) => {
    const page = it.dest ? it.dest.page : it.page;
    const out = {
      id: it.id,
      t0: it.title,
      title: it.title,
      open: it.open !== false,
      dest: page != null ? { page: page - 1, top: it.dest?.top ?? it.top ?? null, left: it.dest?.left ?? it.left ?? null, zoom: it.dest?.zoom ?? it.zoom ?? null } : null,
      action: it.action ?? (page != null ? "goto" : "none"),
      ...(it.url ? { url: it.url } : {}),
      bold: !!it.bold,
      italic: !!it.italic,
      color: hex(it.color),
      items: outlineOut(it.items),
    };
    if (!it.id) delete out.id;
    if (out.id === null || out.id === undefined) delete out.t0;
    return out;
  });
}
/** Public outline input (0-based dest.page, #RRGGBB colour) → kernel tree. */
export function outlineIn(items, depth = 0) {
  if (!Array.isArray(items)) throw invalid("The outline must be an array of items.");
  if (depth > 64) throw new PdfEngineError("LIMIT_EXCEEDED", "The outline is nested too deeply.");
  return items.map((it) => {
    checkObject(it, "outline item");
    if (typeof it.title !== "string") throw invalid("Each outline item needs a title (a string).");
    const out = { title: it.title };
    if (typeof it.id === "string") out.id = it.id;
    if (typeof it.t0 === "string") out.t0 = it.t0;
    if (it.open !== undefined) out.open = !!it.open;
    if (it.url) out.url = String(it.url);
    if (it.dest === null) out.dest = null;
    else if (it.dest !== undefined) {
      if (!it.dest || !Number.isInteger(it.dest.page)) throw invalid("outline dest.page must be a 0-based page index.");
      out.dest = { page: it.dest.page + 1, ...(it.dest.top != null ? { top: it.dest.top } : {}), ...(it.dest.left != null ? { left: it.dest.left } : {}), ...(it.dest.zoom != null ? { zoom: it.dest.zoom } : {}) };
    }
    if (it.bold !== undefined) out.bold = !!it.bold;
    if (it.italic !== undefined) out.italic = !!it.italic;
    if (it.color !== undefined) {
      if (it.color === null) out.color = null;
      else if (typeof it.color === "string" && /^#[0-9a-fA-F]{6}$/.test(it.color)) out.color = [1, 3, 5].map((k) => parseInt(it.color.slice(k, k + 2), 16) / 255);
      else throw invalid("outline color must be #RRGGBB or null.");
    }
    out.items = outlineIn(it.items || [], depth + 1);
    return out;
  });
}

export const ALL_STAMP_KINDS = ["watermark", "header"];
