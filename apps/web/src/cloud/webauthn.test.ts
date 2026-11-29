import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  base64UrlToUint8Array,
  bufferSourceToBase64Url,
  getWebAuthnCapabilities,
  parseCreationOptions,
  parseRequestOptions,
  serializeAssertionCredential,
  serializeRegistrationCredential,
  signalUnknownWebAuthnCredential,
} from "./webauthn";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("webauthn helpers", () => {
  it("parses creation and request options using base64url fallback when native JSON parsers are absent", () => {
    vi.stubGlobal("PublicKeyCredential", function MockPublicKeyCredential() {});

    const challengeBytes = new Uint8Array([1, 2, 3, 4]);
    const userIdBytes = new Uint8Array([9, 8, 7]);
    const challengeB64 = bufferSourceToBase64Url(challengeBytes);
    const userIdB64 = bufferSourceToBase64Url(userIdBytes);

    const creation = parseCreationOptions({
      challenge: challengeB64,
      rp: { id: "relay.example.com", name: "Relay" },
      user: { id: userIdB64, name: "user@example.com", displayName: "User" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    });
    expect(new Uint8Array(creation.challenge as ArrayBuffer)).toEqual(challengeBytes);
    expect(new Uint8Array(creation.user.id as ArrayBuffer)).toEqual(userIdBytes);

    const request = parseRequestOptions({
      challenge: challengeB64,
      rpId: "relay.example.com",
      allowCredentials: [{ type: "public-key", id: userIdB64 }],
    });
    expect(new Uint8Array(request.challenge as ArrayBuffer)).toEqual(challengeBytes);
    expect(new Uint8Array(request.allowCredentials![0]!.id as ArrayBuffer)).toEqual(userIdBytes);
  });

  it("extracts capabilities via PublicKeyCredential.getClientCapabilities and calls signalUnknownCredential", async () => {
    const signalSpy = vi.fn(async () => undefined);
    vi.stubGlobal(
      "PublicKeyCredential",
      Object.assign(function MockPublicKeyCredential() {}, {
        getClientCapabilities: vi.fn(async () => ({
          conditionalGet: true,
          immediateGet: true,
          userVerifyingPlatformAuthenticator: true,
          signalUnknownCredential: true,
        })),
        signalUnknownCredential: signalSpy,
      }),
    );
    vi.stubGlobal("navigator", { credentials: {} });

    const caps = await getWebAuthnCapabilities();
    expect(caps).toEqual({
      supported: true,
      conditionalGet: true,
      immediateGet: true,
      userVerifyingPlatformAuthenticator: true,
      signalUnknownCredential: true,
    });

    await signalUnknownWebAuthnCredential({ rpId: "relay.example.com", credentialId: "cred-1" });
    expect(signalSpy).toHaveBeenCalledExactlyOnceWith({
      rpId: "relay.example.com",
      credentialId: "cred-1",
    });
  });

  it("serializes registration credential and extracts ES256 publicKeyJwk when getPublicKey is present", async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const spki = await crypto.subtle.exportKey("spki", keyPair.publicKey);
    const rawId = base64UrlToUint8Array("Y3JlZC0x").buffer;

    const fakeRegCredential = {
      id: "Y3JlZC0x",
      rawId,
      type: "public-key",
      authenticatorAttachment: "platform",
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: new Uint8Array([10, 11]).buffer,
        attestationObject: new Uint8Array([12, 13]).buffer,
        getPublicKey: () => spki,
        getPublicKeyAlgorithm: () => -7,
        getTransports: () => ["internal"],
      },
    } as unknown as PublicKeyCredential;

    const serialized = await serializeRegistrationCredential(fakeRegCredential);
    const resp = serialized.response as Record<string, unknown>;
    expect(serialized.id).toBe("Y3JlZC0x");
    expect(resp.transports).toEqual(["internal"]);
    expect((resp.publicKeyJwk as JsonWebKey).kty).toBe("EC");
    expect((resp.publicKeyJwk as JsonWebKey).crv).toBe("P-256");

    const fakeAssertionCredential = {
      id: "Y3JlZC0x",
      rawId,
      type: "public-key",
      authenticatorAttachment: "platform",
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: new Uint8Array([1, 2]).buffer,
        authenticatorData: new Uint8Array([3, 4]).buffer,
        signature: new Uint8Array([5, 6]).buffer,
        userHandle: null,
      },
    } as unknown as PublicKeyCredential;

    const assertion = serializeAssertionCredential(fakeAssertionCredential);
    expect(assertion.id).toBe("Y3JlZC0x");
    expect((assertion.response as Record<string, unknown>).signature).toBe(
      bufferSourceToBase64Url(new Uint8Array([5, 6])),
    );
  });
});
