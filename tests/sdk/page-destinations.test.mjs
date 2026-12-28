// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { engine } from "./helpers.mjs";
import { writePdf } from "../fixtures/rich.mjs";

function chapters() {
  return writePdf([
    "<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [8 0 R 9 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
    "<< /Type /Outlines /First 6 0 R /Last 6 0 R /Count 2 >>",
    "<< /Title (Removed) /Parent 5 0 R /First 7 0 R /Last 7 0 R /Count 1 /Dest [4 0 R /Fit] >>",
    "<< /Title (Kept) /Parent 6 0 R /Dest [3 0 R /Fit] >>",
    "<< /Type /Annot /Subtype /Link /Rect [2 2 20 20] /A << /S /GoTo /D [4 0 R /Fit] >> >>",
    "<< /Type /Annot /Subtype /Link /Rect [5 5 30 30] /A << /S /URI /URI (https://example.com/) >> >>",
  ]);
}
test("a removed page does not leave empty link hit areas or dangling bookmarks", async () => {
  const sdk=await engine();
  for(const extract of [false,true]) {
    const input=sdk.open(chapters());
    try {
      if(!extract) input.deletePages([1]);
      const result=sdk.open(extract ? input.extractPages([0]) : input.save());
      try {
        assert.deepEqual(result.getOutline().map(x=>[x.title,x.dest?.page]), [["Kept",0]]);
        const links=result.listLinks({pages:[0]})[0].links;
        assert.equal(links.length,1); assert.equal(links[0].uri,"https://example.com/");
      } finally { result.close(); }
    } finally { input.close(); }
  }
});
