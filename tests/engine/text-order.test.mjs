// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { TextCollector, PageTextMap } from "../../runtime/engine/pdf/text-extract.mjs";
const face = { ascender: 1, descender: -0.2 };

test("written order keeps slanted letters and measured word gaps", () => {
  const d = new TextCollector([0,0,500,500]);
  const draw = (x,y,text) => d.paintGlyphs({ glyphs: { spans: [{ font:face, trm:[10,2,1,10], wmode:0, bidi:0,
    items:Array.from(text,(c,i)=>({x:x+5*i,y:y+i,gid:1,ucs:c.codePointAt(0),adv:0.5})) }] } });
  draw(0,20,"AB"); draw(14,22.8,"CD"); draw(0,50,"EF");
  d.close();
  assert.equal(new PageTextMap(d).plainText(),"AB CD\n\nEF\n\n");
});
