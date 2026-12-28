// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Translation of kernel error messages into stable error codes and public
// messages. The kernel (runtime/engine) is shared with the Wrivy editor and
// reports errors as plain Errors with short English messages that are not part
// of the public API; this table gives each one a stable code and the public
// wording. tests/sdk/errors.test.mjs checks that every entry still matches a
// message the kernel throws.

/** [pattern, code, English message (string or function of the match)] */
const TABLE = [
  // ---- passwords, files, encryption
  [/^The correct document password is required$/, "WRONG_PASSWORD", "The password is not correct for this document."],
  [/^The password must be 1 to 127 UTF-8 bytes$/, "INVALID_ARGUMENT", "The password must be 1 to 127 bytes long in UTF-8."],
  [/^An incremental save needs the original file bytes$/, "UNSUPPORTED", "An incremental save needs the original file bytes."],
  [/^NO_PAGES/, "NO_PAGES", "No page of the document could be loaded."],
  // ---- signatures
  [/^SIGNED: the document is digitally signed; optimizing rewrites the whole file/, "SIGNED_DOCUMENT", "The document is digitally signed; optimizing rewrites the whole file and would invalidate the signatures. Pass allowBreakSignatures: true to proceed."],
  [/^SIGNED: this PDF is digitally signed/, "SIGNED_DOCUMENT", "The document is digitally signed; an incremental save would keep the original content. Redact an unsigned copy instead."],
  [/^SIGNED:/, "SIGNED_DOCUMENT", "The operation would invalidate the document's digital signatures."],
  // ---- pages
  [/^The page does not exist$/, "PAGE_OUT_OF_RANGE", "The page does not exist."],
  [/^ENGINE_RANGE: page index out of range$/, "PAGE_OUT_OF_RANGE", "The page index is out of range."],
  [/^page (\d+) does not exist$/, "PAGE_OUT_OF_RANGE", (m) => `Page index ${Number(m[1]) - 1} does not exist.`],
  [/^A PDF must keep at least one page$/, "INVALID_ARGUMENT", "A PDF must keep at least one page."],
  [/^Unknown page operation$/, "INVALID_ARGUMENT", "Unknown page operation."],
  [/^The selected pages have no removable watermark or header\/footer$/, "NOT_FOUND", "The selected pages have no watermark or header/footer added by this engine."],
  // ---- text editing
  [/^ENGINE_STALE: the paragraph changed before the write; nothing was written$/, "STALE_CONTENT", "The paragraph changed before the write; nothing was written."],
  [/^ENGINE_STALE: the text lines of this cell were not found$/, "STALE_CONTENT", "The text lines of this table cell were not found; nothing was written."],
  [/^ENGINE_RANGE: the position is outside the paragraph$/, "INVALID_ARGUMENT", "The span lies outside the paragraph."],
  [/^ENGINE_EMPTY: the edit would leave the paragraph empty$/, "INVALID_ARGUMENT", "The edit would leave the paragraph empty."],
  [/^ENGINE_LAYOUT: the paragraph layout cannot be rewritten cell by cell$/, "UNSUPPORTED", "The paragraph's layout cannot be rewritten cell by cell."],
  [/^ENGINE_RANGE: no cells to change$/, "INVALID_ARGUMENT", "No table cells were given."],
  [/^ENGINE_LAYOUT: the layout data is out of sync with the text$/, "STALE_CONTENT", "The layout data no longer matches the text; analyze the page again."],
  [/^The edit layout data is out of sync with the text; save again$/, "STALE_CONTENT", "The layout data no longer matches the text; analyze the page again."],
  [/^The search text is empty$/, "INVALID_ARGUMENT", "The search text must not be empty."],
  [/^insertTextBlock only writes new paragraphs$/, "INVALID_ARGUMENT", "A new text box must not name existing paragraph ids."],
  [/^Invalid glyph positions$/, "INVALID_ARGUMENT", "Invalid glyph positions."],
  [/^Invalid text box size$/, "INVALID_ARGUMENT", "The text box size is invalid (width and height must be at least 1 pt)."],
  [/^Editing clipped text that needs complex shaping is not supported yet$/, "UNSUPPORTED", "Clipped text that needs complex shaping cannot be edited yet."],
  [/^Edit clipped text and unclipped text separately$/, "UNSUPPORTED", "Edit clipped text and unclipped text separately."],
  [/^Edit each clipped paragraph separately$/, "UNSUPPORTED", "Edit each clipped paragraph separately."],
  [/^Edit text in different clipping regions separately$/, "UNSUPPORTED", "Edit text in different clipping regions separately."],
  [/^The clipped text could not be written back unchanged$/, "UNSUPPORTED", "The clipped text could not be written back faithfully."],
  [/^Invalid cover area$/, "INVALID_ARGUMENT", "Invalid cover rectangle."],
  [/^Invalid text style parameters$/, "INVALID_ARGUMENT", "Invalid text style parameters."],
  [/^The layout area must have a positive width and height$/, "INVALID_ARGUMENT", "The layout area must have a positive width and height."],
  [/^Too many glyphs for one font \(PDF CMap limit\)/, "LIMIT_EXCEEDED", "Too many distinct glyphs for one font; split the text into several flows."],
  // ---- fonts
  [/^Cannot load the shaping font (.+)$/, "FONTS_NOT_READY", (m) => `The shaping font ${m[1]} could not be loaded.`],
  [/^No loaded font covers "(.+)"\. Import /s, "FONTS_NOT_READY", (m) => `No loaded font covers "${m[1]}". Call engine.prepareText() first, or import a font that has these characters.`],
  [/^Font (.+) cannot shape "(.+)"$/s, "FONTS_NOT_READY", (m) => `The font ${m[1]} cannot shape "${m[2]}".`],
  [/^No available glyph for "(.+)" \(U\+([0-9A-F]+)\)/s, "FONTS_NOT_READY", (m) => `No available font has a glyph for "${m[1]}" (U+${m[2]}). Call engine.prepareText() (it can download a font when online) or import a font that covers it.`],
  [/^The Unicode fallback font is not loaded$/, "FONTS_NOT_READY", "The Unicode fallback font is not loaded."],
  [/^Cannot load the bundled Unicode font$/, "FONTS_NOT_READY", "The bundled Unicode font could not be loaded."],
  [/^Download timed out$/, "FONTS_NOT_READY", "The font download timed out."],
  [/^Checksum mismatch$/, "FONTS_NOT_READY", "The downloaded font failed its integrity check."],
  [/^No mirror is reachable$/, "FONTS_NOT_READY", "No font mirror is reachable."],
  [/^(.+): invalid font data$/, "INVALID_ARGUMENT", (m) => `${m[1]}: the font data is not usable.`],
  // ---- images
  [/^Cannot read this image$/, "INVALID_ARGUMENT", "The image data cannot be read (PNG or JPEG expected)."],
  [/^The image must be a valid PNG or JPEG file$/, "INVALID_ARGUMENT", "The image must be a valid PNG or JPEG file."],
  [/^unrecognized image format$/, "INVALID_ARGUMENT", "The image must be a valid PNG or JPEG file."],
  [/^The image object does not exist; reload the page$/, "NOT_FOUND", "The image does not exist on this page (it may have changed)."],
  [/^The image object does not exist$/, "NOT_FOUND", "The image does not exist on this page."],
  [/^Cannot locate the content stream occurrence of the selected image/, "UNSUPPORTED", "The image's content stream occurrence cannot be located; edit its container object instead."],
  [/^The image transform is not invertible$/, "INVALID_ARGUMENT", "The image transform is not invertible."],
  [/^Unknown image operation$/, "INVALID_ARGUMENT", "Unknown image operation."],
  [/^Invalid rotation angle$/, "INVALID_ARGUMENT", "Invalid rotation angle."],
  [/^The image must be at least 1 pt wide and high$/, "INVALID_ARGUMENT", "The image must be at least 1 pt wide and high."],
  [/^encodeJPEG: only 1 or 3 components are supported$/, "UNSUPPORTED", "JPEG encoding supports 1 or 3 colour components only."],
  [/^encodeJPEG: wrong dimensions$/, "INVALID_ARGUMENT", "JPEG encoding received samples of the wrong size."],
  // ---- links
  [/^The link address must not be empty or contain whitespace or control characters$/, "INVALID_ARGUMENT", "The link address must not be empty or contain whitespace or control characters."],
  [/^Enter a complete link/, "INVALID_ARGUMENT", "The link address must be a complete URL, for example https://example.com."],
  [/^Only http, https, mailto and tel links are allowed$/, "INVALID_ARGUMENT", "Only http, https, mailto and tel links are allowed."],
  [/^The e-mail address or phone number must not be empty$/, "INVALID_ARGUMENT", "The e-mail address or phone number must not be empty."],
  [/^Unknown link operation$/, "INVALID_ARGUMENT", "Unknown link operation."],
  [/^The link changed; select it again$/, "NOT_FOUND", "The link no longer exists (the page changed)."],
  [/^A link area must be at least 1 pt wide and high$/, "INVALID_ARGUMENT", "A link rectangle must be at least 1 pt wide and high."],
  [/^Choose a valid page number or link address$/, "INVALID_ARGUMENT", "The link target must be a valid page or URL."],
  // ---- objects and ordering
  [/^The page has more than 100000 drawing objects/, "LIMIT_EXCEEDED", "The page has more than 100,000 drawing objects; stopped to avoid running out of memory."],
  [/^A PDF text object has no ET operator$/, "INVALID_PDF", "A text object in the page content has no ET operator."],
  [/^PDF Form XObjects form a cycle or nest deeper than 64 levels$/, "INVALID_PDF", "Form XObjects reference each other in a cycle or nest deeper than 64 levels."],
  [/^Cyclic Form reference$/, "INVALID_PDF", "Form XObjects reference each other in a cycle."],
  [/^Unknown ordering operation$/, "INVALID_ARGUMENT", "Unknown ordering operation."],
  [/^The glyph check after splitting objects failed/, "UNSUPPORTED", "Splitting the page into objects failed its glyph check; nothing was changed."],
  [/^The selected text object changed; select it again$/, "NOT_FOUND", "The selected text object changed; list the objects again."],
  [/^Glyph indexes inside the group are inconsistent/, "UNSUPPORTED", "The group's glyph indexes are inconsistent; select one of its child objects."],
  [/^The page transform of the selected group was not found/, "NOT_FOUND", "The page transform of the selected group was not found; nothing was changed."],
  [/^Invalid object operation batch$/, "INVALID_ARGUMENT", "Invalid object operation batch (at most 50 operations)."],
  [/^(.+) must be a finite number$/, "INVALID_ARGUMENT", (m) => `${OBJECT_LABELS[m[1]] ?? "The value"} must be a finite number.`],
  [/^Color must be #RRGGBB$/, "INVALID_ARGUMENT", "Colours must be given as #RRGGBB."],
  [/^Invalid object group path$/, "NOT_FOUND", "Invalid object group path."],
  [/^This object is not a group that can be entered$/, "INVALID_ARGUMENT", "This object is not a group that can be entered."],
  [/^A path must start with m or re$/, "INVALID_ARGUMENT", "A path must start with an m or re operator."],
  [/^A path may only contain m\/l\/c\/v\/y\/h\/re operators/, "INVALID_ARGUMENT", "A path may only contain m, l, c, v, y, h and re operators with finite coordinates."],
  [/^The stroke width must not be negative$/, "INVALID_ARGUMENT", "The stroke width must not be negative."],
  [/^Invalid stroke width$/, "INVALID_ARGUMENT", "Invalid stroke width."],
  [/^The selected object has no editable path$/, "UNSUPPORTED", "The selected object has no editable path."],
  [/^The object order changed/, "STALE_CONTENT", "The object order changed; list the objects again."],
  [/^The selected object changed$/, "NOT_FOUND", "The selected object changed; list the objects again."],
  [/^This object is already tagged/, "INVALID_ARGUMENT", "This object is already tagged; change its role or alternate text in the structure tree."],
  [/^The object transform must be finite and invertible$/, "INVALID_ARGUMENT", "The object transform must be finite and invertible."],
  [/^Opacity must be between 0 and 1$/, "INVALID_ARGUMENT", "Opacity must be between 0 and 1."],
  [/^Unknown blend mode$/, "INVALID_ARGUMENT", "Unknown blend mode."],
  [/^Unknown object operation$/, "INVALID_ARGUMENT", "Unknown object operation."],
  // ---- layers
  [/^Invalid layer folder path$/, "NOT_FOUND", "Invalid layer folder path."],
  [/^The layer folder changed$/, "NOT_FOUND", "The layer folder changed; read the layers again."],
  [/^Layer and configuration names must not be empty$/, "INVALID_ARGUMENT", "Layer and configuration names must not be empty."],
  [/^The configuration does not exist$/, "NOT_FOUND", "The layer configuration does not exist."],
  [/^The layer does not exist$/, "NOT_FOUND", "The layer does not exist."],
  [/^The target layer does not exist$/, "NOT_FOUND", "The target layer does not exist."],
  [/^The parent layer does not exist$/, "NOT_FOUND", "The parent layer does not exist."],
  [/^Unlock the layer visibility first$/, "INVALID_ARGUMENT", "Unlock the layer before changing its visibility."],
  [/^The layer is not in the current configuration order$/, "NOT_FOUND", "The layer is not in the current configuration's order."],
  [/^A layer cannot be moved into its own children$/, "INVALID_ARGUMENT", "A layer cannot be moved into one of its own children."],
  [/^Unknown layer operation$/, "INVALID_ARGUMENT", "Unknown layer operation."],
  // ---- outline
  [/^Outline target page (\d+) does not exist$/, "PAGE_OUT_OF_RANGE", (m) => `The outline target page index ${Number(m[1]) - 1} does not exist.`],
  [/^The outline must be an array$/, "INVALID_ARGUMENT", "The outline must be an array of items."],
  [/^The outline is nested too deeply$/, "LIMIT_EXCEEDED", "The outline is nested too deeply."],
  [/^The outline has too many items$/, "LIMIT_EXCEEDED", "The outline has too many items."],
  // ---- structure tree
  [/^The document has no structure tree yet/, "UNSUPPORTED", "The document has no structure tree yet; tag an object first."],
  [/^The structure element does not exist$/, "NOT_FOUND", "The structure element does not exist."],
  [/^Invalid structure role$/, "INVALID_ARGUMENT", "Invalid structure role."],
  // ---- text flows
  [/^Line height and baseline must be positive$/, "INVALID_ARGUMENT", "Line height and baseline must be positive."],
  [/^Invalid text direction$/, "INVALID_ARGUMENT", "Invalid text direction."],
  [/^At least one text frame is required$/, "INVALID_ARGUMENT", "A text flow needs at least one frame."],
  [/^A text frame page does not exist$/, "PAGE_OUT_OF_RANGE", "A text flow frame refers to a page that does not exist."],
  [/^Text frames must have a positive width and height$/, "INVALID_ARGUMENT", "Text flow frames must have a positive width and height."],
  [/^This text flow needs more than 1000 frames/, "LIMIT_EXCEEDED", "The text flow would need more than 1,000 frames; split it into several flows."],
  [/^Text frame (\d+) cannot hold a single line/, "LAYOUT_OVERFLOW", (m) => `Frame ${Number(m[1]) - 1} cannot hold a single line; enlarge it or reduce the font size or line height.`],
  [/^The text flow made no progress/, "LAYOUT_OVERFLOW", "The text flow made no progress; check the fonts and frame sizes."],
  [/^The text flow does not exist$/, "NOT_FOUND", "The text flow does not exist."],
  [/^The source paragraphs changed/, "STALE_CONTENT", "The source paragraphs changed; nothing else was removed."],
  [/^(\d+) characters do not fit into the text frames/, "LAYOUT_OVERFLOW", (m) => `${m[1]} characters do not fit into the frames; add frames or enable automatic continuation.`],
  // ---- rendering
  [/^Invalid render region$/, "INVALID_ARGUMENT", "Invalid render region."],
  [/^renderer out of memory/, "OUT_OF_MEMORY", "The renderer ran out of memory."],
  // ---- signatures (parsing)
  [/^ASN\.1 /, "INVALID_PDF", "The signature data is not valid ASN.1."],
  // ---- drafts (kernel worker messages, kept for completeness)
  [/^Too many (body text )?drafts are open/, "LIMIT_EXCEEDED", "Too many drafts are open (at most 16)."],
  [/^The (in-place edit|edit preview|object preview|text flow preview) session is closed/, "DRAFT_CLOSED", "The draft was closed."],
  [/^The preview page does not match$/, "INVALID_ARGUMENT", "The payload's page does not match the draft's page."],
  [/^Unknown edit request$/, "INVALID_ARGUMENT", "Unknown request."],
];

const OBJECT_LABELS = { "Stroke width": "The stroke width", Opacity: "The opacity" };

/**
 * @param {string} message kernel message
 * @returns {{ code: string, message: string } | null}
 */
export function translate(message) {
  const text = String(message ?? "");
  for (const [re, code, english] of TABLE) {
    const m = re.exec(text);
    if (m) return { code, message: typeof english === "function" ? english(m) : english };
  }
  return null;
}

export const KERNEL_MESSAGE_PATTERNS = TABLE.map(([re]) => re);
