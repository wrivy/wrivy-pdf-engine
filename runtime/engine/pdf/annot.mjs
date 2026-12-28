// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only

import { PdfValue } from "./values.mjs";
import { Affine, normalizeRect, transformPoint, transformRect } from "./geometry.mjs";
import { ByteWriter, formatReal } from "./util.mjs";
import { PageView } from "./page.mjs";
import { redactPage, redactionRegions } from "./redact.mjs";

/**
 * Format stroke or fill color operators (`G`/`RG`/`K` or `g`/`rg`/`k`).
 * @param {number[] | null} color
 * @param {boolean} stroke
 * @returns {string}
 */
function colorCommand(color, stroke) {
  if (!color || color.length === 0) return "";
  if (color.length === 1) {
    return `${formatReal(color[0])} ${stroke ? "G" : "g"}\n`;
  }
  if (color.length === 3) {
    return `${formatReal(color[0])} ${formatReal(color[1])} ${formatReal(color[2])} ${stroke ? "RG" : "rg"}\n`;
  }
  if (color.length === 4) {
    return `${formatReal(color[0])} ${formatReal(color[1])} ${formatReal(color[2])} ${formatReal(color[3])} ${stroke ? "K" : "k"}\n`;
  }
  return "";
}

/**
 * Read a PDF color array (`/C` or `/IC`) into `number[] | null`.
 * @param {PdfValue} entry
 * @returns {number[] | null}
 */
function readColorArray(entry) {
  if (!entry || !entry.holdsList() || entry.length === 0) return null;
  const out = [];
  for (let i = 0; i < entry.length; i++) {
    out.push(entry.lookup(i).numberValue());
  }
  return out;
}

/**
 * Wrapper around a PDF `/Annot` dictionary attached to a `PageView`.
 */
export class PageAnnotation {
  /**
   * @param {PageView} page
   * @param {PdfValue} annotRef
   */
  constructor(page, annotRef) {
    this.page = page;
    this.doc = page.doc;
    this._ref = annotRef;
  }

  /** @returns {PdfValue} */
  getObject() {
    return this._ref;
  }

  /** @returns {string} */
  getType() {
    return this._ref.lookup("Subtype").nameValue();
  }

  /** @returns {number} */
  getFlags() {
    const f = this._ref.lookup("F");
    return f.holdsInteger() ? f.numberValue() : 0;
  }

  /** @param {number} flags */
  setFlags(flags) {
    this._ref.assign("F", this.doc.newInteger(flags | 0));
  }

  /** @returns {string} */
  getContents() {
    return this._ref.lookup("Contents").stringValue();
  }

  /** @param {string | null} text */
  setContents(text) {
    if (text === null || text === undefined) {
      this._ref.removeEntry("Contents");
    } else {
      this._ref.assign("Contents", this.doc.newString(String(text)));
    }
  }

  /** @returns {string} */
  getAuthor() {
    return this._ref.lookup("T").stringValue();
  }

  /** @param {string | null} author */
  setAuthor(author) {
    if (author === null || author === undefined) {
      this._ref.removeEntry("T");
    } else {
      this._ref.assign("T", this.doc.newString(String(author)));
    }
  }

  /** @returns {boolean} */
  hasRect() {
    const r = this._ref.lookup("Rect");
    return r.holdsList() && r.length >= 4;
  }

  /**
   * Return the annotation rectangle in top-left page coordinates (`[0, 0, 0, 0]` when `/Rect` is absent).
   * @returns {[number, number, number, number]}
   */
  getRect() {
    if (!this.hasRect()) {
      return [0, 0, 0, 0];
    }
    const r = this._ref.lookup("Rect");
    const userRect = [
      r.lookup(0).numberValue(),
      r.lookup(1).numberValue(),
      r.lookup(2).numberValue(),
      r.lookup(3).numberValue(),
    ];
    return transformRect(userRect, this.page.getTransform("CropBox"));
  }

