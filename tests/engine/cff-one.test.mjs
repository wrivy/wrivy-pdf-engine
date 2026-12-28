// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { parseCFF } from "../../runtime/engine/pdf/font/cff.mjs";

test("embedded Type 1 programs in CFF provide metrics and bounds", () => {
  const idx = bytes => [0,1,1,1,bytes.length+1,...bytes];
  const program = [139,248,136,13,149,159,21,169,179,5,14]; // 500 width, line from (10,20) to (40,60)
  const cff = new Uint8Array([1,0,4,4,...idx([65]),...idx([140,12,6,163,17]),0,0,0,0,...idx(program)]);
  const font = parseCFF(cff);
  assert.equal(font.width(0),500);
  assert.deepEqual(font.glyphBBox(0),[10,20,40,60]);
});
