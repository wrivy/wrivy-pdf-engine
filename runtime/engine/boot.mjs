// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Entry point of the editing kernel worker: loads worker.mjs with a dynamic import and
 * tells the main thread when loading fails. If any file in the module graph fails to
 * download (for example a gateway rate limit returning 429, or a network glitch), a
 * Firefox module worker fires no error event, the worker never sends ready, and the
 * caller waits forever. Both browsers report a failed dynamic import. worker.mjs sends
 * ready itself once it has loaded.
 */
import("./worker.mjs").catch((e) =>
  self.postMessage({ initError: String(e?.message || e) }),
);