  /**
   * Set `/Rect` from top-left page coordinates `r` (`[x0, y0, x1, y1]`), converting back to PDF user space.
   * @param {number[]} r
   */
  setRect(r) {
    if (!Array.isArray(r) || r.length < 4) {
      throw new TypeError("setRect expects a 4-number rectangle [x0, y0, x1, y1]");
    }
    const toUser = Affine.inverse(this.page.getTransform("CropBox"));
    const userRect = transformRect(r, toUser);
    this._ref.assign("Rect", this.doc.newArray(userRect));
  }

  /** @returns {[number, number, number, number]} */
  getBounds() {
    return this.getRect();
  }

  /** @returns {number[] | null} */
  getColor() {
    return readColorArray(this._ref.lookup("C"));
  }

  /** @param {number[] | null} color */
  setColor(color) {
    if (!color || color.length === 0) {
      this._ref.assign("C", this.doc.newArray([]));
    } else {
      this._ref.assign("C", this.doc.newArray(color.map((n) => Number(n))));
    }
  }

  /** @returns {number[] | null} */
  getInteriorColor() {
    return readColorArray(this._ref.lookup("IC"));
  }

  /** @param {number[] | null} color */
  setInteriorColor(color) {
    if (!color || color.length === 0) {
      this._ref.removeEntry("IC");
    } else {
      this._ref.assign("IC", this.doc.newArray(color.map((n) => Number(n))));
    }
  }

  /** @returns {number} */
  getOpacity() {
    const ca = this._ref.lookup("CA");
    return ca.holdsNumber() ? ca.numberValue() : 1;
  }

  /** @param {number} alpha */
  setOpacity(alpha) {
    this._ref.assign("CA", this.doc.newReal(Math.max(0, Math.min(1, Number(alpha)))));
  }

  /** @returns {number} */
  getBorderWidth() {
    const bs = this._ref.lookup("BS");
    if (bs.holdsDictionary() && bs.lookup("W").holdsNumber()) {
      return bs.lookup("W").numberValue();
    }
    const border = this._ref.lookup("Border");
    if (border.holdsList() && border.length >= 3 && border.lookup(2).holdsNumber()) {
      return border.lookup(2).numberValue();
    }
    return 1;
  }

  /** @param {number} width */
  setBorderWidth(width) {
    const w = Math.max(0, Number(width));
    let bs = this._ref.lookup("BS");
    if (!bs.holdsDictionary()) {
      bs = this.doc.newDictionary({ Type: this.doc.newName("Border") });
      this._ref.assign("BS", bs);
    }
    bs.assign("W", this.doc.newReal(w));
  }

  /** @returns {string} */
  getIcon() {
    const n = this._ref.lookup("Name");
    if (n.holdsName()) return n.nameValue();
    return this.getType() === "Text" ? "Note" : "";
  }

  /** @param {string} name */
  setIcon(name) {
    if (!name) {
      this._ref.removeEntry("Name");
    } else {
      this._ref.assign("Name", this.doc.newName(String(name)));
    }
  }

  /** @returns {boolean} */
  getIsOpen() {
    const open = this._ref.lookup("Open");
    if (open.holdsBoolean()) return open.boolValue();
    const popup = this._ref.lookup("Popup");
    if (popup.holdsDictionary() && popup.lookup("Open").holdsBoolean()) {
      return popup.lookup("Open").boolValue();
    }
    return false;
  }

  /** @param {boolean} open */
  setIsOpen(open) {
    const flag = Boolean(open);
    this._ref.assign("Open", this.doc.newBoolean(flag));
    const popup = this._ref.lookup("Popup");
    if (popup.holdsDictionary()) {
      popup.assign("Open", this.doc.newBoolean(flag));
    }
  }

  /** @returns {boolean} */
  hasPopup() {
    return this._ref.lookup("Popup").holdsDictionary();
  }

  /**
   * Return the associated `/Popup` rectangle in top-left page coordinates (`[0, 0, 0, 0]` if absent).
   * @returns {[number, number, number, number]}
   */
  getPopup() {
    const popup = this._ref.lookup("Popup");
    if (!popup.holdsDictionary()) return [0, 0, 0, 0];
    const r = popup.lookup("Rect");
    if (!r.holdsList() || r.length < 4) return [0, 0, 0, 0];
    const userRect = [
      r.lookup(0).numberValue(),
      r.lookup(1).numberValue(),
      r.lookup(2).numberValue(),
      r.lookup(3).numberValue(),
    ];
    return transformRect(userRect, this.page.getTransform("CropBox"));
  }

