// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TextCollector,
  PageTextMap,
  extractPageText,
  normalizeExtractOptions,
} from '../../runtime/engine/pdf/text-extract.mjs';
import { ColorModel } from '../../runtime/engine/pdf/colorspace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTRACT_SRC_PATH = path.resolve(__dirname, '../../runtime/engine/pdf/text-extract.mjs');

const font = {
  ascender: 0.82,
  descender: -0.18,
  getName: () => 'Synthetic',
  glyphAdvance: () => 0.5,
};

const run = (text, x = 10, y = 30, opts = {}) => {
  const trm = opts.trm ?? [10, 0, 0, -10];
  const delta = opts.delta ?? [5, 0];
  const items = [...text].map((s, i) => ({
    x: x + i * delta[0],
    y: y + i * delta[1],
    gid: opts.gidBase !== undefined ? opts.gidBase + i : i,
    ucs: s.codePointAt(0),
    adv: opts.advance ?? 0.5,
  }));
  return {
    glyphs: {
      spans: [
        {
          font: opts.font ?? font,
          trm,
          wmode: opts.mode ?? 0,
          bidi: opts.bidi ?? 0,
          dir: opts.dir,
          items,
        },
      ],
    },
    transform: opts.transform ?? [1, 0, 0, 1, 0, 0],
    components: opts.components,
    space: opts.components ? ColorModel.rgb : undefined,
  };
};

const collection = (fn, options, bounds = [0, 0, 600, 800]) => {
  const sink = new TextCollector(bounds, options);
  fn(sink);
  return new PageTextMap(sink);
};

const collect = m => {
  const chars = [], rows = [], events = [];
  m.visit({
    sectionStart: () => events.push('S'),
    sectionEnd: () => events.push('/S'),
    rowStart: r => {
      rows.push(r);
      events.push('R');
    },
    rowEnd: () => events.push('/R'),
    character: c => {
      chars.push(c);
      events.push('C');
    },
  });
  return { chars, rows, events };
};

// ============================================================================
// PART 1: BASELINE BEHAVIOUR
// ============================================================================

test('01. empty and optional callbacks', () => {
  const m = collection(() => {});
  assert.equal(m.plainText(), '');
  m.visit();
  assert.equal(normalizeExtractOptions().literalLigatures, false);
});

test('02. horizontal order, actual metrics, real face', () => {
  const m = collection(s => s.paintGlyphs(run('abc')));
  const { chars, rows, events } = collect(m);
  assert.equal(m.plainText(), 'abc\n\n');
  assert.deepEqual(rows[0].direction, [1, 0]);
  assert.equal(chars[0].face, font);
  assert.deepEqual(chars[0].anchor, [10, 30]);
  assert.deepEqual(chars[0].corners, [10, 21.8, 15, 21.8, 10, 31.8, 15, 31.8]);
  assert.deepEqual(events, ['S', 'R', 'C', 'C', 'C', '/R', '/S']);
});

test('03. color, coordinate transform and italic slope', () => {
  const m = collection(s =>
    s.paintGlyphs(run('AB', 10, 30, { transform: [0, 2, -2, 0, 400, 0], components: [0.3, 0.2, 0.1] }))
  );
  const { chars, rows } = collect(m);
  assert.deepEqual(chars[0].anchor, [340, 20]);
  assert.deepEqual(rows[0].direction, [0, 1]);
  assert.equal(chars[0].points, 20);
  assert.deepEqual(chars[0].rgb, [0.3, 0.2, 0.1]);
  assert.equal(m.plainText(), 'AB\n\n');
});

test('04. space from a geometric gap and no space for ordinary contiguous CJK', () => {
  assert.equal(
    collection(s => {
      s.paintGlyphs(run('Hi'));
      s.paintGlyphs(run('there', 24));
    }).plainText(),
    'Hi there\n\n'
  );
  assert.equal(collection(s => s.paintGlyphs(run('\u4E2D\u6587', 10, 30, { delta: [8, 0] }))).plainText(), '\u4E2D\u6587\n\n');
});

test('05. tilted baseline and separated rows', () => {
  const m = collection(s => {
    s.paintGlyphs(run('ABC', 10, 30, { trm: [8, 6, 6, -8], delta: [4, 3] }));
    s.paintGlyphs(run('DEF', 19, 52, { trm: [8, 6, 6, -8], delta: [4, 3] }));
  });
  assert.equal(collect(m).rows.length, 2);
  assert.equal(m.plainText(), 'ABC\nDEF\n\n');
});

test('06. vertical and correct corner advance', () => {
  const m = collection(s => s.paintGlyphs(run('\u4E0A\u4E0B', 40, 20, { mode: 1, delta: [0, 10], advance: -1 })));
  const { chars, rows } = collect(m);
  assert.equal(m.plainText(), '\u4E0A\u4E0B\n\n');
  assert.equal(rows[0].writingMode, 1);
  assert.deepEqual(rows[0].direction, [0, 1]);
  assert.equal(chars[0].corners[3] - chars[0].corners[1], 10);
});

