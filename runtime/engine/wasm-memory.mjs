// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Memory accounting for the engine. Documents live in the JavaScript heap;
// only the renderer (PDFium) runs in WebAssembly. An allocation the renderer's
// heap cannot satisfy becomes an ordinary, recoverable EngineMemoryError, and
// the heap size is exposed so the worker can keep its caches within budget.
import { rendererHeapBytes, setAllocationFailure } from "./pdf/render.mjs";

export class EngineMemoryError extends Error {
  constructor(size) {
    super(`The engine ran out of memory (allocating ${Math.round(size / 1048576)} MB failed)`);
    this.name = "EngineMemoryError";
  }
}
let hooked = false;
/** Make failed renderer allocations throw EngineMemoryError (called by the
 * worker). */
export function hookMalloc() {
  if (!hooked) setAllocationFailure((size) => new EngineMemoryError(size));
  return (hooked = true);
}
/** Current size of the WASM heap in bytes (it can grow but never shrinks). */
export const heapBytes = () => rendererHeapBytes();
