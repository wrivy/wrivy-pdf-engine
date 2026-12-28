// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Synthetic ground truth for paragraph sections and rows: each case states the
// sections a reader sees on the page and the exact text of every section.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {TextCollector,PageTextMap} from '../../runtime/engine/pdf/text-extract.mjs';

const face=(name,bold=false)=>({ascender:0.8,descender:-0.2,getName:()=>name,isBold:()=>bold,glyphAdvance:()=>0.5});
const body=face('Body'), strong=face('Body-Bold',true), serif=face('Serif');
// One painted text run: every glyph advances half an em.
const run=(text,x,y,{size=10,font=body}={})=>{
  const items=[...text].map((s,i)=>({x:x+i*size*0.5,y,gid:i,ucs:s.codePointAt(0),adv:0.5}));
  return {glyphs:{spans:[{font,trm:[size,0,0,-size],wmode:0,bidi:0,items}]},transform:[1,0,0,1,0,0]};
};
const page=paint=>{const sink=new TextCollector([0,0,600,800]);paint(sink);return new PageTextMap(sink);};
const sections=m=>{const out=[];let rows;m.visit({sectionStart(){rows=[];},rowStart(){rows.push('');},character(c){rows[rows.length-1]+=c.value;},sectionEnd(){out.push(rows.join('\n'));}});return out;};
const rowsOf=m=>{const out=[];m.visit({rowStart(){out.push('');},character(c){out[out.length-1]+=c.value;}});return out;};
// A paragraph of lines at a fixed pitch; the first line may be indented.
const lines=(s,texts,x,y,{pitch=12,indent=0,...o}={})=>texts.forEach((t,i)=>s.paintGlyphs(run(t,x+(i===0?indent:0),y+i*pitch,o)));

test('a heading in a larger size is its own section',()=>{
  const m=page(s=>{s.paintGlyphs(run('Overview',40,40,{size:18}));lines(s,['first body line here','second body line here','third line'],40,64);});
  assert.deepEqual(sections(m),['Overview','first body line here\nsecond body line here\nthird line']);
});
test('multi-level headings each stand alone between body paragraphs',()=>{
  const m=page(s=>{
    s.paintGlyphs(run('Chapter 1',40,40,{size:20}));
    s.paintGlyphs(run('1.1 Background',40,70,{size:14}));
    lines(s,['body text of one','body text of two'],40,90);
    s.paintGlyphs(run('1.2 Scope',40,124,{size:14}));
    lines(s,['scope line one','scope line two'],40,144);
  });
  assert.deepEqual(sections(m),['Chapter 1','1.1 Background','body text of one\nbody text of two','1.2 Scope','scope line one\nscope line two']);
});
test('a heading in the body size but a bold face is its own section',()=>{
  const m=page(s=>{s.paintGlyphs(run('Results and notes',40,40,{font:strong}));lines(s,['plain sentence one','plain sentence two'],40,52);});
  assert.deepEqual(sections(m),['Results and notes','plain sentence one\nplain sentence two']);
});
test('a line in another face of the same size starts a new section',()=>{
  const m=page(s=>{lines(s,['quoted serif line one','quoted serif line two'],40,40,{font:serif});lines(s,['plain sentence one','plain sentence two'],40,64);});
  assert.deepEqual(sections(m),['quoted serif line one\nquoted serif line two','plain sentence one\nplain sentence two']);
});
test('a clearly larger line gap separates paragraphs, also after a one-line paragraph',()=>{
  const m=page(s=>{
    lines(s,['A single line paragraph.'],40,40);
    lines(s,['next paragraph line one','next paragraph line two','next paragraph line 3'],40,60);
    lines(s,['last paragraph line one','last paragraph line two'],40,104);
  });
  assert.deepEqual(sections(m),['A single line paragraph.','next paragraph line one\nnext paragraph line two\nnext paragraph line 3','last paragraph line one\nlast paragraph line two']);
});
test('an indented first line starts a new paragraph at the same pitch',()=>{
  const m=page(s=>{
    lines(s,['First paragraph starts','and continues on here','to its end.'],40,40,{indent:15});
    lines(s,['Second paragraph starts','and ends on this line.'],40,76,{indent:15});
  });
  assert.deepEqual(sections(m),['First paragraph starts\nand continues on here\nto its end.','Second paragraph starts\nand ends on this line.']);
});
test('two columns sharing baselines are never merged into one row or section',()=>{
  const left=['left column text aa','left column text bb','left column text cc'], right=['right column one xx','right column two yy','right column 3 zz'];
  // Column-by-column painting with a 1.8 em gutter.
  let m=page(s=>{lines(s,left,40,40);lines(s,right,153,40);});
  assert.deepEqual(sections(m),[left.join('\n'),right.join('\n')]);
  // Row-by-row painting across both columns.
  m=page(s=>{for(let i=0;i<3;i++){s.paintGlyphs(run(left[i],40,40+i*12));s.paintGlyphs(run(right[i],153,40+i*12));}});
  assert.deepEqual(sections(m),[left.join('\n'),right.join('\n')]);
});
test('table cells stay separate sections',()=>{
  const cells=[['Name','Qty','Price'],['Apple','3','1.20'],['Pear','12','0.80']];
  const m=page(s=>cells.forEach((row,r)=>row.forEach((t,c)=>s.paintGlyphs(run(t,40+c*60,40+r*14)))));
  assert.deepEqual(sections(m).sort(),cells.flat().sort());
  assert.equal(rowsOf(m).length,9);
});
test('raised note markers stay in their row',()=>{
  const m=page(s=>{s.paintGlyphs(run('Gal',40,40));s.paintGlyphs(run('1',55.5,36,{size:6}));s.paintGlyphs(run(', Eich',58.5,40));});
  assert.deepEqual(rowsOf(m),['Gal1, Eich']);
});
test('a superscript and a subscript stacked on one symbol are read one after the other',()=>{
  const m=page(s=>{s.paintGlyphs(run('V',40,40));s.paintGlyphs(run('t',45.5,36,{size:6}));s.paintGlyphs(run('ref',45.5,43,{size:6}));s.paintGlyphs(run(' is',55,40));});
  assert.deepEqual(rowsOf(m),['Vt ref is']);
});
test('a painted space lying on the next glyph separates what it was painted between',()=>{
  const m=page(s=>{s.paintGlyphs(run('R ',40,40));s.paintGlyphs(run('102',44,40));});
  assert.deepEqual(rowsOf(m),['R 102']);
});