  /**
   * Create or update `/Popup` from a page-space rectangle `r` (or link an existing annotation/dict).
   * @param {number[] | PageAnnotation | PdfValue | null} r
   */
  setPopup(r) {
    if (r === null || r === undefined) {
      this._ref.removeEntry("Popup");
      return;
    }
    if (r instanceof PageAnnotation) {
      this._ref.assign("Popup", r.getObject());
      return;
    }
    if (r instanceof PdfValue) {
      this._ref.assign("Popup", r);
      return;
    }
    if (Array.isArray(r) && r.length >= 4) {
      const userRect = transformRect(r, Affine.inverse(this.page.getTransform("CropBox")));
      let popupRef = this._ref.lookup("Popup");
      if (!popupRef.holdsDictionary()) {
        const popupDict = this.doc.newDictionary({
          Type: this.doc.newName("Annot"),
          Subtype: this.doc.newName("Popup"),
          Parent: this._ref,
          Rect: this.doc.newArray(userRect),
          Open: this.doc.newBoolean(this.getIsOpen()),
        });
        popupRef = this.doc.addObject(popupDict);
        this._ref.assign("Popup", popupRef);
        let annots = this.page.getObject().lookup("Annots");
        if (!annots.holdsList()) {
          annots = this.doc.newArray([]);
          this.page.getObject().assign("Annots", annots);
        }
        annots.appendItem(popupRef);
      } else {
        popupRef.assign("Rect", this.doc.newArray(userRect));
      }
    }
  }

  /**
   * Return `/QuadPoints` transformed into page coordinate space (`Array<number[8]>`).
   * @returns {number[][]}
   */
  getQuadPoints() {
    const qp = this._ref.lookup("QuadPoints");
    if (!qp.holdsList() || qp.length < 8) return [];
    const toPage = this.page.getTransform("CropBox");
    const out = [];
    for (let i = 0; i + 7 < qp.length; i += 8) {
      const quad = [];
      for (let k = 0; k < 8; k += 2) {
        const [px, py] = transformPoint(qp.lookup(i + k).numberValue(), qp.lookup(i + k + 1).numberValue(), toPage);
        quad.push(px, py);
      }
      out.push(quad);
    }
    return out;
  }

  /**
   * Set `/QuadPoints` from page-space quads (each quad may be an 8-number array or 4 `[x, y]` points),
   * converting every vertex back into PDF user space.
   *
   * @param {Array<number[] | Array<[number, number]>>} quads
   */
  setQuadPoints(quads) {
    if (!Array.isArray(quads) || quads.length === 0) {
      this._ref.removeEntry("QuadPoints");
      return;
    }
    const toUser = Affine.inverse(this.page.getTransform("CropBox"));
    const flatUser = [];

    // Support flat `[x1..y4, ...]` or array of quads
    const quadList = typeof quads[0] === "number" ? [/** @type {number[]} */ (quads)] : quads;

    for (const q of quadList) {
      if (!Array.isArray(q)) continue;
      if (q.length === 4 && Array.isArray(q[0])) {
        for (let k = 0; k < 4; k++) {
          const [ux, uy] = transformPoint(q[k][0], q[k][1], toUser);
          flatUser.push(ux, uy);
        }
      } else if (q.length >= 8) {
        for (let k = 0; k + 1 < q.length; k += 2) {
          const [ux, uy] = transformPoint(q[k], q[k + 1], toUser);
          flatUser.push(ux, uy);
        }
      }
    }

    this._ref.assign("QuadPoints", this.doc.newArray(flatUser));
  }

  /** @returns {string | null} */
  getLanguage() {
    const lang = this._ref.lookup("Lang");
    if (!lang.isAbsent()) return lang.stringValue();
    return this.doc.getLanguage();
  }

