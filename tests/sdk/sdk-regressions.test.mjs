// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// SDK regression tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PdfEngine } from "../../src/index.mjs";
import { PdfEngineWorker } from "../../src/worker-client.mjs";
import { INTERNAL } from "../../src/internal/shared.mjs";
import { richPdf, syntheticPdf, rejectsCode, throwsCode } from "./helpers.mjs";

test("editLinks ends with a fast working save, like the other interactive writes", async () => {
  const e = await PdfEngine.create({ fontFetch: false });
  try {
    const doc = e.open(richPdf());
    const cache = e[INTERNAL].cache;
    cache.lastWorking = null;
    const r = doc.editLinks([{ page: 0, type: "update", id: 0, target: { url: "https://example.org/y" } }]);
    assert.equal(r.changed, true);
    assert.equal(cache.lastWorking, doc.bytes, "editLinks is a working-save write");
    assert.equal(doc.listLinks({ pages: [0] })[0].links[0].uri, "https://example.org/y");
  } finally {
    e.dispose?.();
  }
});

test("listObjects / renderObjectSprites reuse the cached parse and leave other reads unchanged", async () => {
  const e = await PdfEngine.create({ fontFetch: false });
  try {
    const bytes = richPdf();
    const base = e.open(bytes);
    const analysis = JSON.stringify(base.analyzePage(0));
    const image = base.renderPage(0, { scale: 1 });
    const det = base.listObjects(0, { preview: false, deterministic: true });
    await base.close?.();
    e.clearCaches();

    // count the kernel's parses (documents take the kernel object when they are created)
    const K = e[INTERNAL].K;
    const E = K.E;
    let opens = 0;
    K.E = new Proxy(E, { get: (t, k) => (k === "open" ? (...a) => (opens++, t.open(...a)) : t[k]) });
    const doc = e.open(bytes);
    opens = 0;
    try {
      const a = doc.listObjects(0, { preview: false });
      const b = doc.listObjects(0);
      const s = doc.renderObjectSprites(0, { scale: 0.5, ids: [0] });
      assert.equal(opens, 0, "no new parse per call on a cached document");
      assert.equal(a.objects.length, det.objects.length);
      assert.deepEqual(
        a.objects.map((o) => o.kind),
        det.objects.map((o) => o.kind),
      );
      assert.equal(b.objects.length, a.objects.length);
      assert.equal(s.sprites.length, 1);
      // a deterministic call still parses privately (deterministic replay)
      doc.listObjects(0, { preview: false, deterministic: true });
      assert.equal(opens, 1);
    } finally {
      K.E = E;
    }
    assert.equal(JSON.stringify(doc.analyzePage(0)), analysis, "analysis after an object listing is unchanged");
    assert.deepEqual(doc.renderPage(0, { scale: 1 }), image, "render after an object listing is unchanged");
  } finally {
    e.dispose?.();
  }
});

test("a released revision drops its page images", async () => {
  const e = await PdfEngine.create({ fontFetch: false });
  try {
    const doc = e.open(syntheticPdf());
    const rev = doc.createRevision([0], { scale: 0.5 });
    assert.equal(rev.pages.length, 1);
    rev.release();
    assert.deepEqual(rev.pages, []);
    assert.equal(rev.renderRegion(0, { scale: 1, clip: [0, 0, 10, 10] }), null);
  } finally {
    e.dispose?.();
  }
});

test("an encrypted merge source without its password keeps the engine's message as cause", async () => {
  const e = await PdfEngine.create({ fontFetch: false });
  try {
    const enc = e.open(richPdf()).saveEncrypted({ userPassword: "pw" });
    const err = throwsCode(() => e.open(syntheticPdf()).insertPagesFrom(enc, { at: 0 }), "PASSWORD_REQUIRED");
    assert.ok(err.cause instanceof Error && err.cause.message.length > 0);
  } finally {
    e.dispose?.();
  }
});

test("a deleted paragraph is reported as stale content (NOT_FOUND, StaleContentError)", async () => {
  const e = await PdfEngine.create({ fontFetch: false });
  try {
    const doc = e.open(syntheticPdf());
    const p = doc.analyzePage(0).paragraphs[0];
    const err = throwsCode(
      () => doc.editTextSpan({ ...p, page: 0, ids: [987654] }, { start: 0, length: 1, replacement: "x" }),
      "NOT_FOUND",
    );
    assert.equal(err.name, "StaleContentError");
  } finally {
    e.dispose?.();
  }
});

test("a restart whose worker fails to load is tried again on the next call", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrivy-restart-"));
  const flag = path.join(dir, "blocked");
  const main = fileURLToPath(new URL("../../src/internal/worker-main.mjs", import.meta.url));
  // a worker entry that refuses to load while the flag file exists (a failed download)
  fs.writeFileSync(
    path.join(dir, "worker.mjs"),
    `import fs from "node:fs";
import { parentPort } from "node:worker_threads";
if (fs.existsSync(${JSON.stringify(flag)})) parentPort.postMessage({ initError: "blocked" });
else await import(${JSON.stringify(new URL(`file://${main}`).href)});
`,
  );
  const w = await PdfEngineWorker.create({ fontFetch: false, workerUrl: new URL(`file://${path.join(dir, "worker.mjs")}`) });
  try {
    const doc = await w.open(syntheticPdf());
    assert.equal(await doc.pageCount, 2);
    fs.writeFileSync(flag, "");
    await rejectsCode(w.__simulateCrash(), "ENGINE_CRASHED");
    await rejectsCode(w.open(syntheticPdf()), "UNSUPPORTED");
    fs.rmSync(flag);
    const again = await w.open(syntheticPdf());
    assert.equal(await again.pageCount, 2, "the engine recovers once the worker loads again");
    await rejectsCode(doc.analyzePage(0), "ENGINE_CRASHED");
  } finally {
    w.terminate();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("insert positions stay strict in the SDK (the editor normalizes its own -1)", async () => {
  const doc = (await PdfEngine.create({ fontFetch: false })).open(syntheticPdf());
  throwsCode(() => doc.insertBlankPage(-1), "PAGE_OUT_OF_RANGE");
  assert.equal(doc.insertBlankPage(doc.pageCount).pageCount, 3);
});
