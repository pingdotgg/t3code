// oxlint-disable effecttsgo/global-timers -- Ceremonies settle inside IPC handlers, outside an Effect runtime.
import type { DesktopPreviewPasskeyRequest, PreviewPasskeyAssertion } from "@t3tools/contracts";
import type { IpcMainInvokeEvent, Session, WebContents, WebFrameMain } from "electron";
import { app, BrowserWindow, dialog, webContents as electronWebContents } from "electron";
import { msg } from "gt-i18n";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { parse } from "tldts";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { m } from "../i18n/messages.ts";
import { PASSKEY_CREATE_CHANNEL, PASSKEY_GET_CHANNEL } from "./GuestProtocol.ts";
import type { PasskeyBackend, PasskeyCeremonyContext } from "./PasskeyBackend.ts";
import { macPasskeyBackend } from "./PasskeyBackendMac.ts";
import type { PasskeyCeremonyResult } from "./PasskeyBridge.ts";

const PasskeyPackageMetadata = Schema.Struct({
  t3codeWebAuthn: Schema.optional(
    Schema.Struct({
      touchIdKeychainAccessGroup: Schema.optional(Schema.String),
      browserPasskeys: Schema.optional(Schema.Boolean),
    }),
  ),
});
const decodePasskeyPackageMetadata = Schema.decodeEffect(
  Schema.fromJsonString(PasskeyPackageMetadata),
);