  /**
   * Synthesize a standard ISO 32000-1 `/AP /N` Form XObject appearance stream for this annotation.
   * @returns {this}
   */
  update() {
    const subtype = this.getType();
    if (!this.hasRect()) {
      if (subtype === "Text") {
        this._ref.assign("Rect", this.doc.newArray([0, 0, 20, 20]));
      } else {
        return this;
      }
    }

    const rArr = this._ref.lookup("Rect");
    const [ux0, uy0, ux1, uy1] = normalizeRect([
      rArr.lookup(0).numberValue(),
      rArr.lookup(1).numberValue(),
      rArr.lookup(2).numberValue(),
      rArr.lookup(3).numberValue(),
    ]);
    const w = Math.max(1, ux1 - ux0);
    const h = Math.max(1, uy1 - uy0);

    const color = this.getColor();
    const interior = this.getInteriorColor();
    const opacity = this.getOpacity();
    const bw = this.getBorderWidth();

    const writer = new ByteWriter(256);
    const resources = this.doc.newDictionary();
    const needMultiply = subtype === "Highlight";

    if (opacity < 1 || needMultiply) {
      const gsDict = this.doc.newDictionary({
        Type: this.doc.newName("ExtGState"),
        ca: this.doc.newReal(subtype === "Highlight" && opacity === 1 ? 0.45 : opacity),
        CA: this.doc.newReal(opacity),
      });
      if (needMultiply) {
        gsDict.assign("BM", this.doc.newName("Multiply"));
      }
      resources.assign("ExtGState", this.doc.newDictionary({ GS0: gsDict }));
    }

    writer.writeAscii("q\n");
    if (opacity < 1 || needMultiply) {
      writer.writeAscii("/GS0 gs\n");
    }

    const quadUser = this._ref.lookup("QuadPoints");

    switch (subtype) {
      case "Text": {
        const fill = color || [1, 0.92, 0.35];
        writer.writeAscii(colorCommand(fill, false));
        writer.writeAscii("0.2 G 1 w\n");
        writer.writeAscii(`1 1 ${formatReal(w - 2)} ${formatReal(h - 2)} re B\n`);
        writer.writeAscii(
          `4 ${formatReal(h * 0.7)} m ${formatReal(w - 4)} ${formatReal(h * 0.7)} l ` +
          `4 ${formatReal(h * 0.5)} m ${formatReal(w - 4)} ${formatReal(h * 0.5)} l ` +
          `4 ${formatReal(h * 0.3)} m ${formatReal(w * 0.65)} ${formatReal(h * 0.3)} l S\n`
        );
        break;
      }

      case "Square":
      case "Redact": {
        const strokeCol = color || (subtype === "Redact" ? [0.85, 0.1, 0.1] : [0, 0, 0]);
        if (interior && interior.length > 0) {
          writer.writeAscii(colorCommand(interior, false));
        }
        writer.writeAscii(colorCommand(strokeCol, true));
        const half = bw * 0.5;
        writer.writeAscii(`${formatReal(bw)} w\n`);
        writer.writeAscii(
          `${formatReal(half)} ${formatReal(half)} ${formatReal(Math.max(0, w - bw))} ${formatReal(Math.max(0, h - bw))} re `
        );
        writer.writeAscii(interior && interior.length > 0 ? (bw > 0 ? "B\n" : "f\n") : "S\n");
        break;
      }

      case "Circle": {
        const strokeCol = color || [0, 0, 0];
        if (interior && interior.length > 0) {
          writer.writeAscii(colorCommand(interior, false));
        }
        writer.writeAscii(colorCommand(strokeCol, true));
        writer.writeAscii(`${formatReal(bw)} w\n`);
        const rx = Math.max(0.5, (w - bw) * 0.5);
        const ry = Math.max(0.5, (h - bw) * 0.5);
        const cx = w * 0.5;
        const cy = h * 0.5;
        const k = 0.5522847498;
        writer.writeAscii(`${formatReal(cx + rx)} ${formatReal(cy)} m\n`);
        writer.writeAscii(`${formatReal(cx + rx)} ${formatReal(cy + ry * k)} ${formatReal(cx + rx * k)} ${formatReal(cy + ry)} ${formatReal(cx)} ${formatReal(cy + ry)} c\n`);
        writer.writeAscii(`${formatReal(cx - rx * k)} ${formatReal(cy + ry)} ${formatReal(cx - rx)} ${formatReal(cy + ry * k)} ${formatReal(cx - rx)} ${formatReal(cy)} c\n`);
        writer.writeAscii(`${formatReal(cx - rx)} ${formatReal(cy - ry * k)} ${formatReal(cx - rx * k)} ${formatReal(cy - ry)} ${formatReal(cx)} ${formatReal(cy - ry)} c\n`);
        writer.writeAscii(`${formatReal(cx + rx * k)} ${formatReal(cy - ry)} ${formatReal(cx + rx)} ${formatReal(cy - ry * k)} ${formatReal(cx + rx)} ${formatReal(cy)} c h\n`);
        writer.writeAscii(interior && interior.length > 0 ? (bw > 0 ? "B\n" : "f\n") : "S\n");
        break;
      }

      case "Highlight": {
        const fill = color || [1, 0.95, 0.2];
        writer.writeAscii(colorCommand(fill, false));
        if (quadUser.holdsList() && quadUser.length >= 8) {
          for (let i = 0; i + 7 < quadUser.length; i += 8) {
            let qx0 = Infinity, qy0 = Infinity, qx1 = -Infinity, qy1 = -Infinity;
            for (let k = 0; k < 8; k += 2) {
              const px = quadUser.lookup(i + k).numberValue() - ux0;
              const py = quadUser.lookup(i + k + 1).numberValue() - uy0;
              if (px < qx0) qx0 = px;
              if (py < qy0) qy0 = py;
              if (px > qx1) qx1 = px;
              if (py > qy1) qy1 = py;
            }
            writer.writeAscii(`${formatReal(qx0)} ${formatReal(qy0)} ${formatReal(qx1 - qx0)} ${formatReal(qy1 - qy0)} re f\n`);
          }
        } else {
          writer.writeAscii(`0 0 ${formatReal(w)} ${formatReal(h)} re f\n`);
        }
        break;
      }

      case "Underline":
      case "StrikeOut":
      case "Squiggly": {
        const strokeCol = color || [0.9, 0.1, 0.1];
        writer.writeAscii(colorCommand(strokeCol, true));
        writer.writeAscii(`${formatReal(Math.max(1, bw))} w\n`);
        const yFrac = subtype === "StrikeOut" ? 0.5 : 0.12;
        if (quadUser.holdsList() && quadUser.length >= 8) {
          for (let i = 0; i + 7 < quadUser.length; i += 8) {
            let qx0 = Infinity, qy0 = Infinity, qx1 = -Infinity, qy1 = -Infinity;
            for (let k = 0; k < 8; k += 2) {
              const px = quadUser.lookup(i + k).numberValue() - ux0;
              const py = quadUser.lookup(i + k + 1).numberValue() - uy0;
              if (px < qx0) qx0 = px;
              if (py < qy0) qy0 = py;
              if (px > qx1) qx1 = px;
              if (py > qy1) qy1 = py;
            }
            const ly = qy0 + (qy1 - qy0) * yFrac;
            if (subtype === "Squiggly") {
              writer.writeAscii(`${formatReal(qx0)} ${formatReal(ly)} m `);
              let stepX = qx0;
              let up = true;
              while (stepX < qx1) {
                stepX = Math.min(qx1, stepX + 3);
                writer.writeAscii(`${formatReal(stepX)} ${formatReal(ly + (up ? 1.5 : -1.5))} l `);
                up = !up;
              }
              writer.writeAscii("S\n");
            } else {
              writer.writeAscii(`${formatReal(qx0)} ${formatReal(ly)} m ${formatReal(qx1)} ${formatReal(ly)} l S\n`);
            }
          }
        } else {
          const ly = h * yFrac;
          writer.writeAscii(`0 ${formatReal(ly)} m ${formatReal(w)} ${formatReal(ly)} l S\n`);
        }
        break;
      }

      case "Line": {
        const strokeCol = color || [0, 0, 0];
        writer.writeAscii(colorCommand(strokeCol, true));
        writer.writeAscii(`${formatReal(Math.max(1, bw))} w\n`);
        const lArr = this._ref.lookup("L");
        if (lArr.holdsList() && lArr.length >= 4) {
          const lx0 = lArr.lookup(0).numberValue() - ux0;
          const ly0 = lArr.lookup(1).numberValue() - uy0;
          const lx1 = lArr.lookup(2).numberValue() - ux0;
          const ly1 = lArr.lookup(3).numberValue() - uy0;
          writer.writeAscii(`${formatReal(lx0)} ${formatReal(ly0)} m ${formatReal(lx1)} ${formatReal(ly1)} l S\n`);
        } else {
          writer.writeAscii(`0 0 m ${formatReal(w)} ${formatReal(h)} l S\n`);
        }
        break;
      }

      case "Ink": {
        const strokeCol = color || [0, 0, 0.8];
        writer.writeAscii(colorCommand(strokeCol, true));
        writer.writeAscii(`${formatReal(Math.max(1, bw))} w 1 J 1 j\n`);
        const inkList = this._ref.lookup("InkList");
        if (inkList.holdsList()) {
          for (let s = 0; s < inkList.length; s++) {
            const stroke = inkList.lookup(s);
            if (!stroke.holdsList() || stroke.length < 2) continue;
            for (let k = 0; k + 1 < stroke.length; k += 2) {
              const px = stroke.lookup(k).numberValue() - ux0;
              const py = stroke.lookup(k + 1).numberValue() - uy0;
              writer.writeAscii(`${formatReal(px)} ${formatReal(py)} ${k === 0 ? "m" : "l"}\n`);
            }
            writer.writeAscii("S\n");
          }
        }
        break;
      }

      default: {
        // Generic box / FreeText / Widget appearance
        if (interior && interior.length > 0) {
          writer.writeAscii(colorCommand(interior, false));
          writer.writeAscii(`0 0 ${formatReal(w)} ${formatReal(h)} re f\n`);
        }
        if (color && color.length > 0 && bw > 0) {
          writer.writeAscii(colorCommand(color, true));
          const half = bw * 0.5;
          writer.writeAscii(`${formatReal(bw)} w ${formatReal(half)} ${formatReal(half)} ${formatReal(Math.max(0, w - bw))} ${formatReal(Math.max(0, h - bw))} re S\n`);
        }
        break;
      }
    }

    writer.writeAscii("Q\n");

    const formDict = this.doc.newDictionary({
      Type: this.doc.newName("XObject"),
      Subtype: this.doc.newName("Form"),
      BBox: this.doc.newArray([0, 0, w, h]),
      Resources: resources,
    });
    const apStreamRef = this.doc.addStream(writer.asUint8Array(), formDict);
    let apDict = this._ref.lookup("AP");
    if (!apDict.holdsDictionary()) {
      apDict = this.doc.newDictionary();
      this._ref.assign("AP", apDict);
    }
    apDict.assign("N", apStreamRef);
    return this;
  }

