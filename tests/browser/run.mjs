// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Browser check of the worker client: node tests/browser/run.mjs
// Needs Playwright's Chromium (npx playwright install chromium-headless-shell).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const playwright = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const { chromium } = playwright.chromium ? playwright : playwright.default;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const types = { ".mjs": "text/javascript", ".js": "text/javascript", ".html": "text/html", ".wasm": "application/wasm", ".json": "application/json" };
const server = http.createServer((req, res) => {
  const p = path.join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!p.startsWith(root + path.sep) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": types[path.extname(p)] || "application/octet-stream" });
  fs.createReadStream(p).pipe(res);
}).listen(0);
const port = server.address().port;
const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
try {
  const page = await browser.newPage();
  page.on("console", (m) => process.env.VERBOSE && console.log("[page]", m.text()));
  await page.goto(`http://127.0.0.1:${port}/tests/browser/worker-page.html`);
  await page.waitForFunction(() => typeof window.run === "function");
  const r = await page.evaluate(() => window.run());
  console.log(JSON.stringify(r));
  if (!r.edited || !r.revision || !r.bmp || r.errorCode !== "PAGE_OUT_OF_RANGE" || r.pages < 1 || r.pngBytes < 1000) process.exit(1);
  console.log("browser worker: ok");
} finally {
  await browser.close();
  server.close();
}