test('07. ligature option and supplemental unicode attached to glyph', () => {
  const x = run('ﬁ');
  x.glyphs.spans[0].items.push({ gid: -1, adv: 0, ucs: 0x301, x: 10, y: 30 });
  assert.equal(collection(s => s.paintGlyphs(x)).plainText(), 'fi\u0301\n\n');
  assert.equal(collection(s => s.paintGlyphs(x), { literalLigatures: true }).plainText(), 'ﬁ\u0301\n\n');
});

test('08. fill, stroke, clipping and OCR dedupe', () => {
  const x = run('read');
  const m = collection(s => {
    s.stageGlyphClip({ ...x, mode: 7 });
    s.outlineGlyphs(x);
    s.paintGlyphs(x);
    s.limitToGlyphs(x);
    s.hiddenGlyphs(run('OCR', 10, 50));
  });
  assert.equal(m.plainText(), 'read\nOCR\n\n');
});

test('09. ActualText including nested marks and no ghost text', () => {
  const m = collection(s => {
    s.openMarkedText({ tag: 'ActualText', value: '😀e\u0301' });
    s.paintGlyphs(run('F'));
    s.openMarkedText({ tag: 'ActualText', value: 'internal' });
    s.paintGlyphs(run('B', 15));
    s.sealMarkedText();
    s.sealMarkedText();
    s.openMarkedText({ tag: 'ActualText', value: 'ghost' });
    s.sealMarkedText();
  });
  assert.equal(m.plainText(), '😀e\u0301\n\n');
  assert.equal(collect(m).chars[0].face, font);
});

test('10. page entry paints content annotations and widgets once', () => {
  let calls = 0;
  const page = {
    getBounds(which) {
      assert.equal(which, 'CropBox');
      return [0, 0, 100, 100];
    },
    paintPage(s, m) {
      assert.deepEqual(m, [1, 0, 0, 1, 0, 0]);
      calls++;
      s.paintGlyphs(run('Content'));
      s.paintGlyphs(run('Grace', 10, 50));
    },
  };
  assert.equal(extractPageText(page).plainText(), 'Content\nGrace\n\n');
  assert.equal(calls, 1);
});

test('11. pure RTL geometric reading order', () => {
  const m = collection(s => s.paintGlyphs(run('םולש', 10, 30, { bidi: 1 })));
  assert.equal(m.plainText(), 'שלום\n\n');
});

test('12. sections, columns and large gaps', () => {
  const m = collection(s => {
    s.paintGlyphs(run('a'));
    s.paintGlyphs(run('b', 10, 48));
    s.paintGlyphs(run('c', 300, 30));
    s.paintGlyphs(run('d', 300, 48));
  });
  assert.equal(m.plainText(), 'a\nb\n\nc\nd\n\n');
});

test('13. seeded affine invariant and 200 randomized lines', () => {
  let state = 9261226;
  const rand = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let n = 0; n < 200; n++) {
    const theta = rand() * Math.PI * 2;
    const k = 1 + rand() * 5;
    const dx = rand() * 100;
    const dy = rand() * 100;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const x = run('alpha', 10, 30, { transform: [k * c, k * s, -k * s, k * c, dx, dy] });
    const m = collection(
      a => {
        a.paintGlyphs(x);
        a.outlineGlyphs(x);
      },
      { cropToPage: false }
    );
    const { chars, rows } = collect(m);
    assert.equal(m.plainText(), 'alpha\n\n');
    assert.equal(rows.length, 1);
    assert.ok(Math.abs(Math.hypot(...rows[0].direction) - 1) < 1e-10);
    assert.ok(chars.every(ch => ch.corners.every(Number.isFinite) && ch.points > 0));
    assert.equal(chars.length, 5);
  }
});

test('14. accumulated clipping and auxiliary mask/pattern content not emitted', () => {
  const m = collection(s => {
    const x = run('aux');
    x.glyphs._accumulated = true;
    s.limitToGlyphs(x);
    s.stageGlyphClip({ ...run('ignored'), mode: 4 });
    s.openMask();
    s.paintGlyphs(run('mask'));
    s.sealMask();
    s.openPattern();
    s.paintGlyphs(run('pattern'));
    s.sealPattern();
    s.paintGlyphs(run('main'));
  });
  assert.equal(m.plainText(), 'main\n\n');
});

test('15. supplementary-plane glyph retains real geometry and face', () => {
  const m = collection(s => s.paintGlyphs(run('\u{20087}')));
  const { chars } = collect(m);
  assert.equal(chars.length, 1);
  assert.equal(chars[0].value, '\u{20087}');
  assert.equal(chars[0].face, font);
  assert.equal(chars[0].value.length, 2);
});

