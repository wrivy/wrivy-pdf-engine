# Worker client

`PdfEngineWorker` runs the engine off the main thread: in a module Web Worker in browsers (Deno and Bun too), and in a `worker_threads` worker in Node. It has **the same method names, arguments and results** as `PdfEngine` / `PdfDocument`; every call returns a promise.

```js
import { PdfEngineWorker } from "wrivy-pdf-engine/worker-client";

const engine = await PdfEngineWorker.create({ rasterEncoding: "bmp", readerWorkers: 1 });
const doc = await engine.open(bytes, { password });            // bytes are transferred once
const page = await doc.analyzePage(0);
const r = await doc.editParagraph(
  { ...page.paragraphs[0], page: 0, ids: [page.paragraphs[0].id], runs },
  { deterministic: true, snapshot: { scale: 2 }, onBytes: (b) => persist(b) },
);
const [preview] = await r.revision.pages;                      // proxy properties are promises
await doc.close();
engine.terminate();
```

## Rules

- **Same surface.** `WorkerDocument` has every `PdfDocument` method. Properties become promises: `await doc.bytes`, `await doc.pageCount` (or `doc.getBytes()`, `doc.getPageCount()`). `doc.id` is a plain string.
- **Drafts and revisions** come back as `WorkerParagraphDraft`, `WorkerObjectDraft`, `WorkerFlowDraft` and `WorkerRevision` with the same methods; `draft.model`, `draft.page` and `revision.pages` are promises, `handle` is a plain string. Pass a proxy wherever a `HandleRef` is expected (`doc.warmPage(0, { revision })`).
- **Fonts.** Before each call the worker loads the fonts the call's text needs (script fonts and, unless `fontFetch: false`, downloaded fonts for missing glyphs). `fontFetch` can only be `false` (functions cannot cross the boundary). `engine.onFontNotice(fn)` subscribes to download notices.
- **Ordering.** Calls run in order per worker. `importFont`, `addFallbackFont` and `clearCaches` go to every worker.
- **`onBytes`** is called with the written file before a requested snapshot renders.
- **Determinism.** `{ deterministic: true }` writes the same bytes in a worker and in-process.

## Options

| Option | Default | Meaning |
|---|---|---|
| `workerUrl` | `src/worker.mjs` next to the client | Where the worker entry is served. |
| `runtimeUrl` | `runtime/` next to `src/` | Where `runtime/` is served (CDN or custom path). |
| `fontBaseUrl` | `runtime/fonts/` | Where the bundled script / fallback fonts are served, when not next to the runtime. |
| `fontFetch` | downloads allowed | `false` disables downloads of missing-glyph fonts. |
| `fonts`, `historyLimit` | as in-process | Passed to the engine inside the worker. |
| `rasterEncoding` | `"rgba"` | `"bmp"`: rasters arrive as `{ width, height, bmp: Blob }` (uncompressed 32-bit BMP, decodes fast into an `<img>`). |
| `readerWorkers` | `0` | `1`: a second worker renders pages, stamp previews and object sprites while the main one writes. It reloads a document after each write. |
| `autoRestart` | `true` | After a WebAssembly trap (`ENGINE_CRASHED`) start a new worker and replay imported fonts. Documents, drafts and revisions open at that time reject with `ENGINE_CRASHED`; reopen them. |

## Errors

Rejections are the same typed errors as in-process (`PdfEngineError` subclasses with `code`). Calls pending when `terminate()` runs reject with `WORKER_TERMINATED`; calls on a closed document or released draft reject with `DRAFT_CLOSED`.

## Node

In Node the client starts a `worker_threads` worker. It keeps the process alive only while calls are pending, so a script that forgets `terminate()` still exits; call `terminate()` anyway when you are done.

## Protocol

The wire protocol is internal and versioned (`v: 1`): `{ v, id, target: "engine" | <object id>, method, args }` → `{ id, result } | { id, early } | { id, error } | { notice } | { ready }`. The worker dispatches only the method names of the public API; there is no generic dispatch.

## Loading failures

The worker entry (`src/worker.mjs`) loads the worker body with a dynamic import. When a module cannot be downloaded (offline, a proxy refusing requests), `PdfEngineWorker.create()` rejects with `UNSUPPORTED` and the failure in `detail`, instead of waiting for a worker that never starts. Such a worker is not restarted; call `create()` again when the network is back.

## Hosting the runtime

In a browser, serve two directories of the package as static files:

- `src/` (the worker entry and the code it imports): pass `workerUrl` pointing at its `worker.mjs`;
- `runtime/` (the kernel modules in `engine/`, `NotoSansSC.ttf`, and the fonts in `fonts/`): pass `runtimeUrl` pointing at that directory. The worker imports `engine/*.mjs` and fetches `NotoSansSC.ttf` relative to it (large files go through Cache Storage with ETag revalidation). Use `fontBaseUrl` when `fonts/` is served elsewhere.

```js
const engine = await PdfEngineWorker.create({
  workerUrl: "/pdf-engine/src/worker.mjs",
  runtimeUrl: "/pdf-engine/runtime/",
  rasterEncoding: "bmp",
});
```

The runtime is not a module export of the package: copy it from the installed package directory (`require.resolve("wrivy-pdf-engine/package.json")`).
