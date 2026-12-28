// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

// PDF functions (ISO 32000-1 §7.10): sampled (Type 0), exponential
// (Type 2), stitching (Type 3) and PostScript calculator (Type 4).
// loadFunction(obj) -> (inputs: number[]) => number[] (null when invalid).
const cache = new WeakMap();

const arr = (o) => {
  if (!o || !o.holdsList()) return null;
  const out = [];
  for (let i = 0; i < o.length; i++) out.push(o.lookup(i).numberValue());
  return out;
};
const clip = (v, a, b) => Math.max(a, Math.min(b, v));
const interp = (x, x0, x1, y0, y1) => (x1 === x0 ? y0 : y0 + ((x - x0) * (y1 - y0)) / (x1 - x0));

export function loadFunction(obj, depth = 0) {
  if (!obj || obj.isAbsent() || depth > 8) return null;
  if (obj.holdsList()) {
    // an array of 1-output functions
    const fns = [];
    for (let i = 0; i < obj.length; i++) fns.push(loadFunction(obj.lookup(i), depth + 1));
    if (fns.some((f) => !f)) return null;
    return (x) => fns.map((f) => f(x)[0]);
  }
  const key = obj.isReference() ? obj.dereference() : obj;
  if (cache.has(key)) return cache.get(key);
  let fn = null;
  try {
    fn = build(obj, depth);
  } catch {
    fn = null;
  }
  cache.set(key, fn);
  return fn;
}

function build(obj, depth) {
  const type = obj.lookup("FunctionType").numberValue();
  const domain = arr(obj.lookup("Domain")) || [0, 1];
  const range = arr(obj.lookup("Range"));
  const clipIn = (x) => x.map((v, i) => clip(v, domain[2 * i] ?? 0, domain[2 * i + 1] ?? 1));
  const clipOut = (y) => (range ? y.map((v, i) => clip(v, range[2 * i], range[2 * i + 1])) : y);
  if (type === 2) {
    const c0 = arr(obj.lookup("C0")) || [0],
      c1 = arr(obj.lookup("C1")) || [1],
      n = obj.lookup("N").numberValue();
    return (x) => {
      const t = clipIn(x)[0];
      const p = n === 1 ? t : Math.pow(t, n);
      return clipOut(c0.map((v, i) => v + p * ((c1[i] ?? 1) - v)));
    };
  }
  if (type === 3) {
    const fns = [];
    const list = obj.lookup("Functions");
    for (let i = 0; i < list.length; i++) fns.push(loadFunction(list.lookup(i), depth + 1));
    const bounds = arr(obj.lookup("Bounds")) || [];
    const encode = arr(obj.lookup("Encode")) || [];
    return (x) => {
      const t = clipIn(x)[0];
      let k = 0;
      while (k < bounds.length && t >= bounds[k]) k++;
      const lo = k === 0 ? domain[0] : bounds[k - 1],
        hi = k === bounds.length ? domain[1] : bounds[k];
      const e = interp(t, lo, hi, encode[2 * k] ?? 0, encode[2 * k + 1] ?? 1);
      return clipOut(fns[k] ? fns[k]([e]) : [0]);
    };
  }
  if (type === 0) {
    const size = arr(obj.lookup("Size")) || [2];
    const bps = obj.lookup("BitsPerSample").numberValue();
    const encode = arr(obj.lookup("Encode")) || size.flatMap((s) => [0, s - 1]);
    const decode = arr(obj.lookup("Decode")) || range;
    const data = obj.decodedBytes().asUint8Array();
    const m = size.length,
      n = range.length / 2;
    const max = Math.pow(2, bps) - 1;
    const sample = (index, j) => {
      const bit = (index * n + j) * bps;
      let v = 0;
      for (let b = 0; b < bps; b++) {
        const pos = bit + b;
        v = v * 2 + ((data[pos >> 3] >> (7 - (pos & 7))) & 1);
      }
      return v;
    };
    return (x) => {
      const xi = clipIn(x);
      // multilinear interpolation over the m input dimensions
      const e = xi.map((v, i) => clip(interp(v, domain[2 * i], domain[2 * i + 1], encode[2 * i], encode[2 * i + 1]), 0, size[i] - 1));
      const out = new Array(n).fill(0);
      for (let corner = 0; corner < 1 << m; corner++) {
        let w = 1,
          index = 0,
          stride = 1;
        for (let i = 0; i < m; i++) {
          const i0 = Math.min(Math.floor(e[i]), size[i] - 2 >= 0 ? size[i] - 2 : 0);
          const f = e[i] - i0;
          const bitSet = (corner >> i) & 1;
          w *= bitSet ? f : 1 - f;
          index += (i0 + (size[i] > 1 ? bitSet : 0)) * stride;
          stride *= size[i];
        }
        if (w === 0) continue;
        for (let j = 0; j < n; j++) out[j] += w * sample(index, j);
      }
      return clipOut(out.map((v, j) => interp(v, 0, max, decode[2 * j], decode[2 * j + 1])));
    };
  }
  if (type === 4) {
    const code = parsePostScript(new TextDecoder("latin1").decode(obj.decodedBytes().asUint8Array()));
    const nOut = range.length / 2;
    return (x) => {
      const stack = clipIn(x).slice();
      runPS(code, stack);
      return clipOut(stack.slice(Math.max(0, stack.length - nOut)));
    };
  }
  return null;
}