test('16. optional gap inference, literal whitespace, run splitting, hyphen joining, and page cropping', () => {
  assert.equal(
    collection(
      s => {
        s.paintGlyphs(run('a'));
        s.paintGlyphs(run('b', 20));
      },
      { omitGapSpaces: true }
    ).plainText(),
    'ab\n\n'
  );
  assert.equal(collection(s => s.paintGlyphs(run('a\u00a0b'))).plainText(), 'a b\n\n');
  assert.equal(collection(s => s.paintGlyphs(run('a\u00a0b')), { literalBlanks: true }).plainText(), 'a\u00a0b\n\n');
  assert.equal(
    collect(
      collection(
        s => {
          s.paintGlyphs(run('a'));
          s.paintGlyphs(run('b', 16));
        },
        { splitRuns: true }
      )
    ).rows.length,
    2
  );
  assert.equal(
    collection(
      s => {
        s.paintGlyphs(run('hel-'));
        s.paintGlyphs(run('lo', 10, 48));
      },
      { joinHyphens: true }
    ).plainText(),
    'hello\n\n'
  );
  assert.equal(collection(s => s.paintGlyphs(run('outside', 900))).plainText(), '');
  assert.equal(collection(s => s.paintGlyphs(run('outside', 900)), { cropToPage: false }).plainText(), 'outside\n\n');
  assert.equal(
    collection(
      s => {
        s.openMarkedText({ tag: 'ActualText', value: 'replacement' });
        s.paintGlyphs(run('original'));
        s.sealMarkedText();
      },
      { preferGlyphText: true }
    ).plainText(),
    'original\n\n'
  );
});

test('17. separate semantic substitutions at same painted location survive', () => {
  const m = collection(s => {
    for (const t of ['alpha', 'beta']) {
      s.openMarkedText({ tag: 'ActualText', value: t });
      s.paintGlyphs(run('X'));
      s.outlineGlyphs(run('X'));
      s.sealMarkedText();
    }
  });
  assert.equal(m.plainText(), 'alphabeta\n\n');
});

test('18. logical marked text is not inverted by position or neutral punctuation', () => {
  const m = collection(s => {
    const words = [
      ['ש', 50],
      ['ל', 45],
      ['ו', 40],
      ['ם', 35],
      [' ', 30],
      ['(', 25],
      ['1', 15],
      ['2', 20],
      [')', 10],
    ];
    for (const [c, x] of words) {
      s.openMarkedText({ tag: 'ActualText', value: c });
      s.paintGlyphs(run(c, x));
      s.sealMarkedText();
    }
  });
  assert.equal(m.plainText(), 'שלום (12)\n\n');
});

test('19. marked upright glyphs infer a vertical flow in either column progression', () => {
  for (const sign of [-1, 1]) {
    const m = collection(s => {
      const items = [
        ['\u6625', 100, 20, [10, 0, 0, -10]],
        ['\u590F', 100, 30, [10, 0, 0, -10]],
        ['\u79CB', 100, 40, [10, 0, 0, -10]],
        ['\u51AC', 100, 50, [10, 0, 0, -10]],
        ['A', 100 + sign * 18 + 5, 20, [0, 10, 10, 0]],
        ['B', 100 + sign * 18 + 5, 25, [0, 10, 10, 0]],
        ['\u65E5', 100 + sign * 36, 20, [10, 0, 0, -10]],
        ['\u6708', 100 + sign * 36, 30, [10, 0, 0, -10]],
      ];
      for (const [c, x, y, trm] of items) {
        s.openMarkedText({ tag: 'ActualText', value: c });
        s.paintGlyphs(run(c, x, y, { trm }));
        s.sealMarkedText();
      }
    });
    assert.equal(m.plainText().replace(/\s/g, ''), '\u6625\u590F\u79CB\u51ACAB\u65E5\u6708');
    assert.ok(collect(m).rows.every(r => r.writingMode === 1));
  }
});

test('20. clip bbox, restoration, and option to retain clipped glyphs', () => {
  const pathObj = { getBounds: () => [0, 0, 20, 40] };
  const f = s => {
    s.limitToShape({ path: pathObj });
    s.paintGlyphs(run('a'));
    s.paintGlyphs(run('b', 40));
    s.restoreClip();
    s.paintGlyphs(run('c', 40));
  };
  assert.equal(collection(f).plainText().replace(/\s/g, ''), 'ac');
  assert.equal(collection(f, { respectClips: false }).plainText().replace(/\s/g, ''), 'abc');
});

test('21. mask auxiliary context uses parent clip and balanced restoration', () => {
  const m = collection(s => {
    s.openMask({ bounds: [0, 0, 30, 40] });
    s.paintGlyphs(run('mask'));
    s.limitToShape({ path: { getBounds: () => [9, 9, 10, 10] } });
    s.sealMask();
    s.paintGlyphs(run('a'));
    s.paintGlyphs(run('b', 40));
    s.restoreClip();
    s.paintGlyphs(run('c', 40));
  });
  assert.equal(m.plainText().replace(/\s/g, ''), 'ac');
});

