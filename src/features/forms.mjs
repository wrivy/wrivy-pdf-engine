// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// AcroForm field model and value setter. Appearances are redrawn with the
// kernel's own form appearance code (embedded Unicode font subset), so filled
// values display in every viewer. No form JavaScript is ever run.
import { PdfEngineError, invalid } from "../errors.mjs";

const TYPE = {
  text: "text",
  checkbox: "checkbox",
  radiobutton: "radio",
  combobox: "choice",
  listbox: "choice",
  signature: "signature",
  button: "button",
};

function sameRef(a, b) {
  if (a.isReference() && b.isReference()) return a.objectNumber() === b.objectNumber();
  return a.dereference() === b.dereference();
}

/** Every widget of the document with its page, grouped by field name. */
function collect(d) {
  const fields = new Map();
  const n = d.pageCount();
  for (let i = 0; i < n; i++) {
    const page = d.page(i);
    for (const w of page.getWidgets()) {
      const name = w.getName();
      if (!name) continue;
      if (!fields.has(name)) fields.set(name, []);
      fields.get(name).push({ widget: w, page: i });
    }
  }
  return fields;
}

/** The field dictionary that holds /V for a widget (the widget itself when it has /T). */
function fieldDict(widget) {
  const obj = widget.getObject();
  if (!obj.lookup("T").isAbsent()) return obj;
  const parent = obj.lookup("Parent");
  return parent.holdsDictionary() ? parent : obj;
}

function valueOf(type, first, all) {
  const fd = fieldDict(first);
  const v = inheritedValue(fd);
  switch (type) {
    case "checkbox": {
      if (all.length > 1 || first.getOnStates().length) {
        const name = v.holdsName() ? v.nameValue() : v.holdsString() ? v.stringValue() : "";
        return !!name && name !== "Off";
      }
      return first.isChecked();
    }
    case "radio": {
      const name = v.holdsName() ? v.nameValue() : v.holdsString() ? v.stringValue() : "";
      return name && name !== "Off" ? name : null;
    }
    case "choice": {
      if (v.holdsList()) {
        const out = [];
        for (let i = 0; i < v.length; i++) {
          const x = v.lookup(i);
          out.push(x.holdsString() ? x.stringValue() : x.holdsName() ? x.nameValue() : "");
        }
        return out;
      }
      return v.holdsString() ? v.stringValue() : v.holdsName() ? v.nameValue() : null;
    }
    case "signature":
      return v.holdsDictionary() ? "signed" : null;
    case "button":
      return null;
    default:
      return v.holdsString() ? v.stringValue() : v.isAbsent() ? "" : first.getValue();
  }
}
function inheritedValue(fd) {
  let o = fd;
  for (let depth = 0; depth < 32 && o.holdsDictionary(); depth++) {
    const v = o.lookup("V");
    if (!v.isAbsent()) return v;
    o = o.lookup("Parent");
  }
  return fd.lookup("V");
}

export function listFormFields(d) {
  const out = [];
  for (const [name, widgets] of collect(d)) {
    const first = widgets[0].widget;
    const kind = first.getFieldType();
    const type = TYPE[kind] ?? "text";
    const field = {
      name,
      type,
      value: valueOf(type, first, widgets.map((w) => w.widget)),
      page: widgets[0].page,
      rect: first.getRect(),
      readOnly: first.isReadOnly(),
      required: first.isRequired(),
      widgets: widgets.map((w) => ({ page: w.page, rect: w.widget.getRect() })),
    };
    const label = first.getLabel();
    if (label && label !== name) field.label = label;
    if (type === "choice") {
      field.options = first.getOptions(false);
      field.multiSelect = !!(first.getFieldFlags() & (1 << 21));
      field.editable = kind === "combobox" && !!(first.getFieldFlags() & (1 << 18));
    }
    if (type === "radio" || type === "checkbox") {
      const states = new Set();
      for (const w of widgets) for (const s of w.widget.getOnStates()) states.add(s);
      field.options = [...states];
    }
    if (type === "text") {
      field.multiline = first.isMultiline();
      const max = first.getMaxLen();
      if (max) field.maxLength = max;
    }
    out.push(field);
  }
  return out;
}