export class PreviewPasskeysConfigureError extends Schema.TaggedError<PreviewPasskeysConfigureError>()(
  "PreviewPasskeysConfigureError",
  {
    keychainAccessGroup: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to enable Touch ID passkeys for the in-app browser (keychain group ${this.keychainAccessGroup}).`;
  }
}

export class PreviewPasskeys extends Context.Service<
  PreviewPasskeys,
  {
    readonly bridgeEnabled: boolean;
    /** Runs after app ready. */
    readonly configure: Effect.Effect<void>;
    readonly installSessionHandlers: (session: Session) => void;
    readonly attachGuest: (guest: WebContents) => () => void;
    readonly getPasskey: (
      host: BrowserWindow,
      request: DesktopPreviewPasskeyRequest,
    ) => Promise<PreviewPasskeyAssertion | null>;
    readonly cancelPasskey: (id: string) => void;
  }
>()("@t3tools/desktop/preview/Passkeys/PreviewPasskeys") {}

const notAllowed: PasskeyCeremonyResult = { success: false, error: "NotAllowedError" };

const accountLabel = (account: Electron.WebAuthnAccount) =>
  account.displayName && account.name && account.displayName !== account.name
    ? `${account.displayName} (${account.name})`
    : (account.name ?? account.displayName ?? m(msg("Unnamed passkey")));

const ownerWindow = (frame: WebFrameMain | null) => {
  const contents = frame ? electronWebContents.fromFrame(frame) : undefined;
  const owner = contents?.hostWebContents ?? contents;
  return owner ? BrowserWindow.fromWebContents(owner) : null;
};

const chooseAccount = async (details: Electron.SelectWebauthnAccountDetails) => {
  const [onlyAccount] = details.accounts;
  // The Touch ID prompt that follows already asks the user to confirm.
  if (details.accounts.length === 1) return onlyAccount?.credentialId;
  const options: Electron.MessageBoxOptions = {
    type: "none",
    message: m(msg("Choose a passkey")),
    detail: details.relyingPartyId,
    buttons: [...details.accounts.map(accountLabel), m(msg("Cancel"))],
    cancelId: details.accounts.length,
    defaultId: 0,
    noLink: true,
  };
  const parent = ownerWindow(details.frame);
  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return details.accounts[response]?.credentialId;
};

const confirmRemoteSignIn = (
  host: BrowserWindow,
  { origin, environmentId, environmentLabel }: DesktopPreviewPasskeyRequest,
  signal: AbortSignal,
) => {
  const label = environmentLabel
    ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim()
    .slice(0, 60);
  const environment = label ? `${label} (${environmentId.slice(0, 8)})` : environmentId;
  return dialog.showMessageBox(host, {
    type: "warning",
    message: m(msg`Sign in to ${{ origin }} in the remote browser?`),
    detail:
      m(
        msg(
          "Only continue if you trust the remote computer. Anyone who controls that browser can use your signed-in session.",
        ),
      ) + `\n\n${environment}`,
    buttons: [m(msg("Use Passkey")), m(msg("Cancel"))],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    signal,
  });
};

const NATIVE_DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const NATIVE_MAX_TIMEOUT_MS = 60 * 60 * 1000;

// Native ceremonies can remain unsettled; match its deadline clamp with a margin.
const ceremonyDeadline = (timeout: unknown) =>
  (typeof timeout === "number" && timeout > 0
    ? Math.min(timeout, NATIVE_MAX_TIMEOUT_MS)
    : NATIVE_DEFAULT_TIMEOUT_MS) + 5_000;

const withDeadline = (ceremony: Promise<PasskeyCeremonyResult>, milliseconds: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<PasskeyCeremonyResult>((resolve) => {
    timer = setTimeout(() => resolve(notAllowed), milliseconds);
  });
  return Promise.race([ceremony, deadline]).finally(() => clearTimeout(timer));
};

// macOS refuses *.localhost even though Chromium trusts it.
const isTrustworthyOrigin = (origin: string) => {
  if (!URL.canParse(origin)) return false;
  const { protocol, hostname } = new URL(origin);
  return (
    protocol === "https:" ||
    (protocol === "http:" &&
      (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"))
  );
};

const remoteRpId = ({ origin, options }: DesktopPreviewPasskeyRequest) => {
  if (!URL.canParse(origin)) return null;
  const page = new URL(origin);
  if (page.protocol !== "https:" || page.origin !== origin) return null;
  const { domain, hostname } = parse(page.hostname, { allowPrivateDomains: true });
  if (!domain || hostname !== page.hostname || hostname.endsWith(".localhost")) return null;

  // The RP can be a parent of the host, but never above its registrable domain.
  const rpId = options.rpId ?? hostname;
  if (rpId !== hostname && !hostname.endsWith(`.${rpId}`)) return null;
  return rpId === domain || rpId.endsWith(`.${domain}`) ? rpId : null;
};

// Chromium already delegates to Windows Hello.
const backendFor = (platform: NodeJS.Platform): PasskeyBackend | undefined =>
  platform === "darwin" ? macPasskeyBackend : undefined;

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;

  const metadata =
    environment.platform === "darwin" && environment.isPackaged
      ? yield* fileSystem
          .readFileString(environment.path.join(environment.appRoot, "package.json"))
          .pipe(
            Effect.flatMap(decodePasskeyPackageMetadata),
            Effect.map((parsed) => parsed.t3codeWebAuthn),
            Effect.orElseSucceed(() => undefined),
          )
      : undefined;
  const keychainAccessGroup = metadata?.touchIdKeychainAccessGroup;
  const backend = metadata?.browserPasskeys === true ? backendFor(environment.platform) : undefined;
  const bridgeEnabled = backend !== undefined;
  const sessionsWithHandlers = new WeakSet<Session>();
  let remote: { id: string; controller: AbortController } | undefined;

  return PreviewPasskeys.of({
    bridgeEnabled,
    cancelPasskey: (id) => {
      if (remote?.id === id) remote.controller.abort();
    },
    getPasskey: async (host, request) => {
      if (!backend || remote || host.isDestroyed() || !host.isFocused()) return null;
      const rpId = remoteRpId(request);
      if (!rpId) return null;

      const { options, origin } = request;
      const frame = host.webContents.mainFrame;
      const controller = new AbortController();
      remote = { id: request.id, controller };
      const deadline = performance.now() + options.timeout;
      const timer = setTimeout(() => controller.abort(), options.timeout);
      const current = () =>
        !controller.signal.aborted &&
        performance.now() < deadline &&
        !host.isDestroyed() &&
        host.isFocused() &&
        !frame.isDestroyed() &&
        host.webContents.mainFrame === frame;
      try {
        const { response } = await confirmRemoteSignIn(host, request, controller.signal);
        const timeout = Math.floor(deadline - performance.now());
        if (response !== 0 || !current() || timeout <= 0) return null;

        // The native sheet cannot be cancelled from JS. Keep the slot until it settles
        // and discard its answer if control or the originating document changed.
        const result = await withDeadline(
          backend.get(
            {
              challenge: Buffer.from(options.challenge, "base64url"),
              rpId,
              allowCredentials: options.allowCredentials.map((id) => ({
                type: "public-key",
                id: Buffer.from(id, "base64url"),
              })),
              userVerification: "required",
              timeout,
            },
            { origin, nativeWindowHandle: host.getNativeWindowHandle() },
          ),
          ceremonyDeadline(timeout),
        );
        if (!current() || !result.success || !("signature" in result.data)) return null;
        const { credentialId, clientDataJSON, authenticatorData, signature, userHandle } =
          result.data;
        return {
          credentialId,
          clientDataJSON,
          authenticatorData,
          signature,
          userHandle: userHandle || null,
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        remote = undefined;
      }
    },
    configure: Effect.gen(function* () {
      if (keychainAccessGroup === undefined) return;
      yield* Effect.try({
        try: () => app.configureWebAuthn({ touchID: { keychainAccessGroup } }),
        catch: (cause) => new PreviewPasskeysConfigureError({ keychainAccessGroup, cause }),
      }).pipe(Effect.catch((error) => Effect.logWarning(error.message, { cause: error.cause })));
    }).pipe(Effect.withSpan("desktop.previewPasskeys.configure")),
    installSessionHandlers: (session) => {
      if (sessionsWithHandlers.has(session)) return;
      sessionsWithHandlers.add(session);
      session.on("select-webauthn-account", (_event, details, callback) => {
        // The request stays pending until the callback runs, so it must run once.
        void chooseAccount(details).then(
          (credentialId) => callback(credentialId),
          () => callback(),
        );
      });
    },
    attachGuest: (guest) => {
      if (backend === undefined) return () => {};
      let ceremonyPending = false;
      const serve = async (
        event: IpcMainInvokeEvent,
        publicKey: { readonly timeout?: unknown } | undefined,
        ceremony: (context: PasskeyCeremonyContext) => Promise<PasskeyCeremonyResult>,
      ): Promise<PasskeyCeremonyResult> => {
        // Only the guest's main frame runs the bridge preload.
        const frame = event.senderFrame;
        if (!frame || frame !== guest.mainFrame) return notAllowed;
        // The page shares the preload's JS world; read the frame's committed origin before any await/navigation.
        const origin = frame.origin;
        if (!isTrustworthyOrigin(origin) || ceremonyPending || !guest.isFocused()) {
          return notAllowed;
        }
        if (typeof publicKey !== "object" || publicKey === null) {
          return { success: false, error: "TypeError" };
        }
        const host = guest.hostWebContents
          ? BrowserWindow.fromWebContents(guest.hostWebContents)
          : null;
        if (!host || host.isDestroyed()) return notAllowed;

        ceremonyPending = true;
        try {
          const result = await withDeadline(
            ceremony({ origin, nativeWindowHandle: host.getNativeWindowHandle() }),
            ceremonyDeadline(publicKey.timeout),
          );
          // A credential minted for a document that navigated away belongs to nobody.
          const sameDocument =
            !frame.isDestroyed() && frame === guest.mainFrame && frame.origin === origin;
          return sameDocument ? result : notAllowed;
        } catch {
          return notAllowed;
        } finally {
          ceremonyPending = false;
        }
      };
      const detach = () => {
        guest.ipc.removeHandler(PASSKEY_CREATE_CHANNEL);
        guest.ipc.removeHandler(PASSKEY_GET_CHANNEL);
      };
      detach();
      guest.ipc.handle(
        PASSKEY_CREATE_CHANNEL,
        (event, publicKey: PublicKeyCredentialCreationOptions) =>
          serve(event, publicKey, (context) => backend.create(publicKey, context)),
      );
      guest.ipc.handle(PASSKEY_GET_CHANNEL, (event, publicKey: PublicKeyCredentialRequestOptions) =>
        serve(event, publicKey, (context) => backend.get(publicKey, context)),
      );
      return detach;
    },
  });
}).pipe(Effect.withSpan("PreviewPasskeys.make"));

export const layer = Layer.effect(PreviewPasskeys, make);
