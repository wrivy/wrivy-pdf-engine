# Roadmap

What 2.0 deliberately leaves out, and what is planned.

## Digital signature creation (not implemented)

2.0 **verifies** signatures (`doc.isSigned()`, `doc.listSignatures()`: byte ranges, CMS signature values, certificate chains, signature and document timestamps, changes after signing) and **keeps them valid** when it saves (`doc.saveIncrementalOver(base)`, and incremental saves of signed files). It does **not create** signatures.

Planned scope for signing:

- **Signing API**: `doc.sign({ field?, page?, rect?, signer, reason?, location?, contact?, appearance? }) → Uint8Array`, writing an incremental update with a `/Sig` dictionary, a byte range and a placeholder that is filled with a detached CMS (`adbe.pkcs7.detached` / `ETSI.CAdES.detached`).
- **Pluggable signer**: the private key never has to enter the engine. A `signer` object returns the certificate chain and signs a digest (`sign(digest, algorithm) → Promise<Uint8Array>`), so keys can stay in WebCrypto, a hardware token, a cloud KMS or a remote signing service. Signing is therefore asynchronous in both the in-process and the worker API.
- **Timestamps**: an optional RFC 3161 timestamp authority client (`tsa: { url, fetch? }`) for signature timestamps, and document timestamps (`ETSI.RFC3161`).
- **Long-term validation**: optional DSS/VRI with certificates, OCSP responses and CRLs supplied by the host (the engine performs no network fetches by itself).
- **Certification (DocMDP)** signatures with permission levels 1–3, and field locks.
- **Visible appearances**: text and image appearances for the signature widget, using the same appearance code as form fields.
- **Validation trust**: an optional trust store for `listSignatures()` (today `trusted` is never evaluated; no root store or revocation checks).

Until then, sign with a dedicated signing service after the final `save()`, and use `saveIncrementalOver()` for any later edits so earlier signatures stay valid.

## Other items

- **Kernel error codes.** The SDK translates kernel messages today; a later phase makes the kernel throw coded errors directly.
- **Restoring documents after a worker crash.** The worker client restarts the worker and replays imported fonts; documents open at the time of the crash must be reopened by the host.
- **Link destinations.** Page links are written with "fit page" destinations; explicit `top` / `left` / `zoom` targets for links are planned (outline items already support them).
