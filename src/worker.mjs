// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Worker entry of the worker client (src/worker-client.mjs).
//
// The worker body is loaded with a dynamic import so that a module that fails
// to download (offline, a proxy refusing requests) is reported to the client
// as { initError } instead of leaving it waiting: some browsers fire no error
// event for a module worker whose module graph fails to load.
import("./internal/worker-main.mjs").catch(async (e) => {
  const message = String(e?.message || e);
  if (typeof self !== "undefined" && typeof self.postMessage === "function" && typeof window === "undefined") self.postMessage({ initError: message });
  else {
    const { parentPort } = await import("node:worker_threads");
    parentPort?.postMessage({ initError: message });
  }
});
