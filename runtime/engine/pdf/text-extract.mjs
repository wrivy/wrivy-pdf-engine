// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Text layout: groups decoded, positioned glyphs into rows and sections and
// serializes them as plain text, JSON frames or visitor callbacks.
// Follows the public specifications ISO 32000-1:2008 §9.4 (text objects, text
// matrices, writing mode), §9.10 (mapping character codes to Unicode) and
// §14.9.4 (ActualText replacement), and Unicode UAX #9 (bidirectional order),
// UAX #29 (grapheme clusters) and UAX #50 (vertical text orientation). Reading
// order and section grouping in untagged PDF are not specified by these
// standards; the tolerances used here are this module's own heuristics.
// This module consumes decoded and positioned glyphs, rather than PDF streams.
import { CanvasSink } from './canvas-sink.mjs';
import { Affine } from './geometry.mjs';
import { toSRGB } from './icc.mjs';
const EPS = 1e-8;
const I = [1,0,0,1,0,0];
const finite = n => Number.isFinite(n);
const num = (n, fallback=0) => finite(n) ? n : fallback;
const clamp = (x,lo,hi) => Math.max(lo,Math.min(hi,x));
const dot = (a,b) => a[0]*b[0]+a[1]*b[1];
const sub = (a,b) => [a[0]-b[0],a[1]-b[1]];
const add = (a,b) => [a[0]+b[0],a[1]+b[1]];
const mul = (a,n) => [a[0]*n,a[1]*n];
const length = a => Math.hypot(...a);
const unit = (a,fallback=[1,0]) => length(a)>EPS ? mul(a,1/length(a)).map(v=>v===0?0:v) : fallback.slice();
const normal = a => [-a[1],a[0]];
const matrix = m => {
  if (!m) return I.slice();
  if (Array.isArray(m)||ArrayBuffer.isView(m)) return [num(m[0],1),num(m[1]),num(m[2]),num(m[3],1),num(m[4]),num(m[5])];
  return [num(m.a,1),num(m.b),num(m.c),num(m.d,1),num(m.e),num(m.f)];
};
const point = (m,p) => [m[0]*p[0]+m[2]*p[1]+m[4],m[1]*p[0]+m[3]*p[1]+m[5]];
const vector = (m,p) => [m[0]*p[0]+m[2]*p[1],m[1]*p[0]+m[3]*p[1]];
const boundsOf = corners => {
  let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
  for(let i=0;i<corners.length;i+=2){ const x=corners[i],y=corners[i+1];x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y); }
  return [x0,y0,x1,y1];
};
const union = (a,b) => a ? [Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[2],b[2]),Math.max(a[3],b[3])] : b.slice();
const median = xs => { const a=xs.slice().sort((x,y)=>x-y); return a.length ? a[a.length>>1] : 0; };
const projections = (c,d) => {
  let lo=Infinity,hi=-Infinity; for(let i=0;i<c.length;i+=2){const t=d[0]*c[i]+d[1]*c[i+1];lo=Math.min(lo,t);hi=Math.max(hi,t);}return [lo,hi];
};
const whitespace = s => /^\p{White_Space}+$/u.test(s);
const combining = s => /^\p{Mark}/u.test(s);
const eastAsian = s => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s);
const rtlLetter = s => /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}\p{Script=Mandaic}\p{Script=Samaritan}]/u.test(s) && /\p{Letter}/u.test(s);
const plainLetter = s => /\p{Letter}/u.test(s) && !rtlLetter(s);
const scalar = v => {
  if(typeof v==='string') return v;
  return Number.isInteger(v)&&v>=0&&v<=0x10ffff&&!(v>=0xd800&&v<=0xdfff) ? String.fromCodePoint(v) : '';
};
const ligatures = new Map([['\ufb00','ff'],['\ufb01','fi'],['\ufb02','fl'],['\ufb03','ffi'],['\ufb04','ffl'],['\ufb05','st'],['\ufb06','st'],['\ufb13','մն'],['\ufb14','մե'],['\ufb15','մի'],['\ufb16','վն'],['\ufb17','մխ']]);
function textValue(v, literal){const s=scalar(v);return literal?s:[...s].map(c=>ligatures.get(c)??c).join('');}
function fontMetric(font,name,fallback){
  const val=font?.[name]; try{return num(typeof val==='function'?val.call(font):val,fallback);}catch{return fallback;}
}
function rgbColor(space,components){
  if(!space||!components)return [0,0,0];
  const raw=Array.from(components);
  if(space){try{const result=toSRGB(space,raw);if(result?.length>=3)return Array.from(result).slice(0,3).map(v=>clamp(num(v),0,1));}catch{}}
  const c=raw.map(v=>clamp(num(v),0,1));
  if(space && typeof space.toRGB==='function') {try {const result=space.toRGB(c); if(result?.length>=3)return Array.from(result).slice(0,3).map(v=>clamp(num(v),0,1));}catch{}}
  if(c.length>=4){const [cy,ma,ye,k]=c;return [1-Math.min(1,cy+k),1-Math.min(1,ma+k),1-Math.min(1,ye+k)];}
  if(c.length>=3)return c.slice(0,3);
  return [c[0]??0,c[0]??0,c[0]??0];
}
export function normalizeExtractOptions(options={}){
  const result={...options};for(const key of ['literalLigatures','literalBlanks','splitRuns','omitGapSpaces','joinHyphens','preferGlyphText'])result[key]=options?.[key]===true;
  for(const key of ['cropToPage','respectClips'])result[key]=options?.[key]!==false;return result;
}
function makeRecord(span,item,paint,options,index){
  const rawValue=textValue(item.ucs,options.literalLigatures);
  const value=options.literalBlanks?rawValue:rawValue.replace(/\p{White_Space}/gu,' ');
  if(!value || !finite(item.x)||!finite(item.y))return null;
  const font=span.font, mode=span.wmode===1?1:0;
  const transform=matrix(paint.transform);
  const textMatrix=matrix(span.trm);
  const ex=vector(transform,[textMatrix[0],textMatrix[1]]), ey=vector(transform,[textMatrix[2],textMatrix[3]]);
  const origin=point(transform,[item.x,item.y]);
  const along=mode===1 ? mul(ey,-1) : ex;
  const axis=unit(along,mode===1?[0,1]:[1,0]);
  const size=Math.max(EPS,length(ey)||length(ex)||1);
  let fallbackAdvance=0.5;
  try {fallbackAdvance=num(font?.glyphAdvance?.(item.gid,mode),fallbackAdvance);} catch {}
  const spacing=num(item.adv,fallbackAdvance);
  const asc=fontMetric(font,'ascender',0.8), desc=fontMetric(font,'descender',-0.2);
  const verticalEnd=add(origin,mul(ey,-Math.abs(spacing)));
  const box=mode===1 ? [add(origin,mul(ex,-0.5)),add(verticalEnd,mul(ex,-0.5)),add(origin,mul(ex,0.5)),add(verticalEnd,mul(ex,0.5))] : [add(origin,mul(ey,asc)),add(add(origin,mul(ey,asc)),mul(ex,spacing)),add(origin,mul(ey,desc)),add(add(origin,mul(ey,desc)),mul(ex,spacing))];
  const corners=box.flat();
  if(!corners.every(finite)||!origin.every(finite))return null;
  return {value,anchor:origin,face:font,points:size,corners,rgb:rgbColor(paint.space,paint.components),axis,mode,bidi:num(span.bidi),index,advance:Math.abs(spacing)*length(along),bounds:boundsOf(corners),hidden:paint.hidden===true};
}
const center=c=>[(c.bounds[0]+c.bounds[2])/2,(c.bounds[1]+c.bounds[3])/2];
const baselinePoint=c=>c.mode===1?center(c):c.anchor;
function inferVerticalFlow(records){
  // UAX #50 distinguishes orientation of upright glyphs from the progression of
  // the containing line. Detect repeated sideways displacements of upright East
  // Asian glyphs in source order; never reinterpret an isolated glyph or pair.
  const evidence=[];
  for(let i=1;i<records.length;i++){
    const a=records[i-1],b=records[i];if(!a.replacement||!b.replacement||a.mode||b.mode)continue;
    if(!(eastAsian(a.value)||eastAsian(b.value)))continue;
    const d=sub(b.anchor,a.anchor), em=Math.min(a.points,b.points), mag=length(d), n=unit(d);
    if(mag<em*0.55||mag>em*1.65||Math.abs(dot(n,a.axis))>0.22||dot(a.axis,b.axis)<0.95)continue;
    let candidate=evidence.find(e=>dot(e.axis,n)>0.97);if(!candidate){candidate={axis:n,count:0,locations:[]};evidence.push(candidate);}candidate.count++;candidate.locations.push(i-1,i);
  }
  const best=evidence.sort((a,b)=>b.count-a.count)[0];if(!best||best.count<3)return records;
  const chosen=new Set(best.locations), axis=best.axis, transverse=normal(axis);
  // Adjacent sideways runs and punctuation may not themselves provide upright
  // evidence. Restrict inference to semantically marked glyphs near the flow.
  const seeds=[...chosen].map(i=>records[i]);
  return records.map((c,i)=>{
    if(!c.replacement)return c;
    const upright=Math.abs(dot(c.axis,axis))<0.25, rotated=dot(c.axis,axis)>0.96;
    if(!upright&&!rotated)return c;
    if(!chosen.has(i)&&!seeds.some(seed=>Math.abs(dot(sub(center(c),center(seed)),transverse))<Math.max(c.points,seed.points)*2.1))return c;
    const [lo,hi]=projections(c.corners,axis);
    return {...c,axis:axis.slice(),mode:1,advance:Math.max(c.advance,hi-lo)};
  });
}
// ---------------------------------------------------------------------------
// Rows. A row is a run of glyphs that share one baseline and one reading axis.
// Glyphs arrive in painting order; the usual case is that a glyph continues the
// row painted just before it, so that row is tried first with a generous
// horizontal reach. Any other row only accepts a glyph that touches or falls
// inside it, which keeps neighbouring columns with coincident baselines apart.
// Smaller glyphs raised or lowered against the row (super/subscripts, note
// markers) stay with the row as long as they sit inside its body height.
const sameAxis=(a,b)=>a.mode===b.mode&&dot(a.axis,b.axis)>=Math.cos(Math.PI/15);
const offsetFrom=(row,c)=>Math.abs(dot(sub(baselinePoint(c),row.origin),normal(row.axis)));
const STREAM_REACH=1.6, TOUCH_REACH=0.7;
function rowFit(row,c,streamNext){
  if(!sameAxis(row,c))return Infinity;
  const big=Math.max(row.size,c.points), small=Math.min(row.size,c.points);
  const off=offsetFrom(row,c);
  const preceding=row.chars.at(-1);
  const attachedMark=combining(c.value)&&preceding.index+1===c.index&&length(sub(c.anchor,preceding.anchor))<=big;
  // Equal sizes: baselines agree within a third of the size (a vertical row is
  // centred, so its tolerance is a little wider). Unequal sizes: the smaller
  // glyph may be shifted by up to about half of the larger one.
  const tolerance=attachedMark?0.85*big:small<big*0.88?0.55*big:(row.mode===1?0.48:0.34)*big;
  if(off>tolerance)return Infinity;
  const [u0,u1]=projections(c.corners,row.axis);
  const ahead=u0-row.hi, behind=row.lo-u1, reach=(streamNext?STREAM_REACH:TOUCH_REACH)*big;
  if(ahead>reach||behind>reach)return Infinity;
  return off/big+Math.max(0,ahead,behind)/big*0.1;
}
function makeRow(c){const [lo,hi]=projections(c.corners,c.axis);return {mode:c.mode,axis:c.axis.slice(),origin:baselinePoint(c).slice(),size:c.points,samples:[c.points],lo,hi,chars:[c],bounds:c.bounds.slice(),first:c.index,last:c.index};}
function extendRow(row,c){
  const [lo,hi]=projections(c.corners,row.axis);row.lo=Math.min(row.lo,lo);row.hi=Math.max(row.hi,hi);
  // The baseline belongs to the largest glyphs of the row, so a row that begins
  // with a raised marker moves onto the body text once it arrives.
  if(c.points>row.size*1.12&&!combining(c.value)){row.origin=baselinePoint(c).slice();row.size=c.points;}
  row.samples.push(c.points);row.chars.push(c);row.bounds=union(row.bounds,c.bounds);row.last=Math.max(row.last,c.index);row.first=Math.min(row.first,c.index);
}
function absorbRow(a,b){for(const c of b.chars)extendRow(a,c);}
// Two finished rows on one baseline that touch each other are the same row
// painted in pieces (out-of-order fragments, separately painted markers).
function mergeTouchingRows(rows){
  const keyed=rows.map(r=>({r,k:dot(r.origin,normal(r.axis))})).sort((a,b)=>a.k-b.k);
  const gone=new Set();
  for(let i=0;i<keyed.length;i++){
    const a=keyed[i].r;if(gone.has(a))continue;
    for(let j=i+1;j<keyed.length;j++){
      const b=keyed[j].r;if(keyed[j].k-keyed[i].k>Math.max(a.size,b.size))break;
      if(gone.has(b)||!sameAxis(a,b))continue;
      const big=Math.max(a.size,b.size), small=Math.min(a.size,b.size);
      const off=Math.abs(dot(sub(b.origin,a.origin),normal(a.axis)));
      if(off>(small<big*0.88?0.55:0.3)*big)continue;
      const gap=Math.max(a.lo-b.hi,b.lo-a.hi);
      if(gap>TOUCH_REACH*big)continue;
      // A gap that is already a word space on both sides must still be narrow;
      // overlapping extents are only joined when the glyphs interleave rather
      // than being painted on top of each other in a different row size.
      absorbRow(a,b);gone.add(b);j=i;
    }
  }
  return rows.filter(r=>!gone.has(r));
}
const faceName=face=>{try{return String(face?.getName?.()??face?.name??'').replace(/^[A-Z]{6}\+/,'');}catch{return '';}};
const faceBold=face=>{try{return !!(typeof face?.isBold==='function'?face.isBold():face?.isBold)||/bold|black|heavy|semibold|demi/i.test(faceName(face));}catch{return false;}};
// Size and face of a row are the ones carried by most of its visible glyphs.
function describeRow(row){
  const sizes=new Map(), faces=new Map();let bold=0,count=0;
  for(const c of row.chars){
    if(c.synthetic||whitespace(c.value))continue;
    const k=Math.round(c.points*4)/4;sizes.set(k,(sizes.get(k)??0)+1);
    const n=faceName(c.face);faces.set(n,(faces.get(n)??0)+1);if(faceBold(c.face))bold++;count++;
  }
  const top=m=>[...m].sort((a,b)=>b[1]-a[1]||(typeof a[0]==='number'?b[0]-a[0]:0))[0]?.[0];
  row.size=top(sizes)??row.size;row.faceName=top(faces)??'';row.bold=count>0&&bold*2>count;row.visible=count;
}
// Reading position of every glyph along its row. Normally this is simply the
// glyph origin projected on the row axis, with two corrections:
//   * a painted space that lies on top of the next glyph (its claimed width is
//     mostly covered by ink) keeps the position of the glyph painted before it,
//     so it separates what it was painted between instead of splitting a word;
//   * script fragments stacked above each other at the same place (a symbol
//     with both a superscript and a subscript, small labels stacked beside a
//     large heading) are read one fragment after the other in painting order
//     instead of interleaving their letters.
function readingKeys(line,chars){
  const axis=line.axis, off=normal(axis);
  const keys=new Map(), stacked=new Map();keys.stacked=stacked;
  const along=c=>dot(c.anchor,axis);
  const ink=chars.filter(c=>!whitespace(c.value));
  for(const c of chars)keys.set(c,along(c));
  const source=chars.slice().sort((a,b)=>a.index-b.index);
  let before=null;
  for(const c of source){
    if(!whitespace(c.value)){before=c;continue;}
    if(!before||c.replacement)continue;
    const a=along(c), b=a+c.advance;let covered=0;
    if(b-a>EPS)for(const g of ink){const g0=along(g),g1=g0+g.advance;covered+=Math.max(0,Math.min(b,g1)-Math.max(a,g0));if(covered>(b-a)*0.5)break;}
    if(covered>(b-a)*0.5)keys.set(c,keys.get(before)+1e-7);
  }
  // Fragments: glyphs painted one after another on the same shifted baseline,
  // then joined with neighbouring fragments of that baseline into bands.
  let fragments=[];
  for(const c of source){
    if(whitespace(c.value)){fragments.at(-1)?.chars.push(c);continue;}
    const shift=dot(sub(baselinePoint(c),line.origin),off), last=fragments.at(-1);
    if(last&&Math.abs(last.shift-shift)<=0.15*Math.max(last.size,c.points)&&Math.abs(last.size-c.points)<=0.1*Math.max(last.size,c.points))last.chars.push(c);
    else fragments.push({shift,size:c.points,chars:[c]});
  }
  if(fragments.length<2||fragments.length>200)return keys;
  for(const f of fragments){f.ink=f.chars.filter(c=>!whitespace(c.value));f.lo=Math.min(...f.ink.map(along));f.hi=Math.max(...f.ink.map(c=>along(c)+c.advance));f.first=f.chars[0].index;}
  fragments.sort((a,b)=>a.lo-b.lo);
  const bands=[];
  for(const f of fragments){
    const band=bands.find(b=>Math.abs(b.shift-f.shift)<=0.15*Math.max(b.size,f.size)&&Math.abs(b.size-f.size)<=0.1*Math.max(b.size,f.size)&&f.lo-b.hi<=0.3*f.size&&b.lo-f.hi<=0.3*f.size);
    if(band){band.chars.push(...f.chars);band.ink.push(...f.ink);band.lo=Math.min(band.lo,f.lo);band.hi=Math.max(band.hi,f.hi);band.first=Math.min(band.first,f.first);}
    else bands.push({...f,chars:f.chars.slice(),ink:f.ink.slice()});
  }
  if(bands.length<2)return keys;
  bands.sort((a,b)=>a.first-b.first);
  const overlapOf=(e,f)=>{let n=0;for(const g of f.ink){const g0=along(g),g1=g0+g.advance;for(const h of e.ink){n+=Math.max(0,Math.min(g1,along(h)+h.advance)-Math.max(g0,along(h)));}}return n;};
  for(let j=1;j<bands.length;j++){
    const f=bands[j];
    for(let i=0;i<j;i++){
      const e=bands[i];
      if(Math.abs(e.shift-f.shift)<=0.15*Math.min(e.size,f.size)&&Math.abs(e.size-f.size)<=0.1*Math.max(e.size,f.size))continue;
      if(Math.min(e.hi,f.hi)-Math.max(e.lo,f.lo)<=0)continue;
      if(overlapOf(e,f)<=Math.min((f.hi-f.lo)*0.3,(e.hi-e.lo)*0.3,Math.min(e.size,f.size)*0.5))continue;
      // Read the later band right after the earlier one, as one unit.
      const after=Math.max(...e.chars.map(c=>keys.get(c)));
      const order=f.chars.slice().sort((a,b)=>keys.get(a)-keys.get(b)||a.index-b.index);
      order.forEach((c,k)=>{keys.set(c,after+(k+1)*1e-6);stacked.set(c,j);});
      break;
    }
  }
  return keys;
}
function insertSpaces(line,options){
  // Consecutive ActualText replacements specify character-level semantics.
  // Their source order is stronger than ambiguous physical bidi geometry.
  if(line.chars.every(c=>c.replacement))return line.chars.slice().sort((a,b)=>a.index-b.index);
  const sourceOrder=line.chars.slice().sort((a,b)=>a.index-b.index);
  // Preserve base/mark order inside a cluster when physical glyph origins differ.
  // Keep each drawing record distinct for editing, while sorting its cluster as a unit.
  const attached=new Map(), followers=new Set();let baseGlyph=null;
  for(const c of sourceOrder){
    if(combining(c.value)&&baseGlyph&&length(sub(c.anchor,baseGlyph.anchor))<=Math.max(c.points,baseGlyph.points)){
      if(!attached.has(baseGlyph))attached.set(baseGlyph,[]);attached.get(baseGlyph).push(c);followers.add(c);
    }else if(!combining(c.value))baseGlyph=whitespace(c.value)?null:c;
  }
  const expand=characters=>characters.flatMap(c=>[c,...(attached.get(c)??[])]);
  const keys=readingKeys(line,line.chars.filter(c=>!followers.has(c)));
  const ordered=[...keys.keys()].sort((a,b)=>keys.get(a)-keys.get(b)||a.index-b.index), result=[];
  for(const c of ordered){
    const prev=result.at(-1);
    if(!options.omitGapSpaces&&prev&&!whitespace(prev.value)&&!whitespace(c.value)&&!combining(c.value)&&!(eastAsian(prev.value)&&eastAsian(c.value))){
      const p=dot(prev.anchor,line.axis), q=dot(c.anchor,line.axis), end=p+prev.advance, forced=(keys.stacked.has(c)||keys.stacked.has(prev))&&keys.stacked.get(c)!==keys.stacked.get(prev), gap=forced?Math.max(q-end,Math.min(prev.points,c.points)*0.25):q-end;
      if(gap>Math.min(prev.points,c.points)*0.19 && gap<Math.max(prev.points,c.points)*3.2){
        const start=add(prev.anchor,mul(line.axis,prev.advance)), d=mul(line.axis,gap), off=normal(line.axis), h=Math.min(prev.points,c.points)*0.4;
        const corners=[add(start,mul(off,-h)),add(add(start,d),mul(off,-h)),add(start,mul(off,h)),add(add(start,d),mul(off,h))].flat();
        result.push({...prev,value:' ',anchor:start,corners,bounds:boundsOf(corners),advance:gap,synthetic:true,index:(prev.index+c.index)/2});
      }
    }
    result.push(c);
  }
  if(line.mode===1)return expand(result);
  // Strong RTL runs are recovered from geometry while preserving Unicode substrings.
  // A full inverse bidi operation cannot recover ambiguous text from glyph positions.
  const strong=result.map(r=>rtlLetter(r.value)?'R':plainLetter(r.value)?'L':/\p{Number}/u.test(r.value)?'N':null);
  let base='L';
  const source=line.chars.slice().sort((a,b)=>a.index-b.index);
  for(const c of source){if(rtlLetter(c.value)){base='R';break;}if(plainLetter(c.value)){base='L';break;}}
  if(line.chars.find(c=>c.bidi%2===1)&&!line.chars.find(c=>plainLetter(c.value)))base='R';
  const types=strong.map((s,i)=>{
    if(s)return s==='N'?'L':s;
    let l=null,r=null;for(let j=i-1;j>=0;j--)if(strong[j]){l=strong[j];break;}for(let j=i+1;j<strong.length;j++)if(strong[j]){r=strong[j];break;}
    return l===r&&l ? (l==='N'?'L':l) : base;
  });
  const runs=[];for(let i=0;i<result.length;i++){
    const t=types[i];if(runs.at(-1)?.type===t)runs.at(-1).chars.push(result[i]);else runs.push({type:t,chars:[result[i]]});
  }
  for(const run of runs)if(run.type==='R')run.chars.reverse();
  if(base==='R')runs.reverse();
  return expand(runs.flatMap(r=>r.chars));
}
// ---------------------------------------------------------------------------
// Sections (paragraph blocks). Rows are taken in painting order and a row joins
// the section of the row before it only when it reads as the next line of the
// same paragraph:
//   * same axis, and the two rows overlap along the axis (columns stay apart);
//   * same type size (within 12%) and the same dominant face;
//   * it lies one line further on, no further than the section's own line
//     pitch allows (a section with one row so far allows 1.75 sizes);
//   * it is not the indented first line of a new paragraph in a left-aligned
//     section.
// Afterwards a section is cut where one of its line gaps is clearly larger than
// its usual gap, which separates a paragraph that started as a single line.
const pitch=(a,b)=>dot(sub(b.origin,a.origin),normal(a.axis));
function sectionLeft(section){
  const rows=section.rows.length>1?section.rows.slice(1):section.rows;return Math.min(...rows.map(r=>r.lo));
}
function continuesSection(section,row){
  const prev=section.rows.at(-1);
  if(!sameAxis(prev,row))return false;
  const size=Math.max(prev.size,row.size);
  if(Math.abs(prev.size-row.size)>0.12*size)return false;
  if(prev.visible&&row.visible&&prev.bold!==row.bold)return false;
  if(prev.visible>3&&row.visible>3&&prev.faceName!==row.faceName)return false;
  const step=pitch(prev,row), dist=Math.abs(step);
  if(dist<size*0.6)return false;
  if(section.rows.length>1){
    const dir=Math.sign(pitch(section.rows[0],section.rows[1]));
    if(dir&&Math.sign(step)!==dir)return false;
  }
  const overlap=Math.min(prev.hi,row.hi)-Math.max(prev.lo,row.lo);
  if(overlap< -size)return false;
  const usual=section.pitch;
  const limit=usual?Math.max(usual*1.3,usual+size*0.25):size*2;
  if(dist>limit)return false;
  if(section.rows.length>=2){
    const left=sectionLeft(section), width=section.hi-section.lo;
    const centred=Math.abs((row.lo+row.hi)/2-(prev.lo+prev.hi)/2)<size&&Math.abs(row.lo-prev.lo)>size*0.6;
    const indent=row.lo-left;
    if(!centred&&indent>size*0.6&&indent<Math.min(size*8,width*0.4))return false;
  }
  return true;
}
function openSection(row){return {rows:[row],bounds:row.bounds.slice(),lo:row.lo,hi:row.hi,pitch:0};}
function addToSection(section,row){
  const prev=section.rows.at(-1), d=Math.abs(pitch(prev,row));
  section.rows.push(row);section.bounds=union(section.bounds,row.bounds);section.lo=Math.min(section.lo,row.lo);section.hi=Math.max(section.hi,row.hi);
  const gaps=section.rows.slice(1).map((r,i)=>Math.abs(pitch(section.rows[i],r)));section.pitch=median(gaps)||d;
}
function cutWideGaps(section){
  if(section.rows.length<3)return [section];
  const gaps=section.rows.slice(1).map((r,i)=>Math.abs(pitch(section.rows[i],r)));
  const sorted=gaps.slice().sort((a,b)=>a-b), usual=sorted[(sorted.length-1)>>1];
  const out=[];let cur=openSection(section.rows[0]);
  section.rows.slice(1).forEach((r,i)=>{
    if(gaps[i]>Math.max(usual*1.3,usual+r.size*0.25)){out.push(cur);cur=openSection(r);}else addToSection(cur,r);
  });
  out.push(cur);return out;
}
function groupLines(records,options){
  records=inferVerticalFlow(records);
  let rows=[];let current=null;const recent=[];
  for(const c of records){
    let row=null;
    if(current&&!(options.splitRuns&&current.chars[0].runId!==c.runId)&&rowFit(current,c,current.last+1===c.index||current.chars.at(-1).runId===c.runId)<Infinity)row=current;
    else{
      let best=Infinity;
      for(let i=recent.length-1;i>=0&&i>=recent.length-400;i--){const candidate=recent[i];if(options.splitRuns&&candidate.chars[0].runId!==c.runId)continue;const score=rowFit(candidate,c,false);if(score<best){best=score;row=candidate;}}
    }
    if(row){extendRow(row,c);}
    else{row=makeRow(c);rows.push(row);recent.push(row);}
    current=row;
  }
  if(!options.splitRuns)rows=mergeTouchingRows(rows);
  rows.sort((a,b)=>a.first-b.first);
  for(const row of rows){row.chars.sort((a,b)=>a.index-b.index);row.chars=insertSpaces(row,options);describeRow(row);for(const char of row.chars)row.bounds=union(row.bounds,char.bounds);}
  let sections=[];
  for(const row of rows){
    const section=sections.at(-1);
    if(section&&continuesSection(section,row))addToSection(section,row);else sections.push(openSection(row));
  }
  sections=sections.flatMap(section=>cutWideGaps(section));
  sections.forEach((section,k)=>{section.seq=k;section.lastSeq=k;});
  // A producer can paint alternating columns one row at a time. Reunite a
  // section with an earlier one when it is that section's next line and every
  // section painted in between sits wholly beside it in another column.
  for(let i=0;i<sections.length;i++){
    const a=sections[i];if(a.rows[0].mode===1||a.rows.some(r=>r.chars.some(c=>c.replacement)))continue;
    for(let j=i+1;j<sections.length;){
      const b=sections[j];
      if(b.rows[0].mode===1||b.rows.some(r=>r.chars.some(c=>c.replacement))){j++;continue;}
      const between=sections.slice(i+1,j);
      const size=Math.max(a.rows.at(-1).size,b.rows[0].size);
      const beside=between.every(s=>s.rows[0].mode===0&&(s.lo-Math.max(a.hi,b.hi)>size*1.5||Math.min(a.lo,b.lo)-s.hi>size*1.5));
      const textLike=Math.min(a.hi-a.lo,b.hi-b.lo)>=size*6||between.every(s=>Math.max(s.lo-a.hi,a.lo-s.hi)>=size*10);
      // Sections that were painted one right after the other were already
      // judged in painting order; only reunite across interleaved sections.
      if(b.seq-a.lastSeq>1&&beside&&textLike&&continuesSection(a,b.rows[0])){
        for(const r of b.rows)addToSection(a,r);a.lastSeq=b.seq;sections.splice(j,1);
      }else j++;
      if(j>i+40)break;
    }
  }
  return sections;
}
export class TextCollector extends CanvasSink {
  constructor(bounds,options={}){super();this.bounds=Array.from(bounds??[0,0,0,0]);this.options=normalizeExtractOptions(options);this.records=[];this.sections=null;this.marked=[];this.nextMarkId=0;this.nextRunId=0;this.maskDepth=0;this.patternDepth=0;this.clip=[-Infinity,-Infinity,Infinity,Infinity];this.clipStack=[];this.maskFrames=[];this.patternFrames=[];this.painted=new WeakMap();this.unknownFace=new Map();}
  openMarkedText(mark={}){this.marked.push({replacement:!this.options.preferGlyphText&&mark.tag==='ActualText'&&typeof mark.value==='string'?mark.value:null,start:this.records.length,scope:this.nextMarkId++});}
  sealMarkedText(){
    const mark=this.marked.pop();if(!mark||mark.replacement===null||this.records.length===mark.start)return;
    if(this.marked.some(m=>m.replacement!==null))return; // outer ActualText replaces the entire scope
    const glyphs=this.records.splice(mark.start);this.sections=null;
    if(!mark.replacement)return;
    const first=glyphs.find(g=>g.advance>EPS)??glyphs[0], axis=first.axis, cross=normal(axis);
    let x0=Infinity,x1=-Infinity,y0=Infinity,y1=-Infinity;
    for(const g of glyphs){const a=projections(g.corners,axis),b=projections(g.corners,cross);x0=Math.min(x0,a[0]);x1=Math.max(x1,a[1]);y0=Math.min(y0,b[0]);y1=Math.max(y1,b[1]);}
    const at=(x,y)=>add(mul(axis,x),mul(cross,y));
    const corners=glyphs.length===1 ? first.corners.slice() : [at(x0,y0),at(x1,y0),at(x0,y1),at(x1,y1)].flat();
    this.records.push({...first,index:glyphs[0].index,value:mark.replacement,corners,bounds:boundsOf(corners),advance:x1-x0,replacement:true});
  }
  paintGlyphs(paint={}){this._record(paint);}
  outlineGlyphs(paint={}){this._record(paint);}
  hiddenGlyphs(paint={}){this._record({...paint,hidden:true});}
  stageGlyphClip(paint={}){if(paint.mode===7)this._record({...paint,hidden:true});}
  _pushClip(bounds){
    this.clipStack.push(this.clip.slice());
    if(this.options.respectClips && bounds?.length===4 && Array.from(bounds).every(v=>typeof v==='number'&&!Number.isNaN(v))){
      this.clip=[Math.max(this.clip[0],bounds[0]),Math.max(this.clip[1],bounds[1]),Math.min(this.clip[2],bounds[2]),Math.min(this.clip[3],bounds[3])];
    }
  }
  _getBounds(resource,pen,transform){try{return resource?.getBounds?.(pen??null,transform??Affine.unit);}catch{return null;}}
  limitToShape({path,transform}={}){this._pushClip(this._getBounds(path,null,transform));}
  limitToOutline({path,pen,transform}={}){this._pushClip(this._getBounds(path,pen,transform));}
  limitToStencil({transform}={}){const m=matrix(transform);this._pushClip(boundsOf([[0,0],[1,0],[0,1],[1,1]].flatMap(p=>point(m,p))));}
  restoreClip(){if(this.clipStack.length)this.clip=this.clipStack.pop();}
  limitToGlyphs(paint={}){if(!paint.glyphs?._accumulated)this._record({...paint,hidden:true});this._pushClip(this._getBounds(paint.glyphs,null,paint.transform));}
  limitToGlyphOutline(paint={}){if(!paint.glyphs?._accumulated)this._record({...paint,hidden:true});this._pushClip(this._getBounds(paint.glyphs,paint.pen,paint.transform));}
  _frame(bounds){return {clip:this.clip.slice(),stack:this.clipStack.slice(),bounds};}
  _restoreFrame(frame){this.clip=frame.clip;this.clipStack=frame.stack;}
  openMask({bounds}={}){this.maskFrames.push(this._frame(bounds));this.maskDepth++;}
  sealMask(){const f=this.maskFrames.pop();if(!f)return;this.maskDepth--;this._restoreFrame(f);this._pushClip(f.bounds);}
  openPattern(){this.patternFrames.push(this._frame());this.patternDepth++;return 0;}
  sealPattern(){const f=this.patternFrames.pop();if(!f)return;this.patternDepth--;this._restoreFrame(f);}

