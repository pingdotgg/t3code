// @effect-diagnostics nodeBuiltinImport:off globalDate:off - TokenStorage is a synchronous adapter required by @workos/authkit-electron.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Session, TokenStorage } from "@workos/authkit-electron";
import type { SafeStorageLike } from "@workos/authkit-electron/internals";

const COOKIE_PASSWORD_BYTES = 32;
const FALLBACK_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const PENDING_VERIFIER_TTL_MS = 10 * 60 * 1000;
const OS_ENCRYPTED_PREFIX = "os:";
const AES_ENCRYPTED_PREFIX = "aes:";

interface StoredAuthPayload {
  session?: string;
  cookiePassword?: string;
  pendingVerifiers?: string;
}

interface PendingVerifierEntry {
  readonly value: string;
  readonly expiresAt: number;
}

type PendingVerifierMap = Record<string, PendingVerifierEntry>;

export interface DesktopWorkosStorageOptions {
  readonly tokenDirectory: string;
  readonly safeStorage: SafeStorageLike;
}

function readOrCreateFallbackKey(tokenDirectory: string): Buffer {
  const keyPath = NodePath.join(tokenDirectory, "authkit-fallback.key");
  try {
    const existing = NodeFS.readFileSync(keyPath);
    if (existing.length === FALLBACK_KEY_BYTES) {
      return existing;
    }
  } catch {
    // Missing or unreadable key file; generate a fresh one below.
  }

  NodeFS.mkdirSync(tokenDirectory, { recursive: true, mode: 0o700 });
  const generated = NodeCrypto.randomBytes(FALLBACK_KEY_BYTES);
  const tempPath = `${keyPath}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  NodeFS.writeFileSync(tempPath, generated, { mode: 0o600 });
  NodeFS.renameSync(tempPath, keyPath);
  return generated;
}

function readExistingFallbackKey(tokenDirectory: string): Buffer | null {
  const keyPath = NodePath.join(tokenDirectory, "authkit-fallback.key");
  try {
    const existing = NodeFS.readFileSync(keyPath);
    return existing.length === FALLBACK_KEY_BYTES ? existing : null;
  } catch {
    return null;
  }
}

function encryptWithFallbackKey(tokenDirectory: string, plaintext: string): string {
  const key = readOrCreateFallbackKey(tokenDirectory);
  const iv = NodeCrypto.randomBytes(AES_GCM_IV_BYTES);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${AES_ENCRYPTED_PREFIX}${iv.toString("base64")}:${authTag.toString("base64")}:${ciphertext.toString("base64")}`;
}

function decryptWithFallbackKey(tokenDirectory: string, encoded: string): string | null {
  const key = readExistingFallbackKey(tokenDirectory);
  if (!key) {
    return null;
  }
  const parts = encoded.split(":");
  if (parts.length !== 3) {
    return null;
  }
  const [ivB64, tagB64, ciphertextB64] = parts;
  if (!ivB64 || !tagB64 || !ciphertextB64) {
    return null;
  }
  try {
    const iv = Buffer.from(ivB64, "base64");
    const authTag = Buffer.from(tagB64, "base64");
    const ciphertext = Buffer.from(ciphertextB64, "base64");
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

function isPendingVerifierEntry(value: unknown): value is PendingVerifierEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "value" in value &&
    "expiresAt" in value &&
    typeof value.value === "string" &&
    typeof value.expiresAt === "number" &&
    Number.isFinite(value.expiresAt)
  );
}

function pruneExpiredVerifiers(map: PendingVerifierMap, now: number): void {
  for (const [key, entry] of Object.entries(map)) {
    if (!isPendingVerifierEntry(entry) || entry.expiresAt <= now) {
      delete map[key];
    }
  }
}

