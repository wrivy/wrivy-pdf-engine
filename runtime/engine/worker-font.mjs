// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Imported before PDFium's top-level await so fetching the Unicode font
// overlaps the WASM download and compile. Only the worker needs this asset.
import { cachedFetch } from "./cached-fetch.mjs";

async function readFont() {
  const response = await cachedFetch(new URL("../NotoSansSC.ttf", import.meta.url).href);
  if (!response.ok) throw new Error("Cannot load the bundled Unicode font");
  return new Uint8Array(await response.arrayBuffer());
}

let pending = readFont();
// A fetch can fail before the module graph is ready. The first job still
// receives that failure, and subsequent jobs retain the normal retry path.
pending.catch(() => {});
export function takeFont() {
  const first = pending;
  pending = null;
  return first ?? readFont();
}
