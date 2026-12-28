// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// Glyph names used by TeX fonts (Computer Modern / AMS: OML, OMS, OMX and
// related encodings) that the Adobe Glyph List does not define, with their
// Unicode values. Compiled for this project from the Unicode semantics of
// each glyph; big/display delimiter variants map to the base character.
const pairs = {
  // OMS (cmsy) symbols
  asteriskmath: 0x2217, diamondmath: 0x22c4, minusplus: 0x2213, circleminus: 0x2296,
  circledivide: 0x2298, circledot: 0x2299, circlecopyrt: 0x20dd, openbullet: 0x25e6,
  equivasymptotic: 0x224d, reflexsubset: 0x2286, reflexsuperset: 0x2287,
  precedesequal: 0x2aaf, followsequal: 0x2ab0, lessmuch: 0x226a, greatermuch: 0x226b,
  precedes: 0x227a, follows: 0x227b, arrownortheast: 0x2197, arrowsoutheast: 0x2198,
  similarequal: 0x2243, arrownorthwest: 0x2196, arrowsouthwest: 0x2199, prime: 0x2032,
  owner: 0x220b, triangleinv: 0x25bd, negationslash: 0x0338, mapsto: 0x21a6,
  Rfractur: 0x211c, Ifractur: 0x2111, latticetop: 0x22a4, unionmulti: 0x228e,
  turnstileleft: 0x22a2, turnstileright: 0x22a3, angbracketleft: 0x27e8,
  angbracketright: 0x27e9, bardbl: 0x2225, arrowbothv: 0x2195, arrowdblbothv: 0x21d5,
  wreathproduct: 0x2240, coproduct: 0x2210, unionsq: 0x2294, intersectionsq: 0x2293,
  subsetsqequal: 0x2291, supersetsqequal: 0x2292, asteriskcentered: 0x2217,
  // OML (cmmi)
  epsilon1: 0x03b5, theta1: 0x03d1, pi1: 0x03d6, rho1: 0x03f1, sigma1: 0x03c2,
  phi1: 0x03d5, arrowlefttophalf: 0x21bc, arrowleftbothalf: 0x21bd,
  arrowrighttophalf: 0x21c0, arrowrightbothalf: 0x21c1, arrowhookleft: 0x21a9,
  arrowhookright: 0x21aa, triangleright: 0x25b7, triangleleft: 0x25c1, star: 0x22c6,
  flat: 0x266d, natural: 0x266e, sharp: 0x266f, slurbelow: 0x2323, slurabove: 0x2322,
  lscript: 0x2113, weierstrass: 0x2118, vector: 0x20d7, tie: 0x2040,
  // OMX (cmex) delimiters and operators
  parenleftbig: 0x0028, parenrightbig: 0x0029, parenleftBig: 0x0028, parenrightBig: 0x0029,
  parenleftbigg: 0x0028, parenrightbigg: 0x0029, parenleftBigg: 0x0028, parenrightBigg: 0x0029,
  bracketleftbig: 0x005b, bracketrightbig: 0x005d, bracketleftBig: 0x005b, bracketrightBig: 0x005d,
  bracketleftbigg: 0x005b, bracketrightbigg: 0x005d, bracketleftBigg: 0x005b, bracketrightBigg: 0x005d,
  braceleftbig: 0x007b, bracerightbig: 0x007d, braceleftBig: 0x007b, bracerightBig: 0x007d,
  braceleftbigg: 0x007b, bracerightbigg: 0x007d, braceleftBigg: 0x007b, bracerightBigg: 0x007d,
  angbracketleftbig: 0x27e8, angbracketrightbig: 0x27e9, angbracketleftBig: 0x27e8,
  angbracketrightBig: 0x27e9, angbracketleftbigg: 0x27e8, angbracketrightbigg: 0x27e9,
  angbracketleftBigg: 0x27e8, angbracketrightBigg: 0x27e9,
  slashbig: 0x002f, slashBig: 0x002f, slashbigg: 0x002f, slashBigg: 0x002f,
  backslashbig: 0x005c, backslashBig: 0x005c, backslashbigg: 0x005c, backslashBigg: 0x005c,
  floorleftbig: 0x230a, floorrightbig: 0x230b, floorleftBig: 0x230a, floorrightBig: 0x230b,
  floorleftbigg: 0x230a, floorrightbigg: 0x230b, floorleftBigg: 0x230a, floorrightBigg: 0x230b,
  ceilingleftbig: 0x2308, ceilingrightbig: 0x2309, ceilingleftBig: 0x2308, ceilingrightBig: 0x2309,
  ceilingleftbigg: 0x2308, ceilingrightbigg: 0x2309, ceilingleftBigg: 0x2308, ceilingrightBigg: 0x2309,
  radicalbig: 0x221a, radicalBig: 0x221a, radicalbigg: 0x221a, radicalBigg: 0x221a,
  radicaltp: 0x221a, radicalvertex: 0x221a, radicalbt: 0x221a,
  summationtext: 0x2211, summationdisplay: 0x2211, producttext: 0x220f, productdisplay: 0x220f,
  integraltext: 0x222b, integraldisplay: 0x222b, contintegraltext: 0x222e,
  contintegraldisplay: 0x222e, uniontext: 0x22c3, uniondisplay: 0x22c3,
  intersectiontext: 0x22c2, intersectiondisplay: 0x22c2, unionmultitext: 0x228e,
  unionmultidisplay: 0x228e, logicalandtext: 0x22c0, logicalanddisplay: 0x22c0,
  logicalortext: 0x22c1, logicalordisplay: 0x22c1, coproducttext: 0x2210,
  coproductdisplay: 0x2210, unionsqtext: 0x2294, unionsqdisplay: 0x2294,
  circledottext: 0x2a00, circledotdisplay: 0x2a00, circleplustext: 0x2a01,
  circleplusdisplay: 0x2a01, circlemultiplytext: 0x2a02, circlemultiplydisplay: 0x2a02,
  hatwide: 0x0302, hatwider: 0x0302, hatwidest: 0x0302,
  tildewide: 0x0303, tildewider: 0x0303, tildewidest: 0x0303,
  // TeX text extras
  dotlessj: 0x0237, Ng: 0x014a, compwordmark: 0x200c, visiblespace: 0x2423,
  perthousandzero: 0x2030, Germandbls: 0x1e9e, SS: 0x1e9e,
};
export const texNames = new Map(Object.entries(pairs));