  /**
   * Apply redaction for this annotation and remove it from its page.
   * @param {{ cover?: boolean, boxColor?: number[] | null, images?: "erasePixels"|"drop"|"keep", paths?: "keep"|"covered"|"touching", glyphs?: "erase"|"keep" }} [options={}]
   */
  applyRedaction(options = {}) {
    const regions = redactionRegions(this._ref);
    const mergedOpts = { ...options };
    if (mergedOpts.boxColor === undefined || mergedOpts.boxColor === null) {
      const ic = this.getInteriorColor();
      if (ic && ic.length > 0) mergedOpts.boxColor = ic;
    }
    if (regions.length > 0) {
      redactPage(this.page, regions, mergedOpts);
    }
    this.page.deleteAnnotation(this);
  }

  commitRedaction(options = {}) {
    return this.applyRedaction(options);
  }
}

/**
 * Interactive AcroForm widget annotation supporting hierarchical `/Parent` field inheritance.
 */
export class FormField extends PageAnnotation {
  /** @returns {number} */
  getFieldFlags() {
    const ff = this._ref.inherited("Ff");
    return ff.holdsInteger() ? ff.numberValue() : 0;
  }

  /**
   * Return normalized semantic field type.
   * @returns {"text" | "combobox" | "listbox" | "signature" | "button" | "radiobutton" | "checkbox" | "unknown"}
   */
  getFieldType() {
    const ft = this._ref.inherited("FT").nameValue();
    const ff = this.getFieldFlags();
    if (ft === "Tx") return "text";
    if (ft === "Sig") return "signature";
    if (ft === "Ch") {
      return (ff & (1 << 17)) !== 0 ? "combobox" : "listbox";
    }
    if (ft === "Btn") {
      if ((ff & (1 << 16)) !== 0) return "button";
      if ((ff & (1 << 15)) !== 0) return "radiobutton";
      return "checkbox";
    }
    return "unknown";
  }

