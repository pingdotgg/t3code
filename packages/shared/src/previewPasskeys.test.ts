import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import { previewPasskeysUnavailableScript } from "./previewPasskeys.ts";

/** Runs the script from its source text alone, as a page does, so an outer reference fails here. */
const install = () => {
  const nativeCreate = vi.fn(async (_options?: unknown) => "native-create");
  const nativeGet = vi.fn(async (_options?: unknown) => "native-get");
  class CredentialsContainer {
    create(options?: unknown) {
      return nativeCreate(options);
    }
    get(options?: unknown) {
      return nativeGet(options);
    }
  }
  const PublicKeyCredential = {
    isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
    isConditionalMediationAvailable: async () => true,
    getClientCapabilities: async () => ({ extension: true, passkeyPlatformAuthenticator: true }),
  };
  const page = NodeVM.createContext({ CredentialsContainer, PublicKeyCredential, DOMException });
  NodeVM.runInContext(previewPasskeysUnavailableScript, page);
  return {
    nativeCreate,
    nativeGet,
    credentials: new CredentialsContainer() as unknown as Record<
      "create" | "get",
      (options: object) => Promise<unknown>
    >,
    PublicKeyCredential: PublicKeyCredential as typeof PublicKeyCredential & {
      readonly getClientCapabilities: () => Promise<Record<string, boolean>>;
    },
  };
};

const challenge = new Uint8Array([1]);

describe("previewPasskeysUnavailableScript", () => {
  it("refuses modal passkey requests at once, as a user who cancels", async () => {
    const { credentials, nativeCreate, nativeGet } = install();
    await expect(credentials.get({ publicKey: { challenge } })).rejects.toMatchObject({
      name: "NotAllowedError",
    });
    await expect(
      credentials.create({
        publicKey: {
          challenge,
          rp: { name: "Example" },
          user: { id: challenge, name: "alice", displayName: "Alice" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        },
      }),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(nativeGet).not.toHaveBeenCalled();
    expect(nativeCreate).not.toHaveBeenCalled();
  });

  it("answers an aborted request with its abort reason", async () => {
    const { credentials } = install();
    const controller = new AbortController();
    controller.abort("gone");
    await expect(
      credentials.get({ publicKey: { challenge }, signal: controller.signal }),
    ).rejects.toBe("gone");
  });

  it("leaves conditional and non-passkey requests to the browser", async () => {
    const { credentials, nativeGet } = install();
    const conditional = { publicKey: { challenge }, mediation: "conditional" } as const;
    expect(await credentials.get(conditional)).toBe("native-get");
    expect(await credentials.get({ password: true })).toBe("native-get");
    expect(nativeGet).toHaveBeenCalledTimes(2);
  });

  it("reports no platform authenticator and no autofill", async () => {
    const { PublicKeyCredential } = install();
    expect(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()).toBe(false);
    expect(await PublicKeyCredential.isConditionalMediationAvailable()).toBe(false);
    expect(await PublicKeyCredential.getClientCapabilities()).toEqual({
      extension: true,
      conditionalCreate: false,
      conditionalGet: false,
      hybridTransport: false,
      passkeyPlatformAuthenticator: false,
      userVerifyingPlatformAuthenticator: false,
    });
  });
});
