// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from "node:test";
import assert from "node:assert/strict";
import { PdfEngine } from "../../src/index.mjs";
const engine = await PdfEngine.create({fontFetch:false});
const ascii = s => Buffer.from(s,'ascii');
const stream = s => '<< /Length '+ascii(s).length+' >>\nstream\n'+s+'\nendstream';
function pdf({content='',rotation=0,extraResources='',extras=[],toUnicode=null,w=600,h=800}={}) {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Rotate ${rotation} /Resources << /Font << /F 5 0 R >> ${extraResources} >> /Contents 4 0 R >>`,
    stream(content),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding'+(toUnicode?' /ToUnicode 6 0 R':'')+' >>',
    ...(toUnicode?[stream(toUnicode)]:[]), ...extras,
  ];
  let b='%PDF-1.7\n'; const offsets=[0];
  objs.forEach((v,i)=>{offsets.push(ascii(b).length);b+=(i+1)+' 0 obj\n'+v+'\nendobj\n'});
  const xref=ascii(b).length;
  b+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  return ascii(b);
}
const draw=(x,y,s,size=14)=>`BT /F ${size} Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET`;
const open=opts=>engine.open(pdf(opts));
const text=d=>d.extractText().replace(/^--- 1 ---\n/,'').trim();
const compact=s=>s.replace(/\s+/gu,' ').trim();
const rect=(r,[w,h])=>{
  assert.equal(r.length,4); assert.ok(r.every(Number.isFinite));
  assert.ok(r[0]<=r[2]&&r[1]<=r[3],JSON.stringify(r));
  assert.ok(r[0]>=-2&&r[1]>=-2&&r[2]<=w+2&&r[3]<=h+2,JSON.stringify(r));
};
const close = (d,fn)=>{try{return fn(d)}finally{d.close()}};
const count=(s,t)=>s.split(t).length-1;
function match(d,needle,n=1){
 const r=d.findText(needle,{matchCase:true});
 assert.equal(r.total,n,needle);
 for(const m of r.matches){assert.equal(m.page,0); assert.ok(m.rects.length>0,needle); m.rects.forEach(x=>rect(x,[d.getPageSize(0).width,d.getPageSize(0).height]));}
 return r;
}
test('empty, page geometry and no matches',()=>close(open({content:'10 10 20 20 re f'}),d=>{
 assert.equal(text(d),''); assert.equal(d.analyzePage(0).paragraphs.length,0); assert.equal(d.findText('nothing').total,0);
}));
test('separate paint objects: no missing, duplicated, or invented letters; actual word gaps',()=>close(open({content:[draw(50,720,'First'),draw(98,720,'word'),draw(50,680,'Second line'),draw(50,580,'Separate paragraph')].join('\n')}),d=>{
 assert.equal(compact(text(d)),'First word Second line Separate paragraph');
 for(const s of ['First','word','Second line','Separate paragraph'])match(d,s);
 const m=d.analyzePage(0,{fonts:false}); assert.ok(m.paragraphs.length>0);
 for(const p of m.paragraphs)rect(p.rect,[m.width,m.height]);
 assert.equal(count(text(d),'word'),1);
}));
test('TJ spacing and split operators preserve adjoining characters',()=>close(open({content:'BT /F 14 Tf 50 700 Td [(AL) 0 (PHA)] TJ 0 -35 Td (BR) Tj (AVO) Tj 0 -35 Td [(ONE) -500 (TWO)] TJ ET'}),d=>{
 assert.match(compact(text(d)),/ALPHA BRAVO ONE TWO/);
 for(const q of ['ALPHA','BRAVO','ONE','TWO'])match(d,q);
}));
test('nontext objects and Form XObject preserve repeated instances without leaking unrelated text',()=>close(open({content:[draw(50,700,'Main'), 'q 1 0 0 1 50 550 cm /X Do Q','10 20 30 40 re f','q 1 0 0 1 50 400 cm /X Do Q'].join('\n'), extraResources:'/XObject << /X 6 0 R >>',extras:[stream('BT /F 14 Tf 0 0 Td (Formword) Tj ET').replace('<< /Length','<< /Type /XObject /Subtype /Form /BBox [0 0 150 50] /Resources << /Font << /F 5 0 R >> >> /Length')]}),d=>{
 assert.equal(count(text(d),'Formword'),2);match(d,'Formword',2);match(d,'Main');
 const r=match(d,'Formword',2).matches.map(m=>m.rects[0]);
 assert.notDeepEqual(r[0],r[1]);
}));
test('all four page rotations keep text and display-space search geometry',()=>{
 for(const rotation of [0,90,180,270])close(open({rotation,w:600,h:800,content:draw(70,700,'Rotated reference')}),d=>{
  assert.equal(compact(text(d)),'Rotated reference'); const r=match(d,'reference');
  assert.equal(d.getPageSize(0).width,rotation%180?800:600);
  assert.ok(r.matches[0].rects.length);
 });
});
test('non-horizontal text transforms keep sequence and finite geometry',()=>close(open({content:'BT /F 14 Tf 0.866 0.5 -0.5 0.866 100 650 Tm (Diagonal) Tj ET\nBT /F 14 Tf 0 1 -1 0 300 300 Tm (Vertical) Tj ET'}),d=>{
 for(const q of ['Diagonal','Vertical']){assert.equal(count(text(d),q),1);match(d,q);}
}));
test('ToUnicode supports multicode-point ligatures and supplementary-plane scalar values',()=>{
 const cmap='/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /IndependentUCS def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n5 beginbfchar\n<41> <4E2D>\n<42> <6587>\n<43> <00660069>\n<44> <D83DDE00>\n<45> <00650301>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend end';
 close(open({content:'BT /F 15 Tf 100 700 Td <4142434445> Tj ET',toUnicode:cmap}),d=>{
  const got=text(d).replace(/\s/gu,'');
  assert.equal(got,'\u4E2D\u6587fi😀e\u0301');
  for(const q of ['\u4E2D\u6587','fi','😀'])match(d,q);
 });
});
test('save/edit/reopen preserves intended selection and unrelated content',()=>{
 const d=open({content:draw(50,720,'Unique target')+'\n'+draw(50,620,'Untouched line')});
 let reopened;
 try{
  match(d,'Unique target');match(d,'Untouched line');
  const p=d.analyzePage(0).paragraphs.find(p=>p.text.includes('Unique target'));
  assert.ok(p);
  assert.equal(d.editParagraph({...p,page:0,ids:[p.id],runs:[{text:'Fresh target',style:p.runs[0].style}]},{expectText:p.text}).changed,true);
  reopened=engine.open(d.save()); match(reopened,'Fresh target'); match(reopened,'Untouched line');
  assert.equal(reopened.findText('Unique target').total,0);
 }finally{reopened?.close();d.close();}
});
test('seeded text geometry and object-splitting property (32 cases)',()=>{
 let state=0x5ca1ab1e; const rand=()=>((state=(Math.imul(1664525,state)+1013904223)>>>0)/4294967296);
 for(let i=0;i<32;i++){
  const word=Array.from({length:5+Math.floor(rand()*10)},()=>String.fromCharCode(65+Math.floor(rand()*26))).join('');
  const x=40+Math.floor(rand()*200), y=300+Math.floor(rand()*300), size=9+Math.floor(rand()*20);
  const mid=1+Math.floor(rand()*(word.length-1));
  const baseline=draw(x,y,word,size);
  const split=`BT /F ${size} Tf ${x} ${y} Td (${word.slice(0,mid)}) Tj (${word.slice(mid)}) Tj ET`;
  const d1=open({content:baseline}); const d2=open({content:split});
  try {assert.equal(compact(text(d1)),word);assert.equal(compact(text(d2)),word);match(d1,word);match(d2,word);}
  finally{d1.close();d2.close();}
 }
});
test('Unicode logical order round-trip through native SDK layout',async()=>{
 for(const [s,direction,writingMode] of [
  ['\u4E2D\u6587\u6587\u672C ABC 789','ltr','horizontal-tb'],
  ['مرحبا 456 (ABC) بالعالم','rtl','horizontal-tb'],
  ['שלום 789 (XYZ) עולם','rtl','horizontal-tb'],
  ['हिन्दी क़ि বাংলা কো','ltr','horizontal-tb'],
  ['\u65E5\u672C\u8A9EABC\u7E26\u66F8\u304D','ltr','vertical-rl']
 ]){
  await engine.prepareText(s);
  let d=engine.createDocument({pageSize:{width:600,height:800}}), reopened;
  try{
   d.insertTextBox({page:0,x:35,y:35,width:500,frameHeight:500,angle:0,lineHeight:35,baseline:23,align:'left',direction,writingMode,nativeLayout:true,complexLayout:true,runs:[{text:s,style:{font:'NotoSans',size:20,color:'#000000',bold:false,italic:false}}]});
   reopened=engine.open(d.save());
   const visible=reopened.analyzePage(0).paragraphs.map(p=>p.text).join('');
   assert.equal(visible,s); assert.ok(compact(text(reopened)).normalize('NFC').includes(compact(s).normalize('NFC')),s);
   assert.ok(reopened.renderPage(0,{scale:.5}).length>100);
  }finally{reopened?.close();d.close();}
 }
});
test('line separators must not fuse distinct baselines',()=>close(open({content:[draw(50,720,'High line'),draw(50,660,'Low line')].join('\n')}),d=>{
 assert.match(text(d),/High line[^\S\n]*\n+[\s]*Low line/);
 const [a,b]=['High line','Low line'].map(q=>match(d,q).matches[0].rects[0]);
 assert.ok(a[3]<b[1]);
}));
test('search boxes translate with the same PDF-space movement',()=>{
 const d1=open({content:draw(80,700,'Translate')}); const d2=open({content:draw(117,656,'Translate')});
 try{
  const a=match(d1,'Translate').matches[0].rects[0]; const b=match(d2,'Translate').matches[0].rects[0];
  const delta=[37,44,37,44];
  a.forEach((v,i)=>assert.ok(Math.abs((b[i]-v)-delta[i])<0.5,`component ${i} difference ${b[i]-v}`));
 }finally{d1.close();d2.close();}
});
test('actual text metadata is a logical replacement, not additional painted content (PDF standard)',()=>close(open({content:'/Span << /ActualText <FEFF4E2D6587> >> BDC '+draw(50,720,'AB')+' EMC'}),d=>{
 assert.equal(compact(text(d)),'\u4E2D\u6587');
 match(d,'\u4E2D\u6587');
}));