  /**
   * Construct fully-qualified dot-separated field name (`a.b.c`) along `/Parent` hierarchy.
   * @returns {string}
   */
  getFieldName() {
    const parts = [];
    const seen = new Set();
    let cur = this._ref.dereference();
    while (cur.holdsDictionary() && !seen.has(cur)) {
      seen.add(cur);
      const t = cur.lookup("T");
      if (!t.isAbsent()) {
        const s = t.stringValue();
        if (s.length > 0) parts.push(s);
      }
      const parent = cur.lookup("Parent");
      if (!parent.holdsDictionary()) break;
      cur = parent.dereference();
    }
    parts.reverse();
    return parts.join(".");
  }

  /** @returns {string} */
  getName() {
    return this.getFieldName();
  }

  /** @returns {string} */
  getLabel() {
    return this._ref.inherited("TU").stringValue();
  }

  /** @returns {string | string[]} */
  getValue() {
    const v = this._ref.inherited("V");
    if (v.isAbsent()) return "";
    if (v.holdsList()) {
      const items = [];
      for (let i = 0; i < v.length; i++) items.push(v.lookup(i).stringValue());
      return items;
    }
    return v.stringValue();
  }

  /** @returns {boolean} */
  isReadOnly() {
    return (this.getFieldFlags() & 1) !== 0;
  }

