// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Worker client of wrivy-pdf-engine: the same names and arguments as the
// in-process API; every call returns a promise of the same result.
import type {
  Bytes,
  CreateOptions,
  EditPayload,
  EngineStats,
  FlowDraft,
  FontNotice,
  OcrPage,
  OpenOptions,
  ParagraphDraft,
  PdfDocument,
  PdfEngine,
  PrepareTextOptions,
  RepairResult,
  Revision,
  ObjectDraft,
  Raster,
  BmpRaster,
} from "./index";

export type * from "./index";
export { PdfEngineError } from "./index";

/** Maps in-process results to their worker-side counterparts. */
export type Remote<R> = R extends PdfDocument
  ? WorkerDocument
  : R extends ParagraphDraft
    ? WorkerParagraphDraft
    : R extends Revision
      ? WorkerRevision
      : R extends ObjectDraft
        ? WorkerObjectDraft
        : R extends FlowDraft
          ? WorkerFlowDraft
          : R extends { revision?: Revision }
            ? Omit<R, "revision"> & { revision?: WorkerRevision }
            : R extends { document: PdfDocument }
              ? Omit<R, "document"> & { document: WorkerDocument }
              : R;

/** Methods become promise-returning with identical names; properties become
 * promises (except `handle` and `id`, which stay plain strings). */
export type Promisified<T> = {
  [K in keyof T]: K extends "handle" | "id"
    ? T[K]
    : T[K] extends (...args: infer A) => infer R
      ? (...args: A) => Promise<Remote<Awaited<R>>>
      : Promise<Remote<T[K]>>;
};

export type WorkerDocument = Promisified<PdfDocument> & { readonly id: string };
export type WorkerParagraphDraft = Promisified<ParagraphDraft>;
export type WorkerObjectDraft = Promisified<ObjectDraft>;
export type WorkerFlowDraft = Promisified<FlowDraft>;
export type WorkerRevision = Promisified<Revision>;

/** With rasterEncoding "bmp", rasters arrive as BmpRaster instead of Raster. */
export type WorkerRaster = Raster | BmpRaster;

export interface WorkerCreateOptions extends Omit<CreateOptions, "fontFetch"> {
  /** URL of src/worker.mjs when the package is served from elsewhere. */
  workerUrl?: string | URL;
  /** Functions cannot cross the worker boundary: only false is supported. */
  fontFetch?: false;
  /** "rgba" (default): Raster with pixels; "bmp": { width, height, bmp: Blob }. */
  rasterEncoding?: "rgba" | "bmp";
  /** 1: a second worker for read-only renders while the main one writes. */
  readerWorkers?: 0 | 1;
  /** Start a new worker after a crash and replay imported fonts (default true). Documents open before the crash must be reopened. */
  autoRestart?: boolean;
}

export declare class PdfEngineWorker {
  private constructor();
  static create(options?: WorkerCreateOptions): Promise<PdfEngineWorker>;
  open(data: Bytes, options?: OpenOptions): Promise<WorkerDocument>;
  repair(data: Bytes, options?: OpenOptions): Promise<Omit<RepairResult, "document"> & { document: WorkerDocument }>;
  createDocument(options?: { pageSize?: { width: number; height: number }; pageCount?: number }): Promise<WorkerDocument>;
  createFromOcr(pages: OcrPage[], options?: { title?: string | null }): Promise<WorkerDocument>;
  clearCaches(): Promise<void>;
  getStats(): Promise<EngineStats>;
  importFont(name: string, data: Bytes): Promise<void>;
  addFallbackFont(name: string, data: Bytes): Promise<boolean>;
  listFallbackFonts(): Promise<string[]>;
  missingGlyphs(text: string): Promise<string[]>;
  prepareText(text: string | EditPayload, options?: PrepareTextOptions): Promise<void>;
  /** Subscribes to font notices; returns an unsubscribe function. */
  onFontNotice(listener: (notice: FontNotice) => void): () => void;
  /** Stops the worker(s); pending calls reject with WORKER_TERMINATED. */
  terminate(): void;
}

