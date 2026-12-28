# Errors

Every error the SDK throws (or a worker call rejects with) is a `PdfEngineError` or one of its subclasses. Messages are in English. Code against `error.code`, which is stable; messages may be reworded.

```js
import { PdfEngineError, PasswordError, FontsNotReadyError } from "wrivy-pdf-engine";

try {
  doc = engine.open(bytes);
} catch (e) {
  if (e instanceof PasswordError && e.code === "PASSWORD_REQUIRED") askForPassword();
  else if (e instanceof PdfEngineError) console.error(e.code, e.message, e.detail);
  else throw e;
}
```

| Property | Meaning |
|---|---|
| `code` | One of the codes below. |
| `message` | English, human-readable. |
| `detail` | Optional extra detail in English. |
| `page` | The 0-based page the error concerns, when it concerns one. |
| `needs` | `FontsNotReadyError` only: the text to pass to `engine.prepareText()` before retrying. |
| `toJSON()` | `{ name, code, message, detail?, page?, needs? }`, for logs and transport. |

## Classes

| Class | Codes |
|---|---|
| `PdfEngineError` | every code |
| `PasswordError` | `PASSWORD_REQUIRED`, `WRONG_PASSWORD` |
| `SignedDocumentError` | `SIGNED_DOCUMENT` |
| `StaleContentError` | `STALE_CONTENT`, `NOT_FOUND` |
| `FontsNotReadyError` | `FONTS_NOT_READY` |
| `EngineCrashedError` | `ENGINE_CRASHED` |
| `OutOfMemoryError` | `OUT_OF_MEMORY` |

## Codes

`ERROR_CODES` (exported) lists them all.

| Code | When it happens | What to do |
|---|---|---|
| `INVALID_ARGUMENT` | An argument has the wrong shape or value: unknown operation type, empty search text, a password longer than 127 bytes, a bad colour, an image that is not PNG or JPEG. | Fix the call. |
| `INVALID_PDF` | The data cannot be read as a PDF (also a broken structure inside page content). | Try `engine.repair()`. |
| `PASSWORD_REQUIRED` | The file is encrypted and no password was given. | Ask for the password and call `open(bytes, { password })`. |
| `WRONG_PASSWORD` | The password does not open the file. | Ask again. |
| `PAGE_OUT_OF_RANGE` | A page index is outside the document (`error.page` names it). | Use 0-based indexes below `pageCount`. |
| `NOT_FOUND` | An object, image, link, layer, annotation, form field, structure element or text flow no longer exists. | Read the model again (`listObjects`, `listLinks`, …) and retry. |
| `STALE_CONTENT` | `expectText` no longer matches the paragraph, or the layout data is out of date. | Analyze the page again. |
| `SIGNED_DOCUMENT` | The write would invalidate a digital signature, or redaction was attempted on a signed file. | Work on an unsigned copy, or pass `allowBreakSignatures: true` to `optimize()`. |
| `LAYOUT_OVERFLOW` | Text does not fit its frames (text flows) and the call does not allow overflow. | Add frames, enlarge them or shorten the text. |
| `FONTS_NOT_READY` | The text needs a font that is not loaded (strict mode, or a character no available font draws). | `await engine.prepareText(error.needs)` and retry, or import a font. |
| `LIMIT_EXCEEDED` | More than 16 open drafts, an outline too deep or too large, too many objects on a page. | Close drafts or reduce the input. |
| `DRAFT_CLOSED` | A draft, revision or worker-side object was closed, released or evicted. | Open it again. |
| `UNSUPPORTED` | The feature is not available for this file or environment (for example OCR without a recognizer). | See the message. |
| `OUT_OF_MEMORY` | An allocation failed. Caches were released. | Retry; free documents or drafts. |
| `ENGINE_CRASHED` | A WebAssembly trap. In the worker client the worker is replaced; documents opened before the crash are lost. | Reopen the document (or create a new engine in-process). |
| `WORKER_TERMINATED` | `terminate()` was called while calls were pending, or after it. | Create a new `PdfEngineWorker`. |
| `NO_PAGES` | `repair()` could not load any page, or a file has no pages. | The file cannot be recovered. |
| `DISPOSED` | The engine was disposed or the document closed. | Use a live engine and document. |

The SDK maps known engine messages to a code and a stable message. An engine message it does not know gets a generic message and a code, and the engine's own wording goes in `detail` (not stable).

## `cause`

When an error comes from the engine itself, `error.cause` holds the underlying error (an `Error`, also through the worker client). Its message is diagnostic: it is not translated and may change between versions. Use `code` to decide what to do.
