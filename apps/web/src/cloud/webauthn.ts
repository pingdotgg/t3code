export interface WebAuthnCapabilities {
  readonly supported: boolean;
  readonly conditionalGet: boolean;
  readonly immediateGet: boolean;
  readonly userVerifyingPlatformAuthenticator: boolean;
  readonly signalUnknownCredential: boolean;
}

interface PublicKeyCredentialExtendedConstructor {
  getClientCapabilities?: () => Promise<Record<string, boolean>>;
  isConditionalMediationAvailable?: () => Promise<boolean>;
  isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
  parseCreationOptionsFromJSON?: (
    options: Record<string, unknown>,
  ) => PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON?: (
    options: Record<string, unknown>,
  ) => PublicKeyCredentialRequestOptions;
  signalUnknownCredential?: (options: {
    readonly rpId: string;
    readonly credentialId: string;
  }) => Promise<void>;
}

export function base64UrlToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const remainder = padded.length % 4;
  const normalized = remainder === 0 ? padded : padded + "=".repeat(4 - remainder);
  const binary = globalThis.atob(normalized);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bufferSourceToBase64Url(input: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return globalThis.btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function getExtendedPublicKeyCredential(): PublicKeyCredentialExtendedConstructor | null {
  if (typeof PublicKeyCredential !== "function") return null;
  return PublicKeyCredential as unknown as PublicKeyCredentialExtendedConstructor;
}

export async function getWebAuthnCapabilities(): Promise<WebAuthnCapabilities> {
  const ctor = getExtendedPublicKeyCredential();
  if (!ctor || typeof navigator === "undefined" || !navigator.credentials) {
    return {
      supported: false,
      conditionalGet: false,
      immediateGet: false,
      userVerifyingPlatformAuthenticator: false,
      signalUnknownCredential: false,
    };
  }

  if (typeof ctor.getClientCapabilities === "function") {
    try {
      const caps = await ctor.getClientCapabilities();
      return {
        supported: true,
        conditionalGet: Boolean(caps.conditionalGet),
        immediateGet: Boolean(caps.immediateGet),
        userVerifyingPlatformAuthenticator: Boolean(
          caps.userVerifyingPlatformAuthenticator ?? caps.passkeyPlatformAuthenticator,
        ),
        signalUnknownCredential:
          Boolean(caps.signalUnknownCredential) ||
          typeof ctor.signalUnknownCredential === "function",
      };
    } catch {
      // Fall through to legacy feature detection.
    }
  }

  const [conditionalGet, userVerifyingPlatformAuthenticator] = await Promise.all([
    typeof ctor.isConditionalMediationAvailable === "function"
      ? ctor.isConditionalMediationAvailable().catch(() => false)
      : Promise.resolve(false),
    typeof ctor.isUserVerifyingPlatformAuthenticatorAvailable === "function"
      ? ctor.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false)
      : Promise.resolve(false),
  ]);

  return {
    supported: true,
    conditionalGet,
    immediateGet: false,
    userVerifyingPlatformAuthenticator,
    signalUnknownCredential: typeof ctor.signalUnknownCredential === "function",
  };
}

export function parseCreationOptions(
  raw: Record<string, unknown>,
): PublicKeyCredentialCreationOptions {
  const ctor = getExtendedPublicKeyCredential();
  if (typeof ctor?.parseCreationOptionsFromJSON === "function") {
    return ctor.parseCreationOptionsFromJSON(raw);
  }
  const user = raw.user as Record<string, unknown>;
  const excludeCredentials = Array.isArray(raw.excludeCredentials)
    ? raw.excludeCredentials.map((item): PublicKeyCredentialDescriptor => {
        const entry = item as Record<string, unknown>;
        return {
          type: (entry.type as PublicKeyCredentialType | undefined) ?? "public-key",
          id: base64UrlToUint8Array(String(entry.id)),
          ...(Array.isArray(entry.transports)
            ? { transports: entry.transports as AuthenticatorTransport[] }
            : {}),
        };
      })
    : undefined;

  return {
    ...(raw as unknown as PublicKeyCredentialCreationOptions),
    challenge: base64UrlToUint8Array(String(raw.challenge)),
    user: {
      ...(user as unknown as PublicKeyCredentialUserEntity),
      id: base64UrlToUint8Array(String(user.id)),
    },
    ...(excludeCredentials ? { excludeCredentials } : {}),
  };
}