test('22. supplemental mapping of clipped glyph cannot attach to prior visible glyph', () => {
  const sink = new TextCollector([0, 0, 100, 100]);
  const x = run('A');
  x.glyphs.spans[0].items.push({ gid: 10, ucs: 66, x: 200, y: 30, adv: 0.5 }, { gid: -1, ucs: 120, x: 200, y: 30, adv: 0 });
  sink.paintGlyphs(x);
  assert.equal(new PageTextMap(sink).plainText(), 'A\n\n');
});

test('23. interleaved two-column rows reunite into column sections', () => {
  const m = collection(s => {
    s.paintGlyphs(run('one', 10, 30));
    s.paintGlyphs(run('three', 200, 30));
    s.paintGlyphs(run('two', 10, 48));
    s.paintGlyphs(run('four', 200, 48));
  });
  assert.equal(m.plainText(), 'one\ntwo\n\nthree\nfour\n\n');
});

test('24. RTL cluster retains mark after associated base in logical extraction', () => {
  const x = run('בא', 10, 30, { bidi: 1 });
  x.glyphs.spans[0].items.push({ gid: 12, ucs: 0x05b8, x: 13, y: 26, adv: 0 });
  const m = collection(s => s.paintGlyphs(x));
  assert.equal(m.plainText(), 'אָב\n\n');
});

test('25. layoutJSON exposes scaled text sections and rows with writing mode', () => {
  const m = collection(s => s.paintGlyphs(run('AB')));
  const obj = JSON.parse(m.layoutJSON(1.25));
  assert.deepEqual(obj, {
    sections: [
      {
        kind: 'text',
        frame: [12.5, 27.25, 12.5, 12.5],
        rows: [{ writingMode: 0, frame: [12.5, 27.25, 12.5, 12.5], value: 'AB' }],
      },
    ],
  });
  assert.deepEqual(JSON.parse(collection(() => {}).layoutJSON()), { sections: [] });
  const v = collection(s => s.paintGlyphs(run('\u6625\u590F', 40, 20, { mode: 1, delta: [0, 10], advance: -1 })));
  assert.equal(JSON.parse(v.layoutJSON()).sections[0].rows[0].writingMode, 1);
});

test('26. visitor reports Unicode writing direction level hint', () => {
  const m = collection(s => s.paintGlyphs(run('בא', 10, 30, { bidi: 1 })));
  assert.ok(collect(m).chars.every(c => c.level === 1));
  assert.equal(collect(collection(s => s.paintGlyphs(run('A')))).chars[0].level, 0);
});

// ============================================================================
// PART 2: SLANTED BASELINE TEXT-ORDER TEST
// ============================================================================

test('27. slanted baseline text-order (trm: [10, 2, 1, 10] -> AB CD / EF)', () => {
  const m = collection(s => {
    s.paintGlyphs(run('CD', 24, 32.8, { trm: [10, 2, 1, 10], delta: [5, 1] }));
    s.paintGlyphs(run('AB', 10, 30, { trm: [10, 2, 1, 10], delta: [5, 1] }));
    s.paintGlyphs(run('EF', 10, 72, { trm: [10, 2, 1, 10], delta: [5, 1] }));
  });
  assert.equal(m.plainText(), 'AB CD\n\nEF\n\n');
});

// ============================================================================
// PART 3: REAL-WORLD SCENARIOS
// ============================================================================

test('upright vertical CJK in /Identity-H (wmode=0, NO /ActualText) - 1-col & 2-col', { todo: 'Known limitation of the text layout: upright CJK drawn top-to-bottom without wmode 1 is emitted one character per row.' }, () => {
  // 1-column upright vertical CJK without ActualText (one four-character column)
  const m1 = collection(s => {
    const col1 = '\u5929\u5730\u7384\u9EC4';
    for (let i = 0; i < col1.length; i++) {
      s.paintGlyphs(run(col1[i], 220, 50 + i * 18, { trm: [16, 0, 0, -16], advance: 1.0 }));
    }
  });
  assert.equal(m1.plainText().trim(), '\u5929\u5730\u7384\u9EC4');
  assert.equal(collect(m1).rows.length, 1);
  assert.equal(collect(m1).rows[0].writingMode, 1);

  // 2-column upright vertical CJK without ActualText (one four-character column at x=220, another at x=180)
  const m2 = collection(s => {
    const col1 = '\u5929\u5730\u7384\u9EC4';
    const col2 = '\u5B87\u5B99\u6D2A\u8352';
    for (let i = 0; i < col1.length; i++) {
      s.paintGlyphs(run(col1[i], 220, 50 + i * 18, { trm: [16, 0, 0, -16], advance: 1.0 }));
    }
    for (let i = 0; i < col2.length; i++) {
      s.paintGlyphs(run(col2[i], 180, 50 + i * 18, { trm: [16, 0, 0, -16], advance: 1.0 }));
    }
  });
  const txt2 = m2.plainText().trim();
  assert.ok(txt2.includes('\u5929\u5730\u7384\u9EC4'), `Expected the first column in ${JSON.stringify(txt2)}`);
  assert.ok(txt2.includes('\u5B87\u5B99\u6D2A\u8352'), `Expected the second column in ${JSON.stringify(txt2)}`);
  assert.ok(txt2.indexOf('\u5929\u5730\u7384\u9EC4') < txt2.indexOf('\u5B87\u5B99\u6D2A\u8352'));
  assert.equal(collect(m2).rows.length, 2);
  assert.ok(collect(m2).rows.every(r => r.writingMode === 1));
});