export function createDesktopWorkosStorage(options: DesktopWorkosStorageOptions): TokenStorage {
  const { tokenDirectory, safeStorage } = options;
  const storePath = NodePath.join(tokenDirectory, "authkit-session.enc");

  const readStore = (): StoredAuthPayload => {
    try {
      const raw = NodeFS.readFileSync(storePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {};
      }
      return parsed as StoredAuthPayload;
    } catch {
      return {};
    }
  };

  const writeStore = (payload: StoredAuthPayload): void => {
    NodeFS.mkdirSync(tokenDirectory, { recursive: true, mode: 0o700 });
    const tempPath = `${storePath}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
    NodeFS.writeFileSync(tempPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    NodeFS.renameSync(tempPath, storePath);
  };

  const encrypt = (value: string): string => {
    if (safeStorage.isEncryptionAvailable()) {
      return `${OS_ENCRYPTED_PREFIX}${safeStorage.encryptString(value).toString("base64")}`;
    }
    return encryptWithFallbackKey(tokenDirectory, value);
  };

  const decrypt = (stored: string | undefined): string | null => {
    if (typeof stored !== "string") {
      return null;
    }
    try {
      if (stored.startsWith(OS_ENCRYPTED_PREFIX)) {
        if (!safeStorage.isEncryptionAvailable()) {
          return null;
        }
        const buffer = Buffer.from(stored.slice(OS_ENCRYPTED_PREFIX.length), "base64");
        return safeStorage.decryptString(buffer);
      }
      if (stored.startsWith(AES_ENCRYPTED_PREFIX)) {
        // Mirror the write policy: never accept fallback files when OS keychain is available.
        if (safeStorage.isEncryptionAvailable()) {
          return null;
        }
        return decryptWithFallbackKey(tokenDirectory, stored.slice(AES_ENCRYPTED_PREFIX.length));
      }
      return null;
    } catch {
      return null;
    }
  };

  const readPendingVerifiers = (): PendingVerifierMap => {
    const store = readStore();
    const decrypted = decrypt(store.pendingVerifiers);
    if (!decrypted) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(decrypted);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return {};
      }
      return parsed as PendingVerifierMap;
    } catch {
      return {};
    }
  };

  const writePendingVerifiers = (map: PendingVerifierMap): void => {
    const store = readStore();
    if (Object.keys(map).length === 0) {
      delete store.pendingVerifiers;
    } else {
      store.pendingVerifiers = encrypt(JSON.stringify(map));
    }
    writeStore(store);
  };

  return {
    getSession(): Session | null {
      const store = readStore();
      const decrypted = decrypt(store.session);
      if (!decrypted) {
        return null;
      }
      try {
        return JSON.parse(decrypted) as Session;
      } catch {
        return null;
      }
    },

    setSession(session: Session): void {
      const store = readStore();
      store.session = encrypt(JSON.stringify(session));
      writeStore(store);
    },

    clearSession(): void {
      const store = readStore();
      delete store.session;
      writeStore(store);
    },

    getOrCreateCookiePassword(): string {
      const store = readStore();
      const existing = decrypt(store.cookiePassword);
      if (existing) {
        return existing;
      }
      const generated = NodeCrypto.randomBytes(COOKIE_PASSWORD_BYTES).toString("base64url");
      store.cookiePassword = encrypt(generated);
      writeStore(store);
      return generated;
    },

    setPendingVerifier(key: string, value: string): void {
      const map = readPendingVerifiers();
      const now = Date.now();
      pruneExpiredVerifiers(map, now);
      map[key] = { value, expiresAt: now + PENDING_VERIFIER_TTL_MS };
      writePendingVerifiers(map);
    },

    takePendingVerifier(key: string): string | null {
      const map = readPendingVerifiers();
      const entry: unknown = Object.hasOwn(map, key) ? map[key] : undefined;
      if (Object.hasOwn(map, key)) {
        delete map[key];
      }
      const now = Date.now();
      const validEntry = isPendingVerifierEntry(entry) ? entry : null;
      const wasExpired = validEntry !== null && validEntry.expiresAt <= now;
      pruneExpiredVerifiers(map, now);
      writePendingVerifiers(map);
      if (!validEntry || wasExpired) {
        return null;
      }
      return validEntry.value;
    },
  };
}
