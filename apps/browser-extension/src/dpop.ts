// Non-extractable ES256 DPoP keypair persisted in IndexedDB, signing RFC 9449 proofs matching @t3tools/shared/dpop.

const DB_NAME = "t3-browser-host-keys";
const STORE_NAME = "keys";
const KEY_ID = "dpop-es256-v1";

export interface DpopPublicJwk {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
}

interface StoredKeyRecord {
  readonly privateKey: CryptoKey;
  readonly publicJwk: DpopPublicJwk;
}

const base64UrlEncode = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const encodeJsonBase64Url = (value: unknown): string =>
  base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));

const openDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });

const readStoredKey = async (): Promise<StoredKeyRecord | null> => {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(KEY_ID);
      req.onsuccess = () => resolve((req.result as StoredKeyRecord | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error("Failed to read DPoP key"));
    });
  } finally {
    db.close();
  }
};

const writeStoredKey = async (record: StoredKeyRecord): Promise<void> => {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record, KEY_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to persist DPoP key"));
    });
  } finally {
    db.close();
  }
};

let cachedRecord: Promise<StoredKeyRecord> | null = null;

export const getDpopKeyRecord = (): Promise<StoredKeyRecord> => {
  cachedRecord ??= (async () => {
    const existing = await readStoredKey();
    if (existing) return existing;
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ]);
    const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
    if (exported.kty !== "EC" || exported.crv !== "P-256" || !exported.x || !exported.y) {
      throw new Error("Generated key is not a valid P-256 JWK.");
    }
    const record: StoredKeyRecord = {
      privateKey: pair.privateKey,
      publicJwk: {
        kty: "EC",
        crv: "P-256",
        x: exported.x,
        y: exported.y,
      },
    };
    await writeStoredKey(record);
    return record;
  })().catch((error) => {
    cachedRecord = null;
    throw error;
  });
  return cachedRecord;
};

export const computeDpopJwkThumbprint = async (): Promise<string> => {
  const { publicJwk } = await getDpopKeyRecord();
  // RFC 7638 canonical key ordering matches packages/shared/src/dpop.ts.
  const canonical = JSON.stringify({
    crv: publicJwk.crv,
    kty: publicJwk.kty,
    x: publicJwk.x,
    y: publicJwk.y,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return base64UrlEncode(new Uint8Array(digest));
};

export const normalizeDpopHtu = (rawUrl: string): string => {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
};

export const createDpopProof = async (input: {
  readonly method: string;
  readonly url: string;
  readonly accessToken?: string;
}): Promise<string> => {
  const { privateKey, publicJwk } = await getDpopKeyRecord();
  const header = encodeJsonBase64Url({
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: publicJwk,
  });
  let ath: string | undefined;
  if (input.accessToken) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(input.accessToken),
    );
    ath = base64UrlEncode(new Uint8Array(digest));
  }
  const payload = encodeJsonBase64Url({
    htm: input.method.toUpperCase(),
    htu: normalizeDpopHtu(input.url),
    jti: crypto.randomUUID(),
    iat: Math.floor(Date.now() / 1000),
    ...(ath === undefined ? {} : { ath }),
  });
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
};