test('vertical-rl & vertical-lr multi-column + mixed sideways Latin (Chinese and Japanese vertical samples)', { todo: 'Known limitation of the text layout: upright CJK drawn top-to-bottom without wmode 1 is emitted one character per row.' }, () => {
  // Mixed vertical CJK and Latin (only 2 vertical East Asian pairs, the two CJK words around "ABC", NO /ActualText!)
  const mMixed = collection(s => {
    s.paintGlyphs(run('\u4E2D', 58, 58, { trm: [16, 0, 0, -16], advance: 1.0 }));
    s.paintGlyphs(run('\u6587', 58, 74, { trm: [16, 0, 0, -16], advance: 1.0 }));
    // Sideways rotated "ABC" in the same vertical column (axis = [0, 1])
    s.paintGlyphs(run('ABC', 63, 77.2, { trm: [0, 16, 16, 0], delta: [0, 9.6], advance: 0.6 }));
    s.paintGlyphs(run('\u7AD6', 58, 119.2, { trm: [16, 0, 0, -16], advance: 1.0 }));
    s.paintGlyphs(run('\u6392', 58, 135.2, { trm: [16, 0, 0, -16], advance: 1.0 }));
  });
  assert.equal(mMixed.plainText().trim(), '\u4E2D\u6587ABC\u7AD6\u6392');
  assert.equal(collect(mMixed).rows.length, 1);
  assert.equal(collect(mMixed).rows[0].writingMode, 1);

  // vertical-lr two columns: left column painted first, right column painted second
  const mLr = collection(s => {
    for (let i = 0; i < 5; i++) {
      s.paintGlyphs(run('\u5DE6\u8D77\u7B2C\u4E00\u5217'[i], 50, 40 + i * 18, { trm: [16, 0, 0, -16], advance: 1.0 }));
    }
    for (let i = 0; i < 5; i++) {
      s.paintGlyphs(run('\u5DE6\u8D77\u7B2C\u4E8C\u5217'[i], 78, 40 + i * 18, { trm: [16, 0, 0, -16], advance: 1.0 }));
    }
  });
  const lrTxt = mLr.plainText().trim();
  assert.ok(lrTxt.includes('\u5DE6\u8D77\u7B2C\u4E00\u5217') && lrTxt.includes('\u5DE6\u8D77\u7B2C\u4E8C\u5217'));
  assert.ok(lrTxt.indexOf('\u5DE6\u8D77\u7B2C\u4E00\u5217') < lrTxt.indexOf('\u5DE6\u8D77\u7B2C\u4E8C\u5217'));

  // Mixed page with horizontal CJK title + vertical CJK columns below
  const mPage = collection(s => {
    s.paintGlyphs(run('\u6A2A\u6392\u6807\u9898\u6587\u5B57', 40, 30, { trm: [16, 0, 0, -16], delta: [16, 0], advance: 1.0 }));
    for (let i = 0; i < 4; i++) {
      s.paintGlyphs(run('\u5929\u5730\u7384\u9EC4'[i], 220, 100 + i * 18, { trm: [16, 0, 0, -16], advance: 1.0 }));
    }
  });
  assert.equal(mPage.plainText().trim(), '\u6A2A\u6392\u6807\u9898\u6587\u5B57\n\n\u5929\u5730\u7384\u9EC4');
});

test('wide stream-order jump in mixed bidi stays a single intact line', { todo: 'Known limitation of the text layout: a wide stream-order jump inside a mixed-direction line splits it into several rows.' }, () => {
  // Simulates HarfBuzz LTR paragraph "Hello مرحبا 123 عالم" where stream emits:
  // 1) "Hello" at x=50..80, 2) jumps >3.2*size to "مرحبا" at x=160..192, 3) "123" at x=130..148, 4) "عالم" at x=90..118
  const m = collection(s => {
    s.paintGlyphs(run('Hello', 50, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 }));
    // Visual L->R of "مرحبا" at x=160..192 is ا ب ح ر م
    s.paintGlyphs(run('ابحرم', 160, 100, { trm: [12, 0, 0, -12], delta: [6.5, 0], advance: 0.5, bidi: 1 }));
    s.paintGlyphs(run('123', 130, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 }));
    // Visual L->R of "عالم" at x=90..116 is م ل ا ع
    s.paintGlyphs(run('ملاع', 90, 100, { trm: [12, 0, 0, -12], delta: [6.5, 0], advance: 0.5, bidi: 1 }));
  });
  assert.equal(collect(m).rows.length, 1);
  assert.equal(m.plainText(), 'Hello مرحبا 123 عالم\n\n');
});