export function parseRequestOptions(
  raw: Record<string, unknown>,
): PublicKeyCredentialRequestOptions {
  const ctor = getExtendedPublicKeyCredential();
  if (typeof ctor?.parseRequestOptionsFromJSON === "function") {
    return ctor.parseRequestOptionsFromJSON(raw);
  }
  const allowCredentials = Array.isArray(raw.allowCredentials)
    ? raw.allowCredentials.map((item): PublicKeyCredentialDescriptor => {
        const entry = item as Record<string, unknown>;
        return {
          type: (entry.type as PublicKeyCredentialType | undefined) ?? "public-key",
          id: base64UrlToUint8Array(String(entry.id)),
          ...(Array.isArray(entry.transports)
            ? { transports: entry.transports as AuthenticatorTransport[] }
            : {}),
        };
      })
    : undefined;

  return {
    ...(raw as unknown as PublicKeyCredentialRequestOptions),
    challenge: base64UrlToUint8Array(String(raw.challenge)),
    ...(allowCredentials ? { allowCredentials } : {}),
  };
}

export async function serializeRegistrationCredential(
  credential: PublicKeyCredential,
): Promise<Record<string, unknown>> {
  const response = credential.response as AuthenticatorAttestationResponse;
  const baseJson: Record<string, unknown> =
    typeof credential.toJSON === "function"
      ? (credential.toJSON() as unknown as Record<string, unknown>)
      : {
          id: credential.id,
          rawId: bufferSourceToBase64Url(credential.rawId),
          type: credential.type,
          authenticatorAttachment: credential.authenticatorAttachment,
          clientExtensionResults: credential.getClientExtensionResults(),
          response: {
            clientDataJSON: bufferSourceToBase64Url(response.clientDataJSON),
            attestationObject: bufferSourceToBase64Url(response.attestationObject),
            transports:
              typeof response.getTransports === "function" ? response.getTransports() : [],
          },
        };

  const baseResp =
    typeof baseJson.response === "object" && baseJson.response !== null
      ? ({ ...(baseJson.response as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  if (typeof response.getPublicKey === "function") {
    const spki = response.getPublicKey();
    const alg =
      typeof response.getPublicKeyAlgorithm === "function" ? response.getPublicKeyAlgorithm() : -7;
    if (spki && alg === -7 && typeof crypto !== "undefined" && crypto.subtle) {
      try {
        const cryptoKey = await crypto.subtle.importKey(
          "spki",
          spki,
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["verify"],
        );
        baseResp.publicKeyJwk = await crypto.subtle.exportKey("jwk", cryptoKey);
      } catch {
        // Ignore if browser cannot import SPKI; server verifier may parse attestationObject directly.
      }
    }
  }

  return {
    ...baseJson,
    response: baseResp,
  };
}

export function serializeAssertionCredential(
  credential: PublicKeyCredential,
): Record<string, unknown> {
  if (typeof credential.toJSON === "function") {
    return credential.toJSON() as unknown as Record<string, unknown>;
  }
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: bufferSourceToBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: bufferSourceToBase64Url(response.clientDataJSON),
      authenticatorData: bufferSourceToBase64Url(response.authenticatorData),
      signature: bufferSourceToBase64Url(response.signature),
      ...(response.userHandle ? { userHandle: bufferSourceToBase64Url(response.userHandle) } : {}),
    },
  };
}

export async function signalUnknownWebAuthnCredential(input: {
  readonly rpId: string;
  readonly credentialId: string;
}): Promise<void> {
  const ctor = getExtendedPublicKeyCredential();
  if (typeof ctor?.signalUnknownCredential !== "function") return;
  try {
    await ctor.signalUnknownCredential(input);
  } catch {
    // Ignore unsupported Signal API failures.
  }
}

export async function getAssertionCredential(input: {
  readonly publicKey: PublicKeyCredentialRequestOptions;
  readonly mediation?: CredentialMediationRequirement;
  readonly uiMode?: "immediate";
  readonly signal?: AbortSignal;
}): Promise<PublicKeyCredential | null> {
  if (typeof navigator === "undefined" || !navigator.credentials) {
    throw new Error("WebAuthn is unavailable in this environment.");
  }
  const options: CredentialRequestOptions & { uiMode?: "immediate" } = {
    publicKey: input.publicKey,
    ...(input.mediation ? { mediation: input.mediation } : {}),
    ...(input.uiMode ? { uiMode: input.uiMode } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  };
  const cred = await navigator.credentials.get(options);
  return cred instanceof PublicKeyCredential ? cred : null;
}

export async function createRegistrationCredential(input: {
  readonly publicKey: PublicKeyCredentialCreationOptions;
  readonly signal?: AbortSignal;
}): Promise<PublicKeyCredential | null> {
  if (typeof navigator === "undefined" || !navigator.credentials) {
    throw new Error("WebAuthn is unavailable in this environment.");
  }
  const cred = await navigator.credentials.create({
    publicKey: input.publicKey,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return cred instanceof PublicKeyCredential ? cred : null;
}

export function isWebAuthnFallbackError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "NotAllowedError" ||
    error.name === "AbortError" ||
    error.name === "NotSupportedError" ||
    error.name === "SecurityError"
  );
}
