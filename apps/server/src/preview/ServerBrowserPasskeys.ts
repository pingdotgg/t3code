// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- CDP events settle outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import {
  PreviewPasskeyAssertion,
  PreviewPasskeyOptions,
  type PreviewPasskeyRequest,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { constVoid } from "effect/Function";
import type { CDPSession } from "playwright-core";

const binding = "__t3PreviewPasskey";
const resolve = "__t3ResolvePasskey";

// This runs in the page's main world. Everything it sends is untrusted, including
// calls made directly to the binding by a page that skips these checks.
const script = `(() => {
  if (window !== window.top || !window.isSecureContext || !window.PublicKeyCredential ||
      location.protocol !== "https:" || window.${resolve}) return;
  let sequence = 0;
  const waiting = new Map();
  Object.defineProperty(window, "${resolve}", { value(seq, result) {
    waiting.get(seq)?.(result);
    waiting.delete(seq);
  }});
  const send = (seq, options) => new Promise(done => {
    waiting.set(seq, done);
    window.${binding}(JSON.stringify({ seq, options }));
  });
  const encode = value => {
    const bytes = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
    return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
  };
  const decode = value => Uint8Array.fromBase64(value, { alphabet: "base64url" }).buffer;
  const nativeAvailable = PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable;
  PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = async function() {
    return await send(++sequence, "available") || nativeAvailable.call(this);
  };
  const nativeCapabilities = PublicKeyCredential.getClientCapabilities;
  if (nativeCapabilities) PublicKeyCredential.getClientCapabilities = async function() {
    const capabilities = await nativeCapabilities.call(this);
    if (!await send(++sequence, "available")) return capabilities;
    return { ...capabilities, passkeyPlatformAuthenticator: true, userVerifyingPlatformAuthenticator: true };
  };
  const nativeGet = CredentialsContainer.prototype.get;
  CredentialsContainer.prototype.get = async function(options) {
    const key = options?.publicKey;
    if (!key || options.mediation === "conditional" || options.mediation === "silent" ||
        key.extensions?.appid || key.extensions?.prf || key.extensions?.largeBlob)
      return nativeGet.call(this, options);
    const { signal } = options;
    signal?.throwIfAborted();
    const seq = ++sequence;
    const abort = () => window.${binding}(JSON.stringify({ seq, options: "abort" }));
    const result = send(seq, {
      challenge: encode(key.challenge),
      allowCredentials: Array.from(key.allowCredentials ?? [], item => encode(item.id)),
      rpId: key.rpId,
      userVerification: key.userVerification ?? "preferred",
      timeout: Math.min(key.timeout || 60000, 120000),
    });
    signal?.addEventListener("abort", abort, { once: true });
    const data = await result.finally(() => signal?.removeEventListener("abort", abort));
    signal?.throwIfAborted();
    if (data === "native") return nativeGet.call(this, options);
    if (!data) throw new DOMException("Passkey sign-in was canceled.", "NotAllowedError");
    const { credentialId: id, clientDataJSON, authenticatorData, signature, userHandle } = data;
    const fields = (prototype, values) => Object.create(prototype,
      Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, enumerable: true }])));
    const response = fields(AuthenticatorAssertionResponse.prototype, {
      clientDataJSON: decode(clientDataJSON), authenticatorData: decode(authenticatorData),
      signature: decode(signature), userHandle: userHandle === null ? null : decode(userHandle)
    });
    return fields(PublicKeyCredential.prototype, {
      id, rawId: decode(id), type: "public-key", response, authenticatorAttachment: null,
      getClientExtensionResults: () => ({}),
      toJSON: () => ({ id, rawId: id, type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON, authenticatorData, signature, userHandle } }),
    });
  };
})();`;

export type PasskeyOutput =
  | {
      readonly _tag: "passkey";
      readonly request: PreviewPasskeyRequest;
      readonly generation: number;
    }
  | { readonly _tag: "passkeyClosed"; readonly id: string };

interface Controller {
  readonly push: (output: PasskeyOutput) => void;
}

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      seq: Schema.Int,
      options: Schema.Unknown,
    }),
  ),
);
const decodeOptions = Schema.decodeUnknownOption(PreviewPasskeyOptions);
const decodeAssertion = Schema.decodeUnknownOption(PreviewPasskeyAssertion);

export function serverBrowserPasskeys(
  cdp: CDPSession,
  controller: () => Controller | undefined,
  generation: () => number,
) {
  let pending: {
    id: string;
    seq: number;
    viewer: Controller;
    finish: (assertion: PreviewPasskeyAssertion | null) => void;
  } | null = null;
  const cancel = () => pending?.finish(null);
  let installation: Promise<void> | undefined;

  const install = async () => {
    let mainFrame = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
    let document: { id: number; uniqueId: string; origin: string } | null = null;
    const clear = () => {
      document = null;
      cancel();
    };
    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (frame.parentId) return;
      clear();
      mainFrame = frame.id;
    });
    cdp.on("Runtime.executionContextsCleared", clear);
    cdp.on("Runtime.executionContextDestroyed", ({ executionContextUniqueId }) => {
      if (executionContextUniqueId === document?.uniqueId) clear();
    });
    cdp.on("Runtime.executionContextCreated", ({ context }) => {
      if (context.auxData?.frameId !== mainFrame || context.auxData.type !== "default") return;
      clear();
      document = context;
    });
    cdp.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
      if (name !== binding || !document || document.id !== executionContextId) return;
      const { origin, uniqueId } = document;
      const parsed = decode(payload);
      if (Option.isNone(parsed)) return;
      const { seq, options: input } = parsed.value;
      // Numeric context ids can be reused across renderer swaps.
      const reply = (result: unknown) => {
        if (document?.uniqueId !== uniqueId) return;
        void cdp
          .send("Runtime.evaluate", {
            uniqueContextId: uniqueId,
            expression: `window.${resolve}(${seq},${JSON.stringify(result)})`,
          })
          .catch(constVoid);
      };
      if (input === "abort") {
        if (pending?.seq === seq) cancel();
        return;
      }
      const viewer = controller();
      if (input === "available") return reply(!!viewer);
      if (!viewer) return reply("native");
      const options = Option.getOrNull(decodeOptions(input));
      if (!options || pending || !origin.startsWith("https://")) return reply(null);
      const id = NodeCrypto.randomUUID();
      const timer = setTimeout(cancel, options.timeout);
      pending = {
        id,
        seq,
        viewer,
        finish(assertion) {
          clearTimeout(timer);
          pending = null;
          viewer.push({ _tag: "passkeyClosed", id });
          reply(assertion);
        },
      };
      viewer.push({ _tag: "passkey", request: { id, origin, options }, generation: generation() });
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Runtime.addBinding", { name: binding });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: script,
      runImmediately: true,
    });
  };

  return {
    install: () => (installation ??= install().catch(constVoid)),
    cancel,
    answer(viewer: Controller, id: unknown, assertion: unknown) {
      if (pending?.viewer !== viewer || pending.id !== id || controller() !== viewer) return;
      pending.finish(Option.getOrNull(decodeAssertion(assertion)));
    },
  };
}
