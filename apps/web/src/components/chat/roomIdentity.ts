// WebRTC authenticates the SDP fingerprint during DTLS. Reusing a certificate only
// within one project lets a returning peer be recognized without exporting its key.
export async function projectCertificate(key: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("t-infinity.room-identities", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("certificates");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const algorithm = {
      name: "ECDSA",
      namedCurve: "P-256",
      expires: 31536000000,
    };
    const candidate = await RTCPeerConnection.generateCertificate(algorithm);
    return await new Promise<RTCCertificate>((resolve, reject) => {
      const transaction = db.transaction("certificates", "readwrite");
      const store = transaction.objectStore("certificates");
      const request = store.get(key);
      let certificate = candidate;
      request.onsuccess = () => {
        const stored: RTCCertificate | undefined = request.result;
        if (stored && stored.expires > Date.now() + 86400000) certificate = stored;
        else store.put(candidate, key);
      };
      transaction.oncomplete = () => resolve(certificate);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export function fingerprint(sdp: string | undefined) {
  return sdp
    ?.match(/^a=fingerprint:sha-256 ((?:[\da-f]{2}:){31}[\da-f]{2})\r?$/im)?.[1]
    ?.replaceAll(":", "")
    .toLowerCase();
}
