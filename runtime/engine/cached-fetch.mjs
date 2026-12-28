// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Downloads of large resources (pdfium.wasm, the Unicode font): they are kept in Cache
 * Storage, so the next load (and other workers) only send an ETag request and use the
 * local copy on a 304. When static hosting or a reverse proxy returns
 * `Cache-Control: no-store`, the browser HTTP cache does not help, every worker and every
 * open downloads more than ten MB again, and on a slow network the editing kernel takes a
 * long time to become ready (reading objects and editing text both wait for it).
 */
const CACHE = "wrivy-assets-v1";
// Wait and retry when a proxy rate-limits (429) or is temporarily unavailable (503)
const RETRY_MS = [1000, 2000, 4000];
async function get(url, init) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, init);
    if ((r.status !== 429 && r.status !== 503) || i >= RETRY_MS.length) return r;
    const after = Number(r.headers.get("retry-after"));
    await new Promise((s) => setTimeout(s, after > 0 && after < 30 ? after * 1000 : RETRY_MS[i]));
  }
}
// Several engine workers start together and each asks for the same asset
// (NotoSansSC.ttf, pdfium.wasm). Before the first copy is in Cache Storage they
// would all miss and download it in parallel. A cold miss therefore takes a Web
// Lock named after the URL: the first worker downloads and stores the copy, the
// others wait for the lock and then read the stored copy. Warm loads (a copy is
// already stored) take no lock and keep the ETag revalidation below.
const LOCK_PREFIX = "wrivy-assets-v1:";
function lockManager() {
  try {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    return locks && typeof locks.request === "function" ? locks : null;
  } catch {
    return null;
  }
}
export async function cachedFetch(url) {
  if (typeof caches === "undefined") return get(url);
  let cache, hit;
  try {
    cache = await caches.open(CACHE);
    hit = await cache.match(url);
  } catch {
    return get(url);
  }
  if (!hit) {
    const locks = lockManager();
    if (locks) {
      let entered = false;
      try {
        return await locks.request(LOCK_PREFIX + url, async () => {
          entered = true;
          // another worker may have stored it while this one waited
          const stored = await cache.match(url).catch(() => undefined);
          if (stored) return stored;
          return download(cache, url, undefined);
        });
      } catch (e) {
        // a failed download is the caller's error; a lock manager that does not
        // work falls through to a plain download
        if (entered) throw e;
      }
    }
  }
  return download(cache, url, hit);
}
async function download(cache, url, hit) {
  const etag = hit?.headers.get("etag");
  let r;
  try {
    r = await get(url, etag ? { headers: { "If-None-Match": etag }, cache: "no-store" } : undefined);
  } catch (e) {
    if (hit) return hit;
    throw e;
  }
  if (r.status === 304 && hit) return hit;
  if (r.ok && r.headers.get("etag")) {
    try {
      await cache.put(url, r.clone());
    } catch {}
  }
  return r;
}
