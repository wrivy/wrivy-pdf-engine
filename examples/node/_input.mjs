// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Input for the examples: the file named on the command line, or a generated
// sample PDF (tests/fixtures/rich.mjs) so every example runs as is.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { richPdf } from "../../tests/fixtures/rich.mjs";

export function input() {
  const file = process.argv[2];
  return file ? new Uint8Array(fs.readFileSync(file)) : richPdf();
}
export function output(name) {
  const file = process.argv[3] ?? path.join(os.tmpdir(), name);
  return file;
}
