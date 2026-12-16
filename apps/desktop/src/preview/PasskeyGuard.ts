/**
 * Electron sends a conditional passkey request straight to a security key, where Chrome waits for
 * the person to pick a passkey from autofill. Hold such requests until aborted. Runs from its own
 * source text in the page, so it can use nothing outside itself.
 */
export function installPasskeyGuard() {
  if (typeof CredentialsContainer === "undefined" || typeof PublicKeyCredential === "undefined") {
    return;
  }
  const container = CredentialsContainer.prototype;
  const nativeCreate = container.create;
  const nativeGet = container.get;
  const define = (target: object, key: string, value: unknown) =>
    Object.defineProperty(target, key, { value, configurable: true, writable: true });
  const held = (signal: AbortSignal | undefined) =>
    new Promise<never>((_resolve, reject) => {
      const abort = () =>
        reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  const isConditionalPasskey = (
    options: (CredentialRequestOptions | CredentialCreationOptions) | undefined,
  ) =>
    options?.publicKey !== undefined &&
    (options as { readonly mediation?: string }).mediation === "conditional";

  define(
    container,
    "get",
    function get(this: CredentialsContainer, options?: CredentialRequestOptions) {
      return isConditionalPasskey(options)
        ? held(options?.signal ?? undefined)
        : Reflect.apply(nativeGet, this, [options]);
    },
  );
  define(
    container,
    "create",
    function create(this: CredentialsContainer, options?: CredentialCreationOptions) {
      return isConditionalPasskey(options)
        ? held(options?.signal ?? undefined)
        : Reflect.apply(nativeCreate, this, [options]);
    },
  );
  define(PublicKeyCredential, "isConditionalMediationAvailable", async () => false);
  const nativeCapabilities = PublicKeyCredential.getClientCapabilities;
  if (typeof nativeCapabilities === "function") {
    define(PublicKeyCredential, "getClientCapabilities", async () => ({
      ...(await Reflect.apply(nativeCapabilities, PublicKeyCredential, [])),
      conditionalCreate: false,
      conditionalGet: false,
    }));
  }
}
