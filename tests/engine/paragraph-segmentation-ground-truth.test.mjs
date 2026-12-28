// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPdf, extractPageText } from '../../runtime/engine/pdf/index.mjs';
import { open, analyze } from '../../runtime/engine/core.mjs';

function buildSyntheticPdf(contentStream, width = 595, height = 842) {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
    '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>\nendobj\n',
    `7 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'utf8')} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
  ];

  let out = '%PDF-1.7\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj;
  }
  const xrefStart = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'utf8'));
}

const pdfEscape = s => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const drawLine = (fontKey, size, x, y, text) =>
  `BT /${fontKey} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET`;

function sectionTexts(bytes) {
  const doc = openPdf(bytes);
  const map = extractPageText(doc.page(0));
  return map.sections.map(sec =>
    sec.rows.map(r => r.chars.map(c => c.value).join('').trim()).join(' '),
  );
}

function analyzedTexts(bytes) {
  const doc = open(bytes);
  const { model } = analyze(doc, 0, false);
  return model.paragraphs.map(p => p.text.replace(/\s+/g, ' ').trim());
}

test('ground-truth 1: heading + body paragraph split cleanly', () => {
  const stream = [
    drawLine('F2', 18, 72, 760, 'System Architecture Overview'),
    drawLine('F1', 11, 72, 736, 'The document processing pipeline separates page parsing from layout'),
    drawLine('F1', 11, 72, 721, 'reconstruction so downstream consumers receive structured text blocks'),
    drawLine('F1', 11, 72, 706, 'with deterministic geometry and font metadata.'),
  ].join('\n');

  const bytes = buildSyntheticPdf(stream);
  const expected = [
    'System Architecture Overview',
    'The document processing pipeline separates page parsing from layout reconstruction so downstream consumers receive structured text blocks with deterministic geometry and font metadata.',
  ];

  assert.deepEqual(sectionTexts(bytes), expected);
  assert.deepEqual(analyzedTexts(bytes), expected);
});

test('ground-truth 2: multi-level headings (including same-size bold heading) split from body', () => {
  const stream = [
    drawLine('F2', 20, 72, 770, '1. Distributed Storage Design'),
    drawLine('F2', 14, 72, 742, '1.1 Replication Protocol'),
    drawLine('F2', 11, 72, 720, '1.1.1 Quorum Write Guarantees'),
    drawLine('F1', 11, 72, 704, 'Every committed mutation must be acknowledged by a strict majority of'),
    drawLine('F1', 11, 72, 689, 'voting replicas before the coordinator confirms completion to clients.'),
    drawLine('F2', 14, 72, 662, '1.2 Snapshot Recovery'),
    drawLine('F1', 11, 72, 642, 'Followers lagging behind the retained log window install a compacted'),
    drawLine('F1', 11, 72, 627, 'checkpoint image and then replay incremental entries in order.'),
  ].join('\n');

  const bytes = buildSyntheticPdf(stream);
  const expected = [
    '1. Distributed Storage Design',
    '1.1 Replication Protocol',
    '1.1.1 Quorum Write Guarantees',
    'Every committed mutation must be acknowledged by a strict majority of voting replicas before the coordinator confirms completion to clients.',
    '1.2 Snapshot Recovery',
    'Followers lagging behind the retained log window install a compacted checkpoint image and then replay incremental entries in order.',
  ];

  assert.deepEqual(sectionTexts(bytes), expected);
  assert.deepEqual(analyzedTexts(bytes), expected);
});

test('ground-truth 3: paragraph spacing splits consecutive paragraphs with same font and size', () => {
  const stream = [
    drawLine('F1', 11, 72, 760, 'First paragraph line one establishes the modal intra-paragraph baseline'),
    drawLine('F1', 11, 72, 746, 'step of fourteen points across multiple wrapped lines in the column'),
    drawLine('F1', 11, 72, 732, 'so that noticeably larger vertical gaps stand out clearly'),
    // 23pt baseline jump vs 14pt modal leading (1.64x), without terminal period on line above
    drawLine('F1', 11, 72, 709, 'Second paragraph starts after extra paragraph spacing and continues'),
    drawLine('F1', 11, 72, 695, 'with the exact same eleven point typeface and fourteen point leading'),
    drawLine('F1', 11, 72, 681, 'across its own wrapped body lines.'),
  ].join('\n');

  const bytes = buildSyntheticPdf(stream);
  const expected = [
    'First paragraph line one establishes the modal intra-paragraph baseline step of fourteen points across multiple wrapped lines in the column so that noticeably larger vertical gaps stand out clearly',
    'Second paragraph starts after extra paragraph spacing and continues with the exact same eleven point typeface and fourteen point leading across its own wrapped body lines.',
  ];

  assert.deepEqual(sectionTexts(bytes), expected);
  assert.deepEqual(analyzedTexts(bytes), expected);
});

test('ground-truth 4: first-line indent splits paragraphs under uniform line leading', () => {
  const stream = [
    drawLine('F1', 11, 94, 760, 'Indented paragraph one begins twenty-two points to the right of the'),
    drawLine('F1', 11, 72, 746, 'left column margin and wraps flush to the seventy-two point margin on'),
    drawLine('F1', 11, 72, 732, 'subsequent lines with uniform fourteen point baseline spacing throughout'),
    // Exact same 14pt baseline step (zero extra paragraph spacing), indented by 22pt (2em)
    drawLine('F1', 11, 94, 718, 'Indented paragraph two begins on the very next fourteen point grid'),
    drawLine('F1', 11, 72, 704, 'line without extra vertical gap, signaled solely by its first-line'),
    drawLine('F1', 11, 72, 690, 'indentation relative to the established left column edge.'),
  ].join('\n');

  const bytes = buildSyntheticPdf(stream);
  const expected = [
    'Indented paragraph one begins twenty-two points to the right of the left column margin and wraps flush to the seventy-two point margin on subsequent lines with uniform fourteen point baseline spacing throughout',
    'Indented paragraph two begins on the very next fourteen point grid line without extra vertical gap, signaled solely by its first-line indentation relative to the established left column edge.',
  ];

  // Editor paragraphs (analyze) split on the indent.
  assert.deepEqual(analyzedTexts(bytes), expected);
});

test('ground-truth 4 (plain-text sections): first-line indent splits sections under uniform line leading', { todo: 'Known limitation of the text layout: plain-text sections do not split on a first-line indent when line leading is uniform; editor paragraphs do.' }, () => {
  const stream = [
    drawLine('F1', 11, 94, 760, 'Indented paragraph one begins twenty-two points to the right of the'),
    drawLine('F1', 11, 72, 746, 'left column margin and wraps flush to the seventy-two point margin on'),
    drawLine('F1', 11, 72, 732, 'subsequent lines with uniform fourteen point baseline spacing throughout'),
    // Exact same 14pt baseline step (zero extra paragraph spacing), indented by 22pt (2em)
    drawLine('F1', 11, 94, 718, 'Indented paragraph two begins on the very next fourteen point grid'),
    drawLine('F1', 11, 72, 704, 'line without extra vertical gap, signaled solely by its first-line'),
    drawLine('F1', 11, 72, 690, 'indentation relative to the established left column edge.'),
  ].join('\n');

  const bytes = buildSyntheticPdf(stream);
  const expected = [
    'Indented paragraph one begins twenty-two points to the right of the left column margin and wraps flush to the seventy-two point margin on subsequent lines with uniform fourteen point baseline spacing throughout',
    'Indented paragraph two begins on the very next fourteen point grid line without extra vertical gap, signaled solely by its first-line indentation relative to the established left column edge.',
  ];

  assert.deepEqual(sectionTexts(bytes), expected);
});

test('ground-truth 5: two-column layout with narrow 12pt gutter and inline superscripts never merges across columns', { todo: 'Known limitation of the text layout: a raised footnote digit after a word gets an inferred space ("Lin 2"), and plain-text sections of side-by-side columns keep paint order.' }, () => {
  // Left column ends near x=291, right column starts at x=304 (~13pt / ~1.3em gutter),
  // preceded by a centered full-width paper title and author line with raised superscripts.
  const stream = [
    drawLine('F2', 16, 135, 780, 'Compiler Optimization in Two-Column Layout'),
    drawLine('F1', 11, 190, 758, 'Alice Chen'),
    drawLine('F1', 7, 244.5, 762, '1'),
    drawLine('F1', 11, 249, 758, ', Bob Lin'),
    drawLine('F1', 7, 294, 762, '2'),
    // Interleaved left/right column lines at identical y baselines with narrow ~13pt gutter
    drawLine('F1', 10, 54, 720, 'Left column first paragraph presents the'),
    drawLine('F1', 10, 304, 720, 'Right column first paragraph evaluates'),
    drawLine('F1', 10, 54, 707, 'intermediate graph representation used'),
    drawLine('F1', 10, 304, 707, 'throughput across benchmark workloads'),
    drawLine('F1', 10, 54, 694, 'for speculative type specialization.'),
    drawLine('F1', 10, 304, 694, 'under strict memory budgets.'),
    // Second paragraph in each column separated by paragraph spacing
    drawLine('F1', 10, 54, 672, 'Left column second paragraph details'),
    drawLine('F1', 10, 304, 672, 'Right column second paragraph summarizes'),
    drawLine('F1', 10, 54, 659, 'guard elimination and loop hoisting.'),
    drawLine('F1', 10, 304, 659, 'future register allocation extensions.'),
  ].join('\n');

  const bytes = buildSyntheticPdf(stream);
  const expectedSections = [
    'Compiler Optimization in Two-Column Layout',
    'Alice Chen1, Bob Lin2',
    'Left column first paragraph presents the intermediate graph representation used for speculative type specialization.',
    'Left column second paragraph details guard elimination and loop hoisting.',
    'Right column first paragraph evaluates throughput across benchmark workloads under strict memory budgets.',
    'Right column second paragraph summarizes future register allocation extensions.',
  ];

  assert.deepEqual(sectionTexts(bytes), expectedSections);

  const doc = open(bytes);
  const { model } = analyze(doc, 0, false);
  assert.equal(model.paragraphs.length, 6);
  assert.equal(model.paragraphs[0].text.trim(), 'Compiler Optimization in Two-Column Layout');
  assert.equal(model.paragraphs[1].text.replace(/\s+/g, ' ').trim(), 'Alice Chen1, Bob Lin2');
  // Verify no analyzed paragraph spans across the x=298 column gutter beyond header band
  const bodyParas = model.paragraphs.slice(2);
  for (const p of bodyParas) {
    const spansGutter = p.rect[0] < 295 && p.rect[2] > 300;
    assert.equal(spansGutter, false, `Body paragraph crossed column gutter: ${p.text}`);
  }
});

test('ground-truth 6: table cells stay separated instead of merging into a single paragraph', () => {
  const rules = [
    '0.5 w',
    '60 770 m 520 770 l S',
    '60 744 m 520 744 l S',
    '60 718 m 520 718 l S',
    '60 692 m 520 692 l S',
    '60 770 m 60 692 l S',
    '210 770 m 210 692 l S',
    '365 770 m 365 692 l S',
    '520 770 m 520 692 l S',
  ].join('\n');

  const cells = [
    drawLine('F2', 10, 70, 754, 'Metric'),
    drawLine('F2', 10, 220, 754, 'Baseline'),
    drawLine('F2', 10, 375, 754, 'Optimized'),
    drawLine('F1', 10, 70, 728, 'Latency'),
    drawLine('F1', 10, 220, 728, '42 ms'),
    drawLine('F1', 10, 375, 728, '11 ms'),
    drawLine('F1', 10, 70, 702, 'Memory'),
    drawLine('F1', 10, 220, 702, '128 MB'),
    drawLine('F1', 10, 375, 702, '64 MB'),
  ].join('\n');

  const bytes = buildSyntheticPdf(`${rules}\n${cells}`);
  const secs = sectionTexts(bytes);
  assert.equal(secs.length, 9);
  assert.deepEqual(
    secs.slice().sort(),
    ['Metric', 'Baseline', 'Optimized', 'Latency', '42 ms', '11 ms', 'Memory', '128 MB', '64 MB'].sort(),
  );

  // Horizontal cells in analyze() must never merge across columns into "Metric Baseline Optimized"
  const paras = analyzedTexts(bytes);
  assert.ok(paras.length >= 3, `Expected separated table columns/cells, got ${paras.length}`);
  for (const text of paras) {
    assert.ok(!text.includes('Metric Baseline'), `Header row merged horizontally: ${text}`);
    assert.ok(!text.includes('Latency 42 ms'), `Data row merged horizontally: ${text}`);
    assert.ok(!text.includes('Memory 128 MB'), `Data row merged horizontally: ${text}`);
  }
});