function parsePostScript(text) {
  const tokens = text.match(/[{}]|[^\s{}]+/g) || [];
  let i = 0;
  const parse = () => {
    const out = [];
    while (i < tokens.length) {
      const t = tokens[i++];
      if (t === "{") out.push(parse());
      else if (t === "}") return out;
      else out.push(/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t) ? +t : t);
    }
    return out;
  };
  const top = parse();
  return Array.isArray(top[0]) ? top[0] : top;
}

function runPS(code, s) {
  for (let k = 0; k < code.length; k++) {
    const op = code[k];
    if (typeof op === "number" || typeof op === "boolean") {
      s.push(op);
      continue;
    }
    if (Array.isArray(op)) {
      // {proc} if / {a} {b} ifelse
      const nextOp = code[k + 1];
      if (nextOp === "if") {
        if (s.pop()) runPS(op, s);
        k++;
      } else if (Array.isArray(nextOp) && code[k + 2] === "ifelse") {
        runPS(s.pop() ? op : nextOp, s);
        k += 2;
      }
      continue;
    }
    let a, b;
    switch (op) {
      case "add": b = s.pop(); a = s.pop(); s.push(a + b); break;
      case "sub": b = s.pop(); a = s.pop(); s.push(a - b); break;
      case "mul": b = s.pop(); a = s.pop(); s.push(a * b); break;
      case "div": b = s.pop(); a = s.pop(); s.push(b ? a / b : 0); break;
      case "idiv": b = s.pop(); a = s.pop(); s.push(b ? Math.trunc(a / b) : 0); break;
      case "mod": b = s.pop(); a = s.pop(); s.push(b ? a % b : 0); break;
      case "neg": s.push(-s.pop()); break;
      case "abs": s.push(Math.abs(s.pop())); break;
      case "ceiling": s.push(Math.ceil(s.pop())); break;
      case "floor": s.push(Math.floor(s.pop())); break;
      case "round": s.push(Math.round(s.pop())); break;
      case "truncate": s.push(Math.trunc(s.pop())); break;
      case "sqrt": s.push(Math.sqrt(Math.max(0, s.pop()))); break;
      case "sin": s.push(Math.sin((s.pop() * Math.PI) / 180)); break;
      case "cos": s.push(Math.cos((s.pop() * Math.PI) / 180)); break;
      case "atan": { b = s.pop(); a = s.pop(); let d = (Math.atan2(a, b) * 180) / Math.PI; if (d < 0) d += 360; s.push(d); break; }
      case "exp": b = s.pop(); a = s.pop(); s.push(Math.pow(a, b)); break;
      case "ln": s.push(Math.log(s.pop())); break;
      case "log": s.push(Math.log10(s.pop())); break;
      case "cvi": s.push(Math.trunc(s.pop())); break;
      case "cvr": break;
      case "dup": s.push(s[s.length - 1]); break;
      case "exch": b = s.pop(); a = s.pop(); s.push(b, a); break;
      case "pop": s.pop(); break;
      case "copy": { const n = s.pop(); s.push(...s.slice(s.length - n)); break; }
      case "index": { const n = s.pop(); s.push(s[s.length - 1 - n]); break; }
      case "roll": {
        const j = s.pop(),
          n = s.pop();
        if (n > 0) {
          const part = s.splice(s.length - n, n);
          const r = ((j % n) + n) % n;
          s.push(...part.slice(n - r), ...part.slice(0, n - r));
        }
        break;
      }
      case "eq": b = s.pop(); a = s.pop(); s.push(a === b); break;
      case "ne": b = s.pop(); a = s.pop(); s.push(a !== b); break;
      case "gt": b = s.pop(); a = s.pop(); s.push(a > b); break;
      case "ge": b = s.pop(); a = s.pop(); s.push(a >= b); break;
      case "lt": b = s.pop(); a = s.pop(); s.push(a < b); break;
      case "le": b = s.pop(); a = s.pop(); s.push(a <= b); break;
      case "and": b = s.pop(); a = s.pop(); s.push(typeof a === "boolean" ? a && b : a & b); break;
      case "or": b = s.pop(); a = s.pop(); s.push(typeof a === "boolean" ? a || b : a | b); break;
      case "xor": b = s.pop(); a = s.pop(); s.push(typeof a === "boolean" ? a !== b : a ^ b); break;
      case "not": a = s.pop(); s.push(typeof a === "boolean" ? !a : ~a); break;
      case "bitshift": b = s.pop(); a = s.pop(); s.push(b >= 0 ? a << b : a >> -b); break;
      case "true": s.push(true); break;
      case "false": s.push(false); break;
      default: break;
    }
  }
}
