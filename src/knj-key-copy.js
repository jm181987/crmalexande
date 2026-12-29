// Verified copy of the KNJ stock key (Stock -> Conexión KNJ).
//
// Live failure 2026-12-29: the panel said "copiada (47)" because
// clipboard.writeText() resolved, but what KNJ received did not match
// (401, last used: never). A resolved write is not proof of what is in
// the clipboard, so this helper only reports verified:true after reading
// the clipboard back and matching the key exactly: same length, same
// text and, when the panel knows it, same fingerprint (last 6 hex chars
// of the sha256, as computed by the server). Any other outcome — write
// failure, readText without permission, truncated/different content —
// returns verified:false and the caller must NOT claim the key was
// copied; it selects the key text instead for a manual Ctrl+C.

// Same fingerprint the server shows: sha256(key) hex, last 6 chars.
export async function knjKeyFingerprint(key, subtle = globalThis.crypto?.subtle) {
  if (!subtle?.digest) return null;
  try {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(String(key)));
    return [...new Uint8Array(digest)]
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('')
      .slice(-6);
  } catch {
    return null;
  }
}

// clipboard/fallbackCopy/fingerprintOf are injectable for tests; in the
// panel they default to navigator.clipboard, the execCommand fallback
// and the WebCrypto fingerprint above.
export async function copyKnjKeyVerified({
  key,
  fingerprint = '',
  clipboard = globalThis.navigator?.clipboard,
  fallbackCopy = null,
  fingerprintOf = knjKeyFingerprint,
} = {}) {
  const expected = String(key || '');
  if (!expected) return {verified: false, reason: 'empty', length: 0};

  let wrote = false;
  try {
    if (!clipboard?.writeText) throw new Error('clipboard.writeText unavailable');
    await clipboard.writeText(expected);
    wrote = true;
  } catch {
    if (fallbackCopy) {
      try {
        wrote = (await fallbackCopy(expected)) === true;
      } catch {
        wrote = false;
      }
    }
  }
  if (!wrote) return {verified: false, reason: 'write_failed', length: expected.length};

  // Read back: this is the only proof of what a paste will deliver.
  // readText needs permission/focus in some browsers; if it rejects or
  // is unavailable the copy stays unverified, never "copiada".
  if (!clipboard?.readText)
    return {verified: false, reason: 'read_unavailable', length: expected.length};
  let readBack;
  try {
    readBack = await clipboard.readText();
  } catch {
    return {verified: false, reason: 'read_failed', length: expected.length};
  }
  const read = String(readBack ?? '');
  if (read.length !== expected.length || read !== expected)
    return {verified: false, reason: 'mismatch', length: expected.length, readLength: read.length};

  if (fingerprint) {
    const readFingerprint = await fingerprintOf(read);
    if (!readFingerprint)
      return {verified: false, reason: 'fingerprint_unavailable', length: expected.length, readLength: read.length};
    if (readFingerprint !== String(fingerprint).toLowerCase())
      return {verified: false, reason: 'fingerprint_mismatch', length: expected.length, readLength: read.length};
    return {verified: true, reason: 'verified', length: expected.length, readLength: read.length, fingerprint: readFingerprint};
  }
  return {verified: true, reason: 'verified', length: expected.length, readLength: read.length};
}