  _record(paint){
    if(this.maskDepth||this.patternDepth)return;
    this.sections=null;
    const output=[];
    let spans=paint.glyphs?.spans;
    if(!spans && typeof paint.glyphs?.walk==='function'){
      spans=[];let lastSource=null;
      paint.glyphs.walk({showGlyph(font,trm,gid,ucs,wmode,bidi,item,span){
        if(span && span===lastSource){spans.at(-1).items.push({...item,x:trm[4],y:trm[5],gid,ucs});return;}
        spans.push({font,trm,wmode,bidi,items:[{...item,x:trm[4],y:trm[5],gid,ucs}]});lastSource=span;
      }});
    }
    for(const span of spans??[]){
      let previous=null;const runId=this.nextRunId++;
      for(const item of span.items??[]){
        if(item.gid<0&&num(item.adv)===0){if(previous)previous.value+=textValue(item.ucs,this.options.literalLigatures);continue;}
        previous=null;
        const c=makeRecord(span,item,paint,this.options,this.records.length+output.length);if(!c)continue;
        if(this.options.cropToPage&&this.bounds.length===4&&this.bounds.every(finite)&&this.bounds[2]>this.bounds[0]&&this.bounds[3]>this.bounds[1]){const [x0,y0,x1,y1]=this.bounds,b=c.bounds;if(b[2]<x0||b[3]<y0||b[0]>x1||b[1]>y1)continue;}
        if(this.options.respectClips){const [x0,y0,x1,y1]=this.clip,b=c.bounds;if(x1<=x0||y1<=y0||b[2]<x0||b[3]<y0||b[0]>x1||b[1]>y1)continue;}
        c.runId=runId;output.push(c);previous=c;
      }
    }
    for(const c of output){
      // Exact duplicate matching across any number of intervening events. Geometry
      // includes the entire selection quad, so adjacent repeated letters remain distinct.
      let map=this.unknownFace;
      if(c.face && (typeof c.face==='object'||typeof c.face==='function')){map=this.painted.get(c.face);if(!map){map=new Map();this.painted.set(c.face,map);}}
      const scope=this.marked.find(mark=>mark.replacement!==null)?.scope??null;
      const key=JSON.stringify([scope,c.mode,c.value,c.anchor,c.corners]);
      const duplicate=map.get(key);
      if(duplicate){if(duplicate.hidden&&!c.hidden){duplicate.hidden=false;duplicate.rgb=c.rgb;}continue;}
      c.index=this.records.length;map.set(key,c);this.records.push(c);
    }
  }
  close(){while(this.marked.length)this.sealMarkedText();if(!this.sections)this.sections=groupLines(this.records,this.options);return this;}
}
export class PageTextMap {
  constructor(collector){this.collector=collector;collector.close();this.sections=collector.sections;}
  plainText(){return this.sections.map(section=>{
    const rows=section.rows.map(row=>row.chars.map(c=>c.value).join(''));
    if(this.collector.options.joinHyphens){let out='';for(let i=0;i<rows.length;i++){const text=rows[i];if(i<rows.length-1&&/\p{Letter}[-\u00ad]$/u.test(text)&&/^\p{Letter}/u.test(rows[i+1]))out+=text.slice(0,-1);else out+=text+(i<rows.length-1?'\n':'');}return out+'\n\n';}
    return rows.join('\n')+'\n\n';
  }).join('');}
  layoutJSON(scale=1){
    const factor=Number.isFinite(scale)?scale:1;
    const frame=([x0,y0,x1,y1])=>[x0,y0,x1-x0,y1-y0].map(n=>Number((n*factor).toFixed(2)));
    return JSON.stringify({sections:this.sections.map(section=>({kind:'text',frame:frame(section.bounds),rows:section.rows.map(row=>({writingMode:row.mode,frame:frame(row.bounds),value:row.chars.map(c=>c.value).join('')}))}))});
  }
  visit(visitor={}){
    for(const section of this.sections){visitor.sectionStart?.({bounds:section.bounds.slice()});for(const row of section.rows){visitor.rowStart?.({bounds:row.bounds.slice(),writingMode:row.mode,direction:row.axis.slice()});for(const c of row.chars)visitor.character?.({value:c.value,anchor:c.anchor.slice(),face:c.face,points:c.points,corners:c.corners.slice(),rgb:c.rgb.slice(),level:Number.isInteger(c.bidi)&&c.bidi>=0?Math.max(c.bidi,rtlLetter(c.value)?1:0):rtlLetter(c.value)?1:0});visitor.rowEnd?.();}visitor.sectionEnd?.();}
  }
}
export function extractPageText(page,options={}){
  const collector=new TextCollector(page.getBounds('CropBox'),options);
  if(typeof page.paintPage==='function')page.paintPage(collector,Affine.unit);else{page.paintContent?.(collector,Affine.unit);page.paintAnnotations?.(collector,Affine.unit);page.paintFormWidgets?.(collector,Affine.unit);}
  collector.close();return new PageTextMap(collector);
}