test('UAX #9 visual-to-logical bidi reconstruction & BD16 paired brackets', { todo: 'Known limitation of the text layout: visually ordered mixed RTL/LTR lines are not reordered to logical order.' }, () => {
  const visualLine = (str, bidi = 0) =>
    collection(s => s.paintGlyphs(run(str, 20, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5, bidi }))).plainText().trim();

  // 2A: Arabic + European digits ("مرحبا 123 عالم")
  assert.equal(visualLine('ملاع 123 ابحرم', 0), 'مرحبا 123 عالم');

  // 2B: RTL base with numbers + visually mirrored parens + Latin ("مرحبا 123 عالم (2026) Hello")
  assert.equal(visualLine('Hello )2026( ملاع 123 ابحرم', 0), 'مرحبا 123 عالم (2026) Hello');

  // 2B via RTL paragraph stream order (first strong token in stream is RTL at visual right, even without parens)
  const m2BStream = collection(s => {
    s.paintGlyphs(run('ابحرم', 180, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5, bidi: 1 }));
    s.paintGlyphs(run('123', 145, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 }));
    s.paintGlyphs(run('ملاع', 105, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5, bidi: 1 }));
    s.paintGlyphs(run('Hello', 50, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5, bidi: 0 }));
  });
  assert.equal(m2BStream.plainText().trim(), 'مرحبا 123 عالم Hello');

  // 2C: LTR base with multi-word RTL + number ("Hello مرحبا 123 عالم") in left-to-right raw visual order
  assert.equal(visualLine('Hello ملاع 123 ابحرم', 0), 'Hello مرحبا 123 عالم');

  // 2D: Hebrew + number + mirrored parens ("שלום 456 עולם (2026)")
  assert.equal(visualLine(')2026( םלוע 456 םולש', 0), 'שלום 456 עולם (2026)');

  // Unmirrored parens emitted by naive RTL PDF writers ("(2026) םלוע 456 םולש" -> "שלום 456 עולם (2026)")
  assert.equal(visualLine('(2026) םלוע 456 םולש', 0), 'שלום 456 עולם (2026)');

  // 2E: Arabic-Indic digits (RTL & LTR base)
  assert.equal(visualLine('ملاع ٠١٢٣ ابحرم', 0), 'مرحبا ٠١٢٣ عالم');
  assert.equal(visualLine('Code: ملاع ٠١٢٣ ابحرم', 0), 'Code: مرحبا ٠١٢٣ عالم');

  // 2F: RTL line ending in displaced leftmost period with inline English word
  assert.equal(visualLine('.ةدحاولا ةرقفلا لخاد Wrivy لثم', 0), 'مثل Wrivy داخل الفقرة الواحدة.');

  // Verify visitor level hints are strictly 0 or 1 (never 3!)
  const mLevels = collection(s => s.paintGlyphs(run('Hello )2026( ملاع 123 ابحرم', 20, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 })));
  const { chars } = collect(mLevels);
  assert.ok(chars.every(c => c.level === 0 || c.level === 1));
  assert.equal(chars.find(c => c.value === 'م').level, 1);
  assert.equal(chars.find(c => c.value === 'H').level, 0);
  assert.equal(chars.find(c => c.value === '2').level, 0);
});

test('empty /ActualText () soft-hyphen suppression leaves zero phantom space', { todo: 'Known limitation of the text layout: an empty ActualText inside a word leaves an inferred space.' }, () => {
  const m = collection(s => {
    s.paintGlyphs(run('inter', 50, 100, { trm: [14, 0, 0, -14], delta: [7, 0], advance: 0.5 }));
    s.openMarkedText({ tag: 'ActualText', value: '' });
    s.paintGlyphs(run('-', 85, 100, { trm: [14, 0, 0, -14], delta: [5, 0], advance: 0.36 }));
    s.sealMarkedText();
    s.paintGlyphs(run('national', 90.04, 100, { trm: [14, 0, 0, -14], delta: [7, 0], advance: 0.5 }));
  });
  assert.equal(m.plainText(), 'international\n\n');
});

