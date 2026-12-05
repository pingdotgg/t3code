/**
 * Where no authenticator UI exists (headless Chrome, Electron on Linux) a passkey request stays
 * pending for minutes and pages like Google's sign-in wait on it; refuse it as a cancelling user
 * would. Conditional requests stay native. Self-contained: the server ships it as source text.
 */
export function refusePasskeyCeremonies(): void {
  // Typed locally: the server and this package compile without the DOM library.
  interface CeremonyOptions {
    readonly publicKey?: unknown;
    readonly mediation?: string;
    readonly signal?: { readonly aborted: boolean; readonly reason?: unknown } | null;
  }
  type Ceremony = (this: unknown, options?: CeremonyOptions) => Promise<unknown>;
  const page = globalThis as unknown as {
    readonly CredentialsContainer?: { readonly prototype: Record<"create" | "get", Ceremony> };
    readonly PublicKeyCredential?: {
      readonly getClientCapabilities?: () => Promise<Record<string, boolean>>;
    };
    readonly DOMException: new (message: string, name: string) => Error;
  };
  const { CredentialsContainer, PublicKeyCredential, DOMException } = page;
  if (CredentialsContainer === undefined || PublicKeyCredential === undefined) return;
  const define = (target: object, key: string, value: unknown) =>
    Object.defineProperty(target, key, { value, configurable: true, writable: true });
  const refuse = (signal: CeremonyOptions["signal"]) =>
    Promise.reject(
      signal?.aborted
        ? (signal.reason ?? new DOMException("The operation was aborted.", "AbortError"))
        : new DOMException(
            "The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.",
            "NotAllowedError",
          ),
    );
  const container = CredentialsContainer.prototype;
  for (const key of ["create", "get"] as const) {
    const native = container[key];
    define(
      container,
      key,
      {
        // A method, so `this` stays the page's CredentialsContainer for the native call.
        [key](this: unknown, options?: CeremonyOptions) {
          return options?.publicKey && options.mediation !== "conditional"
            ? refuse(options.signal)
            : Reflect.apply(native, this, [options]);
        },
      }[key],
    );
  }

  define(PublicKeyCredential, "isUserVerifyingPlatformAuthenticatorAvailable", async () => false);
  define(PublicKeyCredential, "isConditionalMediationAvailable", async () => false);
  const nativeCapabilities = PublicKeyCredential.getClientCapabilities;
  if (typeof nativeCapabilities === "function") {
    define(PublicKeyCredential, "getClientCapabilities", async () => ({
      ...(await Reflect.apply(nativeCapabilities, PublicKeyCredential, [])),
      conditionalCreate: false,
      conditionalGet: false,
      hybridTransport: false,
      passkeyPlatformAuthenticator: false,
      userVerifyingPlatformAuthenticator: false,
    }));
  }
}

/** The same, as a script for `addInitScript` and `Page.addScriptToEvaluateOnNewDocument`. */
export const previewPasskeysUnavailableScript = `(${refusePasskeyCeremonies.toString()})();`;
