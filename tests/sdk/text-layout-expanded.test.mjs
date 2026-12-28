// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PdfEngine } from "../../src/index.mjs";
const engine = await PdfEngine.create({fontFetch:false});
if(process.env.TEXT_LAYOUT_TEST_FONT) engine.addFallbackFont('TestNotoKorean',fs.readFileSync(process.env.TEXT_LAYOUT_TEST_FONT));
const ascii = s => Buffer.from(s,'ascii');
const stream = s => '<< /Length '+ascii(s).length+' >>\nstream\n'+s+'\nendstream';
function pdf({content='',rotation=0,extraResources='',extras=[],toUnicode=null,font="Helvetica",w=600,h=800}={}) {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Rotate ${rotation} /Resources << /Font << /F 5 0 R >> ${extraResources} >> /Contents 4 0 R >>`,
    stream(content),
    '<< /Type /Font /Subtype /Type1 /BaseFont /'+font+' /Encoding /WinAnsiEncoding'+(toUnicode?' /ToUnicode 6 0 R':'')+' >>',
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
// Inputs are authored here, with expected strings independently specified by the PDF content.
// Geometry assertions use display-space bounds/translation and do not assume any grouping heuristic.
function reopened(d,fn){const saved=engine.open(d.save());try{fn(saved)}finally{saved.close()}}
function png(d,scale=.35){const p=d.renderPage(0,{scale});assert.deepEqual([...p.slice(0,8)],[137,80,78,71,13,10,26,10]);}
function raster(d,scale){const r=d.renderPageRaster(0,{scale});assert.ok(r.width>0&&r.height>0);assert.equal(r.pixels.length,r.width*r.height*4);}
const asciiStyle={font:'Helvetica',size:14,color:'#000000',bold:false,italic:false};
const normalized=s=>compact(s).normalize('NFC');
const hexText=s=>Buffer.from(s,'ascii').toString('hex');
for(const rotation of [0,90,180,270])for(const zoom of [.5,1,1.7,2.4]){
 test(`page rotation ${rotation}, CTM scale ${zoom} preserves human-readable phrase plus search and render`,()=>close(open({
  rotation,content:`q ${zoom} 0 0 ${zoom} 65 130 cm BT /F 12 Tf 5 35 Td (Scale ${rotation}) Tj ET Q`
 }),d=>{
  const q=`Scale ${rotation}`;assert.equal(compact(text(d)),q);match(d,q);
  raster(d,.35);png(d);reopened(d,r=>{assert.equal(compact(text(r)),q);match(r,q)});
 }));
}
for(const font of ['Helvetica','Helvetica-Bold','Courier','Times-Roman'])for(const kind of ['single','separate','spacing','multi']){
 test(`base-14 font ${font}: ${kind} content operators preserve the input text`,()=>{
  const snippets={
   single:'BT /F 15 Tf 60 680 Td (ALPHABET) Tj ET',
   separate:'BT /F 15 Tf 60 680 Td (ALPHA) Tj (BET) Tj ET',
   spacing:'BT /F 15 Tf 60 680 Td [(ALPHA) 0 (BET)] TJ ET',
   multi:'BT /F 15 Tf 60 680 Td (ALPHA) Tj (BET) Tj ET\nBT /F 15 Tf 60 600 Td (SAMPLE) Tj ET'
  };
  close(open({font,content:snippets[kind]}),d=>{
   assert.equal(compact(text(d)),kind==='multi'?'ALPHABET SAMPLE':'ALPHABET');
   match(d,'ALPHABET');if(kind==='multi')match(d,'SAMPLE');
   const a=d.analyzePage(0,{fonts:false});a.paragraphs.forEach(p=>rect(p.rect,[a.width,a.height]));
   png(d);
  });
 });
}
const languageCases=[
 ['Chinese','\u6C49\u5B57\u6D4B\u8BD5 ABC 123','ltr','horizontal-tb'],
 ['Japanese','\u65E5\u672C\u8A9E\u304B\u306A\u30AB\u30CA ABC 567','ltr','horizontal-tb'],
 ['Korean','\uD55C\uAE00 \uC2DC\uD5D8 ABC 345','ltr','horizontal-tb'],
 ['Arabic','مرحبا 456 (ABC) بالعالم','rtl','horizontal-tb'],
 ['Hebrew','שלום 789 (XYZ) עולם','rtl','horizontal-tb'],
 ['Hindi','हिन्दी क़ि भाषा 123','ltr','horizontal-tb'],
 ['Bengali','বাংলা ভাষা ABC 123','ltr','horizontal-tb'],
 ['Tamil','தமிழ் கௌ ABC 123','ltr','horizontal-tb'],
 ['Thai','ภาษาไทย ABC 123','ltr','horizontal-tb'],
 ['Greek','Ελληνικά ABC 123','ltr','horizontal-tb'],
 ['Cyrillic','Русский ABC 123','ltr','horizontal-tb'],
 ['vertical CJK right-to-left','\u65E5\u672C\u8A9EABC\u7E26\u66F8\u304D','ltr','vertical-rl'],
 ['vertical CJK left-to-right','\u4E2D\u6587ABC\u7AD6\u6392','ltr','vertical-lr'],
 ['combining and ligature','office ffi cafe\u0301','ltr','horizontal-tb'],
];
for(const [name,s,direction,writingMode] of languageCases){
 test(`native layout ${name}: round-trip Unicode, render and search`,{skip:name==='Korean'&&!process.env.TEXT_LAYOUT_TEST_FONT?'requires optional locally installed Korean font (see TEXT_LAYOUT_TEST_FONT)':false,todo:name==='vertical CJK left-to-right'?'Known limitation of the text layout: vertical-lr native text is extracted with a row break between characters.':false},async()=>{
  await engine.prepareText(s);
  close(engine.createDocument({pageSize:{width:600,height:800}}),d=>{
   d.insertTextBox({page:0,x:35,y:35,width:500,frameHeight:500,angle:0,lineHeight:35,baseline:23,align:'left',direction,writingMode,nativeLayout:true,complexLayout:true,runs:[{text:s,style:{...asciiStyle,font:'NotoSans',size:20}}]});
   reopened(d,r=>{
    const v=r.analyzePage(0).paragraphs.map(p=>p.text).join('');
    assert.equal(v,s);
    assert.ok(normalized(text(r)).includes(normalized(s)),s);
    const query=s.match(/ABC|XYZ|123|456|789|567|345|ffi/u)?.[0]??s;
    match(r,query,count(s,query));png(r);raster(r,.5);
   });
  });
 });
}
for(const [name,operator,expected] of [
 ['hex glyphs','<414243> Tj','ABC'],
 ['escaped PDF string','(A\\(B\\)C) Tj','A(B)C'],
 ['octal character escapes','(A\\102C) Tj','ABC'],
 ['split literal and hex','(AL) Tj <504841> Tj','ALPHA'],
 ['literal explicit spaces','(One two) Tj','One two'],
 ['TJ array and word gap','[(One) -550 (two)] TJ','One two'],
 ['character-spacing positive','0.5 Tc (GAP) Tj','GAP'],
 ['horizontal text scaling','75 Tz (SCALE) Tj','SCALE']
]){
 test(`PDF operators ${name}: no lost or extra characters across boundaries`,()=>close(open({content:`BT /F 14 Tf 50 700 Td ${operator} ET`}),d=>{
  assert.equal(compact(text(d)),expected);match(d,expected);png(d);
 }));
}
for(const [i,before,after] of [
 [1,'Edit alpha','Edit omega'],[2,'First item','Last item'],[3,'Two words','New words'],
 [4,'Record 123','Record 456'],[5,'CODE ABC','CODE XYZ'],[6,'Sample file','Saved file']
]){
 test(`edit save reopen transaction ${i} must preserve surrounding object and searchable replacement`,()=>close(open({content:draw(50,720,before)+'\n'+draw(50,620,'NEVER ALTER')}),d=>{
  const m=d.analyzePage(0).paragraphs.find(p=>p.text===before);assert.ok(m,before);
  const old=d.bytes.slice();
  assert.throws(()=>d.editParagraph({...m,page:0,ids:[m.id],runs:[{text:after,style:m.runs[0].style}]},{expectText:'wrong'}));
  assert.deepEqual(d.bytes,old);
  const result=d.editParagraph({...m,page:0,ids:[m.id],runs:[{text:after,style:m.runs[0].style}]},{expectText:before});
  assert.equal(result.changed,true);
  reopened(d,r=>{
   assert.equal(r.findText(before).total,0);match(r,after);match(r,'NEVER ALTER');png(r);raster(r,.5);
  });
 }));
}
for(const [i,clip] of [[1,[0,0,500,700]],[2,[20,10,580,780]],[3,[30,30,550,760]],[4,[40,35,590,790]]]){
 test(`crop ${i}: visible text survives crop/save and remains searchable in display coordinates`,()=>close(open({content:draw(100,650,'Visible crop text')}),d=>{
  d.cropPages([0],clip);
  reopened(d,r=>{
   const sz=r.getPageSize(0);assert.ok(Math.abs(sz.width-(clip[2]-clip[0]))<1&&Math.abs(sz.height-(clip[3]-clip[1]))<1);
   match(r,'Visible crop text');png(r);raster(r,.5);
  });
 }));
}
for(const [i,s] of [[1,'Recognized alpha'],[2,'Document number 123'],[3,'OCR text line'],[4,'Invisible text layer']]){
 test(`OCR ${i}: add supplied OCR text to synthetic page, save and find`,()=>close(open({content:'0.92 g 30 30 500 700 re f'}),d=>{
  const before=d.renderPageRaster(0,{scale:.5}).pixels;
  assert.equal(d.findText(s).total,0);
  const r=d.addTextLayer([{page:0,lines:[{text:s,rect:[50,60,280,90]}]}]);
  assert.ok(r.added>0);
  reopened(d,saved=>{
   match(saved,s);assert.ok(normalized(text(saved)).includes(normalized(s)));
   const after=saved.renderPageRaster(0,{scale:.5}).pixels;
   assert.deepEqual(after,before,'invisible OCR layer should preserve rendered page pixels');
  });
 }));
}

test('font-independent Korean ToUnicode: logical Hangul extraction, search and save/reopen',()=>{
 const cmap='/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /IndependentHangul def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n5 beginbfchar\n<41> <D55C>\n<42> <AE00>\n<43> <0020>\n<44> <C2DC>\n<45> <D5D8>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend end';
 close(open({content:'BT /F 15 Tf 100 700 Td <4142434445> Tj ET',toUnicode:cmap}),d=>{
  assert.equal(compact(text(d)),'\uD55C\uAE00 \uC2DC\uD5D8');match(d,'\uD55C\uAE00');match(d,'\uC2DC\uD5D8');
  reopened(d,r=>{assert.equal(compact(text(r)),'\uD55C\uAE00 \uC2DC\uD5D8');match(r,'\uD55C\uAE00');match(r,'\uC2DC\uD5D8');png(r);});
 });
});