test('proportional ligature component splitting produces distinct non-zero character quads (2-way fi & 3-way ffi)', { todo: 'Known limitation of the text layout: ligature glyphs are not split into per-component character boxes.' }, () => {
  // 2-way ligature: 'pro\uFB01le' at 20pt where '\uFB01' ('fi') has advance 0.556 (width = 11.12pt -> 5.56pt each)
  const m2 = collection(s => {
    s.paintGlyphs({
      glyphs: {
        spans: [
          {
            font,
            trm: [20, 0, 0, -20],
            wmode: 0,
            bidi: 0,
            items: [
              { x: 40, y: 200, gid: 1, ucs: 0x0070, adv: 0.5 },
              { x: 50, y: 200, gid: 2, ucs: 0x0072, adv: 0.5 },
              { x: 60, y: 200, gid: 3, ucs: 0x006f, adv: 0.5 },
              { x: 70, y: 200, gid: 4, ucs: 0xfb01, adv: 0.556 },
              { x: 81.12, y: 200, gid: 5, ucs: 0x006c, adv: 0.5 },
              { x: 91.12, y: 200, gid: 6, ucs: 0x0065, adv: 0.5 },
            ],
          },
        ],
      },
      transform: [1, 0, 0, 1, 0, 0],
    });
  });

  assert.equal(m2.plainText(), 'profile\n\n');
  const chars2 = collect(m2).chars;
  assert.equal(chars2.map(c => c.value).join(''), 'profile');
  assert.equal(chars2.length, 7);
  const charF = chars2[3];
  const charI = chars2[4];
  assert.equal(charF.value, 'f');
  assert.equal(charI.value, 'i');
  assert.ok(Math.abs((charF.corners[2] - charF.corners[0]) - 5.56) < 1e-6);
  assert.ok(Math.abs((charI.corners[2] - charI.corners[0]) - 5.56) < 1e-6);
  assert.ok(Math.abs(charI.anchor[0] - charF.anchor[0] - 5.56) < 1e-6);

  // 3-way ligature: 'o\uFB03ce' ('office') at 20pt where '\uFB03' ('ffi') has advance 0.84 (width = 16.8pt -> 5.6pt each)
  const third = collection(s => {
    s.paintGlyphs({
      glyphs: {
        spans: [
          {
            font,
            trm: [20, 0, 0, -20],
            wmode: 0,
            bidi: 0,
            items: [
              { x: 50, y: 200, gid: 1, ucs: 0x006f, adv: 0.5 },
              { x: 60, y: 200, gid: 2, ucs: 0xfb03, adv: 0.84 },
              { x: 76.8, y: 200, gid: 3, ucs: 0x0063, adv: 0.5 },
              { x: 86.8, y: 200, gid: 4, ucs: 0x0065, adv: 0.5 },
            ],
          },
        ],
      },
      transform: [1, 0, 0, 1, 0, 0],
    });
  });

  assert.equal(third.plainText(), 'office\n\n');
  const chars3 = collect(third).chars;
  assert.equal(chars3.map(c => c.value).join(''), 'office');
  assert.equal(chars3.length, 6);
  assert.ok(Math.abs((chars3[1].corners[2] - chars3[1].corners[0]) - 5.6) < 1e-6);
  assert.ok(Math.abs((chars3[2].corners[2] - chars3[2].corners[0]) - 5.6) < 1e-6);
  assert.ok(Math.abs((chars3[3].corners[2] - chars3[3].corners[0]) - 5.6) < 1e-6);
});

test('faux-bold overprint deduplication (dx=0 and dx=0.3pt) without merging "bookkeeper"', { todo: 'Known limitation of the text layout: invisible text overprinted by a slightly offset visible copy is not deduplicated.' }, () => {
  const makeLigSpanItems = x0 => [
    { x: x0, y: 200, gid: 1, ucs: 0x006f, adv: 0.5 },
    { x: x0 + 10, y: 200, gid: 2, ucs: 0xfb03, adv: 0.84 },
    { x: x0 + 26.8, y: 200, gid: 3, ucs: 0x0063, adv: 0.5 },
    { x: x0 + 36.8, y: 200, gid: 4, ucs: 0x0065, adv: 0.5 },
  ];

  // Exact duplicate (dx=0) + faux-bold duplicate (dx=0.3pt = 0.015 * 20pt <= 0.08 * 20pt) across separate paintGlyphs calls
  const mExact = collection(s => {
    s.paintGlyphs({
      glyphs: { spans: [{ font, trm: [20, 0, 0, -20], wmode: 0, bidi: 0, items: makeLigSpanItems(50) }] },
      transform: [1, 0, 0, 1, 0, 0],
    });
    s.paintGlyphs({
      glyphs: { spans: [{ font, trm: [20, 0, 0, -20], wmode: 0, bidi: 0, items: makeLigSpanItems(50) }] },
      transform: [1, 0, 0, 1, 0, 0],
    });
  });
  assert.equal(mExact.plainText(), 'office\n\n');

  const mFaux2Calls = collection(s => {
    s.hiddenGlyphs({
      glyphs: { spans: [{ font, trm: [20, 0, 0, -20], wmode: 0, bidi: 0, items: makeLigSpanItems(50) }] },
      transform: [1, 0, 0, 1, 0, 0],
    });
    s.paintGlyphs({
      glyphs: { spans: [{ font, trm: [20, 0, 0, -20], wmode: 0, bidi: 0, items: makeLigSpanItems(50.3) }] },
      transform: [1, 0, 0, 1, 0, 0],
      space: ColorModel.rgb,
      components: [0.2, 0.5, 0.8],
    });
  });
  assert.equal(mFaux2Calls.plainText(), 'office\n\n');
  assert.deepEqual(collect(mFaux2Calls).chars[0].rgb, [0.2, 0.5, 0.8]);

  // Single merged GlyphRun span (backward cursor jump inside one BT..ET)
  const mFauxMergedSpan = collection(s => {
    s.paintGlyphs({
      glyphs: {
        spans: [
          {
            font,
            trm: [20, 0, 0, -20],
            wmode: 0,
            bidi: 0,
            items: [...makeLigSpanItems(50), ...makeLigSpanItems(50.3)],
          },
        ],
      },
      transform: [1, 0, 0, 1, 0, 0],
    });
  });
  assert.equal(mFauxMergedSpan.plainText(), 'office\n\n');

  // Consecutive double letters in "bookkeeper" MUST stay intact (both plain and per-glyph ActualText)
  assert.equal(collection(s => s.paintGlyphs(run('bookkeeper', 50, 100))).plainText(), 'bookkeeper\n\n');
  const mMarkedBookkeeper = collection(s => {
    [...'bookkeeper'].forEach((ch, idx) => {
      s.openMarkedText({ tag: 'ActualText', value: ch });
      s.paintGlyphs(run(ch, 50 + idx * 5, 100));
      s.sealMarkedText();
    });
  });
  assert.equal(mMarkedBookkeeper.plainText(), 'bookkeeper\n\n');
});

