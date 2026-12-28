// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Typed errors of the public API. Every error the SDK throws is a
// PdfEngineError (or a subclass) with a stable, machine-readable `code` and an
// English message. Kernel messages are translated by ./internal/messages.mjs.

export const ERROR_CODES = Object.freeze([
  "INVALID_ARGUMENT",
  "INVALID_PDF",
  "PASSWORD_REQUIRED",
  "WRONG_PASSWORD",
  "PAGE_OUT_OF_RANGE",
  "NOT_FOUND",
  "STALE_CONTENT",
  "SIGNED_DOCUMENT",
  "LAYOUT_OVERFLOW",
  "FONTS_NOT_READY",
  "LIMIT_EXCEEDED",
  "DRAFT_CLOSED",
  "UNSUPPORTED",
  "OUT_OF_MEMORY",
  "ENGINE_CRASHED",
  "WORKER_TERMINATED",
  "NO_PAGES",
  "DISPOSED",
]);

export class PdfEngineError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ detail?: string, page?: number, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PdfEngineError";
    this.code = code;
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.page !== undefined) this.page = options.page;
  }
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
      ...(this.page !== undefined ? { page: this.page } : {}),
      ...(this.needs !== undefined ? { needs: this.needs } : {}),
    };
  }
}
export class PasswordError extends PdfEngineError {
  constructor(code, message, options) {
    super(code, message, options);
    this.name = "PasswordError";
  }
}
export class SignedDocumentError extends PdfEngineError {
  constructor(message, options) {
    super("SIGNED_DOCUMENT", message, options);
    this.name = "SignedDocumentError";
  }
}
export class StaleContentError extends PdfEngineError {
  constructor(code, message, options) {
    super(code, message, options);
    this.name = "StaleContentError";
  }
}
export class FontsNotReadyError extends PdfEngineError {
  constructor(message, needs, options) {
    super("FONTS_NOT_READY", message, options);
    this.name = "FontsNotReadyError";
    this.needs = needs;
  }
}
export class EngineCrashedError extends PdfEngineError {
  constructor(message, options) {
    super("ENGINE_CRASHED", message, options);
    this.name = "EngineCrashedError";
  }
}
export class OutOfMemoryError extends PdfEngineError {
  constructor(message, options) {
    super("OUT_OF_MEMORY", message, options);
    this.name = "OutOfMemoryError";
  }
}

/** Builds the right subclass for a code (used by the worker client too). */
export function errorFor(code, message, options = {}) {
  switch (code) {
    case "PASSWORD_REQUIRED":
    case "WRONG_PASSWORD":
      return new PasswordError(code, message, options);
    case "SIGNED_DOCUMENT":
      return new SignedDocumentError(message, options);
    case "STALE_CONTENT":
    case "NOT_FOUND":
      return new StaleContentError(code, message, options);
    case "FONTS_NOT_READY":
      return new FontsNotReadyError(message, options.needs ?? "", options);
    case "ENGINE_CRASHED":
      return new EngineCrashedError(message, options);
    case "OUT_OF_MEMORY":
      return new OutOfMemoryError(message, options);
    default:
      return new PdfEngineError(ERROR_CODES.includes(code) ? code : "INVALID_ARGUMENT", message, options);
  }
}

export const invalid = (message, options) => new PdfEngineError("INVALID_ARGUMENT", message, options);
