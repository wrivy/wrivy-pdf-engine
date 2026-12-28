#!/usr/bin/env node
// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Runs every example in examples/node/ (they generate their own input).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../examples/node");
let failed = 0;
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".mjs") && !n.startsWith("_")).sort()) {
  process.stdout.write(`\n▶ ${f}\n`);
  try {
    execFileSync(process.execPath, [path.join(dir, f)], { stdio: "inherit", timeout: 120000 });
  } catch {
    failed++;
    console.error(`✖ ${f} failed`);
  }
}
if (failed) process.exit(1);
console.log("\nall examples ran");