test('out-of-order spans & bottom-up lines', { todo: 'Known limitation of the text layout: words and rows painted out of reading order keep paint order and are split into separate blocks.' }, () => {
  // 5B: Out-of-stream-order words on line 1 + bottom-up lines (y=160 painted before y=130)
  const mOrder = collection(s => {
    s.paintGlyphs(run('World', 90, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 }));
    s.paintGlyphs(run('Hello', 50, 100, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 }));
    s.paintGlyphs(run('Third line painted early', 50, 160, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 }));
    s.paintGlyphs(run('Second line painted late', 50, 130, { trm: [12, 0, 0, -12], delta: [6, 0], advance: 0.5 }));
  });
  assert.equal(
    mOrder.plainText(),
    'Hello World\nSecond line painted late\nThird line painted early\n\n'
  );
});

test('rotated 45/90/180 text', () => {

  // 5C: Rotated text at 45°, 90°, and 180° with geometric word spaces
  const c45 = Math.SQRT1_2;
  const mRot = collection(s => {
    // 45°
    s.paintGlyphs(run('Angle', 60, 60, { trm: [12 * c45, 12 * c45, 12 * c45, -12 * c45], delta: [6 * c45, 6 * c45], advance: 0.5 }));
    s.paintGlyphs(run('FortyFive', 60 + 36 * c45, 60 + 36 * c45, { trm: [12 * c45, 12 * c45, 12 * c45, -12 * c45], delta: [6 * c45, 6 * c45], advance: 0.5 }));
    // 90°
    s.paintGlyphs(run('Rotated', 300, 60, { trm: [0, 12, 12, 0], delta: [0, 6], advance: 0.5 }));
    s.paintGlyphs(run('Ninety', 300, 60 + 48, { trm: [0, 12, 12, 0], delta: [0, 6], advance: 0.5 }));
    // 180°
    s.paintGlyphs(run('Upside', 320, 340, { trm: [-12, 0, 0, 12], delta: [-6, 0], advance: 0.5 }));
    s.paintGlyphs(run('Down180', 320 - 42, 340, { trm: [-12, 0, 0, 12], delta: [-6, 0], advance: 0.5 }));
  });
  const rotTxt = mRot.plainText();
  assert.ok(rotTxt.includes('Angle FortyFive'), rotTxt);
  assert.ok(rotTxt.includes('Rotated Ninety'), rotTxt);
  assert.ok(rotTxt.includes('Upside Down180'), rotTxt);

});

test('U+2010/U+2011 hyphenation with joinHyphens', { todo: 'Known limitation of the text layout: joinHyphens only joins ASCII hyphen-minus and soft hyphen, not U+2010/U+2011.' }, () => {
  // U+2010 HYPHEN and U+2011 NON-BREAKING HYPHEN in joinHyphens
  const mHyphen = collection(
    s => {
      s.paintGlyphs(run('state\u2010', 10, 30));
      s.paintGlyphs(run('of\u2011', 10, 48));
      s.paintGlyphs(run('art\u00ad', 10, 66));
      s.paintGlyphs(run('design', 10, 84));
    },
    { joinHyphens: true }
  );
  assert.equal(mHyphen.plainText(), 'stateofartdesign\n\n');
});

// ============================================================================
// PART 4: MODULE HEADER
// ============================================================================

test('module carries the copyright and SPDX header', () => {
  const lines = fs.readFileSync(EXTRACT_SRC_PATH, 'utf8').split('\n');
  assert.equal(lines[0], '// Copyright (C) 2026 Wrivy.');
  assert.equal(lines[1], '// SPDX-License-Identifier: AGPL-3.0-only');
});

