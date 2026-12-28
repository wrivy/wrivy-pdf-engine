// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { binary, operators } from "./content-tokens.mjs";

/** Discard unused XObject references in a newly authored/copied resource scope.
 * Keeping every old Form in every split unit would retain obsolete content and
 * grow the PDF on each edit. Resource-less Forms inherit this scope, so follow
 * their calls too. Other resource categories are intentionally left intact. */
export function usedXObjects(d, text, resources) {
  const used = new Set(),
    visited = new Set(),
    xs = resources.lookup("XObject");
  function inherited(form) {
    if (!form.hasStream() || !form.lookup("Resources").isAbsent()) return;
    const key = form.isReference() ? form.objectNumber() : form.identityKey;
    if (visited.has(key)) return;
    visited.add(key);
    const b = form.decodedBytes();
    scan(binary(b.asUint8Array()));
  }
  function scan(source) {
    for (const op of operators(source, d, resources)) {
      if (op.op === "Do") {
        const key = op.args[0]?.value;
        if (typeof key !== "string" || used.has(key)) continue;
        used.add(key);
        inherited(xs.lookup(key));
      } else if (op.op === "gs")
        inherited(resources.lookup("ExtGState", op.args[0]?.value, "SMask", "G"));
      else if (op.op === "scn" || op.op === "SCN") {
        const key = op.args.at(-1);
        if (key?.type === "name")
          inherited(resources.lookup("Pattern", key.value));
      }
    }
  }
  scan(text);
  const next = d.newDictionary(),
    kept = d.newDictionary();
  resources.eachEntry((v, k) => next.assign(k, v));
  for (const key of used) {
    const value = xs.lookup(key);
    if (!value.isAbsent()) kept.assign(key, value);
  }
  next.assign("XObject", kept);
  return next;
}