  /** @returns {boolean} */
  isRequired() {
    return (this.getFieldFlags() & 2) !== 0;
  }

  /** @returns {boolean} */
  isMultiline() {
    return (this.getFieldFlags() & (1 << 12)) !== 0;
  }

  /** @returns {boolean} */
  isPassword() {
    return (this.getFieldFlags() & (1 << 13)) !== 0;
  }

  /** @returns {boolean} */
  isNoToggleToOff() {
    return (this.getFieldFlags() & (1 << 14)) !== 0;
  }

  /** @returns {boolean} */
  isRadio() {
    return (this.getFieldFlags() & (1 << 15)) !== 0;
  }

  /** @returns {number | null} */
  getMaxLen() {
    const ml = this._ref.inherited("MaxLen");
    return ml.holdsInteger() ? ml.numberValue() : null;
  }

  /** @returns {string[]} */
  getOptions(exportValues = false) {
    const opt = this._ref.inherited("Opt");
    if (!opt.holdsList()) return [];
    const out = [];
    for (let i = 0; i < opt.length; i++) {
      const entry = opt.lookup(i);
      if (entry.holdsList() && entry.length >= 2) {
        out.push(entry.lookup(exportValues ? 0 : 1).stringValue());
      } else {
        out.push(entry.stringValue());
      }
    }
    return out;
  }

  /** @returns {string[]} */
  getOnStates() {
    const states = [];
    const normal = this._ref.lookup("AP").lookup("N");
    if (normal.holdsDictionary() && !normal.hasStream()) {
      normal.eachEntry((_val, key) => {
        if (key !== "Off") states.push(key);
      });
    }
    return states;
  }

  /** @returns {boolean} */
  isChecked() {
    const asVal = this._ref.lookup("AS");
    if (asVal.holdsName()) {
      return asVal.nameValue() !== "Off";
    }
    const v = this._ref.inherited("V");
    if (v.holdsName()) {
      return v.nameValue() !== "Off";
    }
    return false;
  }
}

// ---- Mount annotation & widget methods onto PageView.prototype ----

/**
 * Return non-Widget, non-Popup, non-Link annotations on this page.
 * @returns {PageAnnotation[]}
 */
