// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Font preparation before a call the worker runs synchronously.
//
// The in-process API lays text out synchronously and, in a browser, cannot
// download a font mid-call. The worker therefore loads what a call's text
// needs first: the glyph fallbacks and shaping fonts for its characters and,
// when an argument is a paragraph payload, the faces its styled runs ask for
// (a bold Arabic run loads the bold Arabic face instead of a synthetic stroke).

const isBinary = (v) => ArrayBuffer.isView(v) || v instanceof ArrayBuffer || (typeof Blob !== "undefined" && v instanceof Blob);

/** The first argument, or field of one, that carries styled text runs. */
export function runsPayload(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 3 || isBinary(value)) return null;
  if (!Array.isArray(value) && Array.isArray(value.runs) && value.runs.some((r) => r && typeof r.text === "string")) return value;
  for (const v of Array.isArray(value) ? value : Object.values(value)) {
    const found = runsPayload(v, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Loads the fonts `method(...args)` needs before it runs. Failures are left
 * to the call itself, which reports FONTS_NOT_READY when it cannot lay out.
 */
export async function prepareCall(engine, K, method, args) {
  const text = K.G.textOf(args).join("\n");
  if (!text) return;
  const flow = /Flow/.test(method);
  const steps = [];
  const payload = runsPayload(args);
  if (payload) steps.push({ ...payload, runs: payload.runs.filter((r) => r && typeof r.text === "string") });
  if (flow || K.C.requiresShaping(text) || /[^\x00-\x7f]/.test(text)) steps.push(text);
  for (const step of steps) {
    try {
      await engine.prepareText(step, { flow });
    } catch {
      // reported by the call
    }
  }
}
