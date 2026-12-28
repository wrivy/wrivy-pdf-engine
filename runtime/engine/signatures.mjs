// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// PDF digital signatures (read only): lists signature fields and verifies integrity (ByteRange digest), the signature
// value and the certificate chain, and tells whether the document "changed after signing" (a ByteRange that does not reach
// the end of the file = incremental updates were appended later).
// No revocation checks (CRL / OCSP) and no trusted root certificate store: a chain that reaches a self-signed root only
// shows that the chain is complete, not that it is trusted.
import { verifyCMS, parseCMS, parseTSTInfo, der, val, HASHES, sha1, verifySignature, parseCert, buildChain, nameText, OID_TST_INFO, toHex } from "./pki.mjs";
import { latin1 } from "./pdf/util.mjs";

function fieldName(f) {
  const parts = [];
  let o = f,
    guard = 0;
  while (o && o.holdsDictionary() && guard++ < 64) {
    const t = o.lookup("T");
    if (t.holdsString()) parts.unshift(t.stringValue());
    o = o.lookup("Parent");
    if (o.isAbsent()) break;
  }
  return parts.join(".");
}
function inheritable(f, key) {
  let o = f,
    guard = 0;
  while (o && o.holdsDictionary() && guard++ < 64) {
    const v = o.lookup(key);
    if (!v.isAbsent()) return v;
    o = o.lookup("Parent");
  }
  return f.lookup("__none__");
}
/** All terminal fields (descending through Kids) */
function allFields(d) {
  const out = [];
  const fields = d.trailer.lookup("Root", "AcroForm", "Fields");
  const seen = new Set();
  const walk = (f, depth) => {
    if (depth > 32) return;
    const key = f.isReference() ? "r" + f.objectNumber() : f.dereference().identityKey;
    if (seen.has(key)) return;
    seen.add(key);
    const kids = f.lookup("Kids");
    const hasFieldKids = kids.holdsList() && Array.from({ length: kids.length }, (_, i) => kids.lookup(i)).some((k) => k.lookup("T").holdsString() || k.lookup("FT").holdsName());
    if (hasFieldKids) for (let i = 0; i < kids.length; i++) walk(kids.lookup(i), depth + 1);
    else out.push(f);
  };
  if (fields.holdsList()) for (let i = 0; i < fields.length; i++) walk(fields.lookup(i), 0);
  return out;
}
function pageOfWidget(d, w) {
  const n = d.pageCount();
  const p = w.lookup("P");
  for (let i = 0; i < n; i++) {
    const page = d.pageRef(i);
    if (!p.isAbsent() && p.isReference() && page.isReference() && p.objectNumber() === page.objectNumber()) return i + 1;
    const annots = page.lookup("Annots");
    if (!annots.holdsList()) continue;
    for (let k = 0; k < annots.length; k++) {
      const a = annots.lookup(k);
      if ((a.isReference() && w.isReference() && a.objectNumber() === w.objectNumber()) || a.dereference() === w.dereference()) return i + 1;
    }
  }
  return null;
}
function pdfDate(s) {
  const m = /D?:?(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?([Zz+\-])?(\d\d)?'?(\d\d)?/.exec(s || "");
  if (!m) return null;
  let t = Date.UTC(+m[1], +(m[2] || 1) - 1, +(m[3] || 1), +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  if (m[7] === "+" || m[7] === "-") t -= (m[7] === "+" ? 1 : -1) * ((+(m[8] || 0)) * 60 + +(m[9] || 0)) * 60000;
  return new Date(t);
}
const iso = (dt) => (dt && !isNaN(dt) ? dt.toISOString() : null);
function certInfo(c) {
  return {
    subject: nameText(c.subject),
    common_name: c.subject.CN || null,
    issuer: nameText(c.issuer),
    serial: c.serialHex,
    not_before: iso(c.notBefore),
    not_after: iso(c.notAfter),
    sha256: c.fingerprint,
    is_ca: c.ca,
  };
}

/** How many revisions follow offset in the file (counting %%EOF) */
function revisionsAfter(bytes, offset) {
  let n = 0;
  const s = latin1(bytes, offset, bytes.length);
  let i = -1;
  while ((i = s.indexOf("%%EOF", i + 1)) >= 0) n++;
  return n;
}

/** Whether the document has signed signature fields (quick: only checks for FT=Sig with a V carrying ByteRange in the AcroForm) */
export function isSigned(d) {
  if (d._signedCache !== undefined) return d._signedCache;
  let signed = false;
  try {
    if (!d.trailer.lookup("Root", "AcroForm").isAbsent())
      for (const f of allFields(d)) {
        if (inheritable(f, "FT").nameValue() !== "Sig") continue;
        const v = inheritable(f, "V");
        if (v.holdsDictionary() && v.lookup("ByteRange").holdsList()) {
          signed = true;
          break;
        }
      }
  } catch {
    signed = false;
  }
  d._signedCache = signed;
  return signed;
}

/**
 * Lists signature fields and verifies them. bytes = the complete document bytes (what ByteRange refers to).
 * Returns { signatures: [...], signed: n, note }
 */
export function listSignatures(d, bytes = d.bytes) {
  const out = [];
  if (!bytes) bytes = new Uint8Array();
  const perms = d.trailer.lookup("Root", "Perms");
  for (const f of allFields(d)) {
    if (inheritable(f, "FT").nameValue() !== "Sig") continue;
    const name = fieldName(f);
    const widget = f.lookup("Subtype").nameValue() === "Widget" ? f : f.lookup("Kids").holdsList() ? f.lookup("Kids").lookup(0) : f;
    const rect = widget.lookup("Rect");
    const r = rect.holdsList() ? [0, 1, 2, 3].map((i) => +rect.lookup(i).numberValue().toFixed(2)) : null;
    const page = pageOfWidget(d, widget);
    const visible = !!r && Math.abs(r[2] - r[0]) > 0.5 && Math.abs(r[3] - r[1]) > 0.5;
    const v = inheritable(f, "V");
    const item = { field: name, page, rect: r, visible };
    if (!v.holdsDictionary()) {
      out.push({ ...item, signed: false, status: "unsigned" });
      continue;
    }
    const sub = v.lookup("SubFilter").nameValue();
    const filter = v.lookup("Filter").nameValue();
    const br = v.lookup("ByteRange");
    const contents = v.lookup("Contents").byteValue();
    Object.assign(item, {
      signed: true,
      filter,
      sub_filter: sub,
      signer_name: v.lookup("Name").holdsString() ? v.lookup("Name").stringValue() : null,
      reason: v.lookup("Reason").holdsString() ? v.lookup("Reason").stringValue() : null,
      location: v.lookup("Location").holdsString() ? v.lookup("Location").stringValue() : null,
      contact_info: v.lookup("ContactInfo").holdsString() ? v.lookup("ContactInfo").stringValue() : null,
      claimed_signing_time: iso(pdfDate(v.lookup("M").stringValue())),
    });
    // DocMDP (author signature) permissions
    const refs = v.lookup("Reference");
    if (refs.holdsList())
      for (let i = 0; i < refs.length; i++) {
        const ref = refs.lookup(i);
        if (ref.lookup("TransformMethod").nameValue() === "DocMDP") item.doc_mdp_permission = ref.lookup("TransformParams", "P").numberValue() || 2;
      }
    if (!item.doc_mdp_permission && perms.holdsDictionary()) {
      const dm = perms.lookup("DocMDP");
      if (dm.isReference() && v.isReference() && dm.objectNumber() === v.objectNumber()) item.doc_mdp_permission = 2;
    }
    const problems = [];
    // ---- ByteRange
    let signedBytes = null;
    if (!br.holdsList() || br.length !== 4) problems.push("ByteRange missing or malformed");
    else {
      const [a, b, c, dd] = [0, 1, 2, 3].map((i) => br.lookup(i).numberValue());
      item.byte_range = [a, b, c, dd];
      const end = c + dd;
      const gapOk = (() => {
        // The gap should be exactly <Contents hex>
        if (a !== 0 || b <= 0 || c <= b || end > bytes.length) return false;
        if (bytes[b] !== 0x3c || bytes[c - 1] !== 0x3e) return false;
        for (let k = b + 1; k < c - 1; k++) {
          const ch = bytes[k];
          const isHex = (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x46) || (ch >= 0x61 && ch <= 0x66);
          if (!isHex) return false;
        }
        return true;
      })();
      item.byte_range_ok = gapOk;
      if (!gapOk) problems.push("ByteRange does not match the file (gap is not exactly the /Contents hex string, or out of bounds)");
      if (end <= bytes.length && a === 0) {
        signedBytes = new Uint8Array(b + dd);
        signedBytes.set(bytes.subarray(0, b));
        signedBytes.set(bytes.subarray(c, end), b);
      }
      item.covers_whole_document = end === bytes.length;
      item.modified_after_signing = end < bytes.length;
      item.later_revisions = end < bytes.length ? revisionsAfter(bytes, end) : 0;
    }
    // ---- Signature value
    let cms = null;
    try {
      if (!signedBytes) throw new Error("no signed byte range to verify");
      if (sub === "adbe.x509.rsa_sha1") {
        // PKCS#1 signature + /Cert
        const sigNode = der(contents);
        const sig = val(sigNode);
        const certEntry = v.lookup("Cert");
        const certBytes = certEntry.holdsList() ? Array.from({ length: certEntry.length }, (_, i) => certEntry.lookup(i).byteValue()) : [certEntry.byteValue()];
        const certs = certBytes.map((b2) => parseCert(b2));
        const leaf = certs[0];
        const algNode = der(Uint8Array.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x05, 0x05, 0x00]));
        const ok = verifySignature(leaf.key, algNode, sig, signedBytes);
        const ch = buildChain(leaf, certs);
        cms = { digestOk: ok, signatureOk: ok, signer: leaf, chain: ch.chain, chainStatus: ch.status, digestAlg: "SHA-1", sigAlg: "sha1WithRSA", certs };
      } else {
        // Trailing zero padding: cut at the length declared by the DER
        const head = der(contents);
        const cmsBytes = contents.subarray(0, head.end);
        if (sub === "ETSI.RFC3161") {
          cms = verifyCMS(cmsBytes, null);
          const isTst = cms.eContentType === OID_TST_INFO && cms.eContent instanceof Uint8Array;
          const tst = isTst ? parseTSTInfo(cms.eContent) : null;
          const H = tst ? HASHES[tst.imprintAlg]?.[1] : null;
          item.document_timestamp = true;
          item.timestamp_time = tst ? iso(tst.time) : null;
          const imprintOk = Boolean(H && tst && toHex(H(signedBytes)) === toHex(tst.imprint));
          cms.digestOk = Boolean(cms.digestOk && imprintOk);
          cms.signatureOk = Boolean(cms.signatureOk && cms.digestOk);
          if (!imprintOk) problems.push("timestamp message imprint does not match the signed bytes");
        } else if (sub === "adbe.pkcs7.sha1") {
          cms = verifyCMS(cmsBytes, null);
          const okInner = Boolean(cms.eContent && cms.eContent.length === 20 && toHex(sha1(signedBytes)) === toHex(cms.eContent));
          cms.digestOk = Boolean(cms.digestOk && okInner);
          cms.signatureOk = Boolean(cms.signatureOk && cms.digestOk);
        } else {
          cms = verifyCMS(cmsBytes, signedBytes);
        }
        // Signature time stamp (unsignedAttrs): imprint = H(signature value), and the TSA's own CMS signature is verified
        if (cms.timestampToken) {
          try {
            const t = verifyCMS(cms.timestampToken, null);
            const tst = t.eContentType === OID_TST_INFO && t.eContent ? parseTSTInfo(t.eContent) : null;
            const H = tst ? HASHES[tst.imprintAlg]?.[1] : null;
            item.timestamp_time = tst ? iso(tst.time) : null;
            item.timestamp_ok = Boolean(t.digestOk && t.signatureOk && H && tst && toHex(H(cms.signatureValue)) === toHex(tst.imprint));
            item.timestamp_authority = t.signer ? nameText(t.signer.subject) : null;
          } catch {
            item.timestamp_ok = false;
          }
        }
      }
    } catch (e) {
      problems.push(`signature data cannot be parsed: ${e?.message || e}`);
    }
    if (cms) {
      item.digest_algorithm = cms.digestAlg;
      item.signature_algorithm = cms.sigAlg;
      item.integrity_ok = !!cms.digestOk;
      item.signature_ok = !!cms.signatureOk;
      if (!cms.digestOk) problems.push("digest mismatch: the signed bytes were changed after signing");
      if (!cms.signatureOk) problems.push(cms.error ? `signature value does not verify: ${cms.error}` : "signature value does not verify");
      if (cms.signer) {
        item.signer = certInfo(cms.signer);
        const when = cms.signingTime || pdfDate(v.lookup("M").stringValue());
        if (cms.signingTime) item.signing_time = iso(cms.signingTime);
        if (when && cms.signer.notAfter && when > cms.signer.notAfter) problems.push("signer certificate had expired at signing time");
        if (when && cms.signer.notBefore && when < cms.signer.notBefore) problems.push("signer certificate was not yet valid at signing time");
      }
      item.certificate_chain = (cms.chain || []).map(certInfo);
      item.chain_status = cms.chainStatus; // self_signed_root | incomplete | broken
      if (cms.chainStatus === "broken") problems.push("a certificate in the chain does not verify against its issuer");
      item.trusted = false; // No trusted root certificate store
    }
    const intact = item.byte_range_ok && item.integrity_ok && item.signature_ok;
    item.status = !intact ? "invalid" : item.modified_after_signing ? "valid_modified_after" : "valid";
    item.problems = problems;
    out.push(item);
  }
  const signed = out.filter((s) => s.signed).length;
  return {
    signatures: out,
    signed,
    note:
      "status: valid = signed bytes intact and signature value verifies; valid_modified_after = intact, but later incremental updates were appended (changes after signing); invalid = signed bytes or signature value do not verify. " +
      "Trust is NOT evaluated: no trusted root store and no revocation (CRL/OCSP) checks; chain_status only says whether the chain verifies up to a self-signed root.",
  };
}
