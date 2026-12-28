// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { engine, richPdf } from "./helpers.mjs";

test("repeated object previews plateau after the first raster allocation", async () => {
  const e = await engine(), doc = e.open(await richPdf()), draft = doc.openObjectDraft();
  const preview = () => draft.preview(0, 3, [{ type: "opacity", opacity: 0.3 }], { scale: 0.5 });
  try {
    preview();
    const warm = e.getStats().heapBytes;
    for (let i = 1; i < 300; i++) preview();
    assert.ok(e.getStats().heapBytes <= warm + 4 * 1024 * 1024);
  } finally { draft.close(); doc.close(); }
});