/**
 * Sets field values on the opened document `d` and redraws the appearances
 * of the changed text and choice fields. Returns the names that changed.
 */
export function setFormFieldValues(K, d, values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw invalid("values must be an object of field name → value.");
  const fields = collect(d);
  const changed = [];
  for (const [name, value] of Object.entries(values)) {
    const widgets = fields.get(name);
    if (!widgets) throw new PdfEngineError("NOT_FOUND", `Form field "${name}" was not found.`);
    const first = widgets[0].widget;
    const type = TYPE[first.getFieldType()] ?? "text";
    const fd = fieldDict(first);
    if (type === "text") {
      if (typeof value !== "string") throw invalid(`Field "${name}" is a text field; its value must be a string.`);
      fd.assign("V", d.newString(value));
      for (const { widget } of widgets) widget.getObject().removeEntry("AP");
    } else if (type === "choice") {
      const list = Array.isArray(value) ? value : [value];
      if (!list.every((v) => typeof v === "string")) throw invalid(`Field "${name}" is a choice field; its value must be a string or an array of strings.`);
      const display = first.getOptions(false),
        exported = first.getOptions(true);
      const editable = first.getFieldType() === "combobox" && !!(first.getFieldFlags() & (1 << 18));
      const mapped = list.map((v) => {
        const i = exported.indexOf(v) >= 0 ? exported.indexOf(v) : display.indexOf(v);
        if (i < 0 && !editable) throw invalid(`"${v}" is not an option of field "${name}".`);
        return i < 0 ? v : exported[i];
      });
      fd.assign("V", mapped.length === 1 ? d.newString(mapped[0]) : mapped.map((v) => d.newString(v)));
      const indexes = mapped.map((v) => exported.indexOf(v)).filter((i) => i >= 0);
      if (indexes.length) fd.assign("I", indexes.sort((a, b) => a - b));
      else fd.removeEntry("I");
      for (const { widget } of widgets) widget.getObject().removeEntry("AP");
    } else if (type === "checkbox") {
      if (typeof value !== "boolean" && typeof value !== "string")
        throw invalid(`Field "${name}" is a check box; its value must be a boolean (or an on-state name).`);
      const states = widgets.flatMap((w) => w.widget.getOnStates());
      const on = typeof value === "string" ? value : value ? (states[0] ?? "Yes") : "Off";
      if (on !== "Off" && states.length && !states.includes(on)) throw invalid(`"${on}" is not a state of check box "${name}".`);
      fd.assign("V", d.newName(on));
      for (const { widget } of widgets) {
        const s = widget.getOnStates();
        widget.getObject().assign("AS", d.newName(on !== "Off" && s.includes(on) ? on : "Off"));
      }
    } else if (type === "radio") {
      if (value !== null && typeof value !== "string") throw invalid(`Field "${name}" is a radio group; its value must be an option name or null.`);
      const on = value ?? "Off";
      const states = widgets.flatMap((w) => w.widget.getOnStates());
      if (on !== "Off" && !states.includes(on)) throw invalid(`"${on}" is not an option of radio group "${name}".`);
      fd.assign("V", d.newName(on));
      for (const { widget } of widgets) {
        const s = widget.getOnStates();
        widget.getObject().assign("AS", d.newName(s.includes(on) ? on : "Off"));
      }
    } else throw invalid(`Field "${name}" is a ${type} field and has no settable value.`);
    changed.push(name);
  }
  if (changed.length) {
    K.E.formAppearances(d, { mode: "missing" });
    d._version = (d._version || 0) + 1;
  }
  void sameRef;
  return changed;
}
