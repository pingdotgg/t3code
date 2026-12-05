// @effect-diagnostics nodeBuiltinImport:off - Storage tests verify on-disk ciphertext and permissions in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Session } from "@workos/authkit-electron";
import type { SafeStorageLike } from "@workos/authkit-electron/internals";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createDesktopWorkosStorage } from "./DesktopWorkosStorage.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wrapper-workos-storage-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const sampleSession = {
  accessToken: "access_secret_token",
  refreshToken: "refresh_secret_token",
  user: {
    id: "user_123",
    email: "andres@wrapper.run",
  },
} as unknown as Session;

describe("createDesktopWorkosStorage", () => {
  it("encrypts and decrypts via OS safeStorage when available", () => {
    const tokenDirectory = makeTempDir();
    let encryptCalls = 0;
    let decryptCalls = 0;
    const safeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText) => {
        encryptCalls += 1;
        return Buffer.from(`wrapped:${plainText}`, "utf8");
      },
      decryptString: (encrypted) => {
        decryptCalls += 1;
        const text = encrypted.toString("utf8");
        if (!text.startsWith("wrapped:")) throw new Error("unexpected ciphertext");
        return text.slice("wrapped:".length);
      },
    };

    const storage = createDesktopWorkosStorage({ tokenDirectory, safeStorage });
    storage.setSession(sampleSession);
    const rawStore = NodeFS.readFileSync(
      NodePath.join(tokenDirectory, "authkit-session.enc"),
      "utf8",
    );
    expect(rawStore).toContain("os:");
    expect(rawStore).not.toContain("aes:");
    expect(encryptCalls).toBeGreaterThan(0);

    expect(storage.getSession()).toEqual(sampleSession);
    expect(decryptCalls).toBeGreaterThan(0);

    const password1 = storage.getOrCreateCookiePassword();
    const password2 = storage.getOrCreateCookiePassword();
    expect(password1.length).toBeGreaterThanOrEqual(32);
    expect(password2).toBe(password1);

    storage.setPendingVerifier("state-1", "verifier-abc");
    expect(storage.takePendingVerifier("state-1")).toBe("verifier-abc");
    expect(storage.takePendingVerifier("state-1")).toBeNull();
    expect(storage.takePendingVerifier("constructor")).toBeNull();
    expect(storage.takePendingVerifier("toString")).toBeNull();

    storage.clearSession();
    expect(storage.getSession()).toBeNull();
  });

  it("falls back to AES-256-GCM encrypted files when OS keyring is unavailable", () => {
    const tokenDirectory = makeTempDir();
    const unavailableSafeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error("safeStorage unavailable");
      },
      decryptString: () => {
        throw new Error("safeStorage unavailable");
      },
    };

    const storage = createDesktopWorkosStorage({
      tokenDirectory,
      safeStorage: unavailableSafeStorage,
    });
    storage.setSession(sampleSession);

    const rawStore = NodeFS.readFileSync(
      NodePath.join(tokenDirectory, "authkit-session.enc"),
      "utf8",
    );
    expect(rawStore).not.toContain("access_secret_token");
    expect(rawStore).not.toContain("refresh_secret_token");
    expect(rawStore).toContain("aes:");

    const persistedPassword = storage.getOrCreateCookiePassword();
    const reloaded = createDesktopWorkosStorage({
      tokenDirectory,
      safeStorage: unavailableSafeStorage,
    });
    expect(reloaded.getSession()).toEqual(sampleSession);
    expect(reloaded.getOrCreateCookiePassword()).toBe(persistedPassword);

    const availableSafeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText) => Buffer.from(plainText, "utf8"),
      decryptString: (encrypted) => encrypted.toString("utf8"),
    };
    const withKeychain = createDesktopWorkosStorage({
      tokenDirectory,
      safeStorage: availableSafeStorage,
    });
    expect(withKeychain.getSession()).toBeNull();
  });
});