PageView.prototype.getAnnotations = function getAnnotations() {
  const annots = this.getObject().lookup("Annots");
  if (!annots.holdsList()) return [];
  const out = [];
  for (let i = 0; i < annots.length; i++) {
    const item = annots.lookup(i);
    if (!item.holdsDictionary()) continue;
    const subtype = item.lookup("Subtype").nameValue();
    if (subtype === "Widget" || subtype === "Popup" || subtype === "Link") continue;
    out.push(new PageAnnotation(this, item));
  }
  return out;
};

/**
 * Return `/Subtype /Widget` form fields on this page.
 * @returns {FormField[]}
 */
PageView.prototype.getWidgets = function getWidgets() {
  const annots = this.getObject().lookup("Annots");
  if (!annots.holdsList()) return [];
  const out = [];
  for (let i = 0; i < annots.length; i++) {
    const item = annots.lookup(i);
    if (!item.holdsDictionary()) continue;
    if (item.lookup("Subtype").nameValue() === "Widget") {
      out.push(new FormField(this, item));
    }
  }
  return out;
};

/**
 * Create a new annotation of `/Subtype /<type>` and append it to the page's `/Annots` array.
 * @param {string} type
 * @returns {PageAnnotation | FormField}
 */
PageView.prototype.createAnnotation = function createAnnotation(type) {
  const subtype = String(type || "Text");
  const dict = this.doc.newDictionary({
    Type: this.doc.newName("Annot"),
    Subtype: this.doc.newName(subtype),
    F: this.doc.newInteger(4), // Print flag
    Rect: this.doc.newArray([0, 0, 0, 0]),
    P: this.getObject(),
  });
  const annotRef = this.doc.addObject(dict);

  let annots = this.getObject().lookup("Annots");
  if (!annots.holdsList()) {
    annots = this.doc.newArray([]);
    this.getObject().assign("Annots", annots);
  }
  annots.appendItem(annotRef);

  return subtype === "Widget" ? new FormField(this, annotRef) : new PageAnnotation(this, annotRef);
};

/**
 * Remove `annot` (and its `/Popup` if present) from `/Annots` and delete its indirect object.
 * @param {PageAnnotation | PdfValue} annot
 */
PageView.prototype.deleteAnnotation = function deleteAnnotation(annot) {
  const ref = annot instanceof PageAnnotation ? annot.getObject() : annot;
  if (!ref) return;
  const targetDict = ref.dereference();
  const targetNum = ref.objectNumber();

  const popup = targetDict.holdsDictionary() ? targetDict.lookup("Popup") : PdfValue.Null;
  const popupDict = popup.holdsDictionary() ? popup.dereference() : null;
  const popupNum = popup.objectNumber();

  const annots = this.getObject().lookup("Annots");
  if (annots.holdsList()) {
    for (let i = annots.length - 1; i >= 0; i--) {
      const entry = annots.lookup(i);
      const entryNum = entry.objectNumber();
      const entryDict = entry.dereference();
      if (
        (targetNum > 0 && entryNum === targetNum) ||
        entryDict === targetDict ||
        (popupNum > 0 && entryNum === popupNum) ||
        (popupDict && entryDict === popupDict)
      ) {
        annots.removeEntry(i);
      }
    }
  }

  if (popupNum > 0) this.doc.deleteObject(popupNum);
  if (targetNum > 0) this.doc.deleteObject(targetNum);
};

/**
 * Apply all `/Subtype /Redact` annotations on this page and remove them afterward.
 * @param {{ cover?: boolean, boxColor?: number[] | null, images?: "erasePixels"|"drop"|"keep", paths?: "keep"|"covered"|"touching", glyphs?: "erase"|"keep" }} [options={}]
 */
PageView.prototype.applyRedactions = function applyRedactions(options = {}) {
  const annots = this.getAnnotations().filter((a) => a.getType() === "Redact");
  if (annots.length === 0) return;

  for (const redactAnnot of annots) {
    redactAnnot.applyRedaction(options);
  }
};

PageView.prototype.commitRedactions = function commitRedactions(options = {}) {
  return this.applyRedactions(options);
};
