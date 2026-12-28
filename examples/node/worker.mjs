// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// node examples/node/worker.mjs [in.pdf]
// The same API off the main thread (a worker thread in Node, a Web Worker in browsers).
import { PdfEngineWorker } from "../../src/worker-client.mjs"; // "wrivy-pdf-engine/worker-client"
import { input } from "./_input.mjs";

const engine = await PdfEngineWorker.create({ fontFetch: false });
try {
  const doc = await engine.open(input());
  console.log(`${await doc.pageCount} pages`);
  const page = await doc.analyzePage(0);
  const p = page.paragraphs[0];
  const r = await doc.editParagraph(
    { ...p, page: 0, ids: [p.id], runs: [{ text: "Edited in a worker, مرحبا", style: p.runs[0].style }] },
    { snapshot: { scale: 1 } },
  );
  const [shot] = await r.revision.pages;
  // one-page revisions carry a raster (PNG bytes when several pages are published)
  const size = shot.image instanceof Uint8Array ? `${shot.image.length} PNG bytes` : `${shot.image.width}×${shot.image.height} raster`;
  console.log(`changed pages ${r.changedPages}; snapshot of page ${shot.page}: ${size}`);
  await r.revision.release();
  const png = await doc.renderPage(0, { scale: 0.5 });
  console.log(`rendered ${png.length} PNG bytes; saved ${(await doc.save()).length} bytes`);
} finally {
  engine.terminate();
}
