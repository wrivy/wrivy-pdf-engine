// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Repair of damaged files that pdf.js refuses to open (truncated, xref / trailer lost, page tree in the lost part).
// When the engine parses a file it has already rebuilt the xref and page tree object by object (a repair that scans for
// obj keywords); here we only check how many pages can be retrieved, and if any can, rewrite a clean file (no font
// subsetting; objects are copied as they are) for pdf.js to open again.
// If no page can be retrieved, an error is raised (the file cannot be opened).
import { save } from "./core.mjs";

export function repairDocument(d) {
  const pages = d.pageCount();
  let loadable = 0;
  for (let i = 0; i < pages; i++) {
    try {
      d.page(i);
      loadable++;
    } catch {
      // The objects of this page were lost: in the repaired file it is a blank page (or the engine drops it)
    }
  }
  if (!loadable) throw new Error("NO_PAGES");
  return { bytes: save(d, {}, false, true), pages, loadable };
}
