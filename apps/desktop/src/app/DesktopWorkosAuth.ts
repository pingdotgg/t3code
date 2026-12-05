import * as Electron from "electron";
import {
  toRendererAuthPayload,
  type AuthResult,
  type TokenStorage,
} from "@workos/authkit-electron";
import {
  IPC_CHANNELS,
  broadcastAuthChange,
  broadcastAuthError,
  createCeremony,
  createPublicWorkOS,
  createSessionManager,
  parseCallback,
  registerIpcHandlers,
  toAuthKitConfig,
  type BrowserWindowsLike,
  type IpcMainLike,
  type SafeStorageLike,
  type SessionManager,
  type ShellLike,
} from "@workos/authkit-electron/internals";
import {
  AuthKitCore,
  AuthOperations,
  TokenValidationError,
  sessionEncryption,
} from "@workos/authkit-session";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { createDesktopWorkosStorage } from "./DesktopWorkosStorage.ts";

declare const __WRAPPER_BUILD_WORKOS_CLIENT_ID__: string | undefined;

export const WORKOS_CALLBACK_HOST = "auth";
export const WORKOS_CALLBACK_PATH = "/callback";

export function getWorkosRedirectUri(isDevelopment: boolean): string {
  return `${ElectronProtocol.getDesktopScheme(isDevelopment)}://${WORKOS_CALLBACK_HOST}${WORKOS_CALLBACK_PATH}`;
}

export function isWorkosCallbackUrl(url: string, isDevelopment: boolean): boolean {
  try {
    const parsed = new URL(url);
    const expectedProtocol = `${ElectronProtocol.getDesktopScheme(isDevelopment)}:`;
    return (
      parsed.protocol === expectedProtocol &&
      parsed.host === WORKOS_CALLBACK_HOST &&
      parsed.pathname === WORKOS_CALLBACK_PATH
    );
  } catch {
    return false;
  }
}

function sanitizeCallbackCode(value: string): string {
  const normalized = value.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
  return normalized.length > 0 ? normalized : "OAUTH_ERROR";
}

export function isPermanentAuthRejection(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof TokenValidationError) {
      return true;
    }
    if (typeof current === "object") {
      const record = current as Record<string, unknown>;
      const status =
        typeof record.status === "number"
          ? record.status
          : typeof record.statusCode === "number"
            ? record.statusCode
            : undefined;
      if (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
      ) {
        return true;
      }
      const code =
        typeof record.code === "string"
          ? record.code
          : typeof record.error === "string"
            ? record.error
            : undefined;
      if (code === "invalid_grant" || code === "invalid_token" || code === "unauthorized") {
        return true;
      }
      current = record.cause;
      continue;
    }
    break;
  }
  return false;
}

function readCachedAuthResult(
  storage: Pick<TokenStorage, "getSession">,
  parseTokenClaims: Pick<AuthKitCore, "parseTokenClaims">["parseTokenClaims"],
): AuthResult | null {
  const cached = storage.getSession();
  if (!cached) {
    return null;
  }
  try {
    const claims = parseTokenClaims(cached.accessToken);
    return {
      user: cached.user,
      sessionId: claims.sid,
      accessToken: cached.accessToken,
      refreshToken: cached.refreshToken,
      claims,
      ...(cached.impersonator ? { impersonator: cached.impersonator } : {}),
      ...(claims.org_id ? { organizationId: claims.org_id } : {}),
      ...(claims.role ? { role: claims.role } : {}),
      ...(claims.roles ? { roles: claims.roles } : {}),
      ...(claims.permissions ? { permissions: claims.permissions } : {}),
      ...(claims.entitlements ? { entitlements: claims.entitlements } : {}),
      ...(claims.feature_flags ? { featureFlags: claims.feature_flags } : {}),
    };
  } catch {
    return null;
  }
}

export function resolveWorkosClientId(
  env: Readonly<Record<string, string | undefined>>,
  isPackaged = false,
  buildClientId: string | undefined = typeof __WRAPPER_BUILD_WORKOS_CLIENT_ID__ === "undefined"
    ? undefined
    : __WRAPPER_BUILD_WORKOS_CLIENT_ID__,
): string | undefined {
  const runtimeOverride = env.WRAPPER_WORKOS_CLIENT_ID;
  const candidates = isPackaged
    ? [buildClientId, runtimeOverride]
    : [runtimeOverride, buildClientId];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

/**
 * Allows already-signed-in users to keep opening local workspaces while offline
 * and guards against an in-flight token refresh restoring a session after sign-out.
 * If WorkOS rejected the token (`TokenValidationError`), `@workos/authkit-electron` already
 * cleared `storage`, so `storage.getSession()` is null and the user stays signed out.
 */
export function withOfflineCachedSession(
  manager: SessionManager,
  storage: Pick<TokenStorage, "getSession" | "clearSession">,
  parseTokenClaims: Pick<AuthKitCore, "parseTokenClaims">["parseTokenClaims"],
): SessionManager {
  let sessionEpoch = 0;
  let lastTransitionWasSignOut = false;

  const handleStaleRead = (): AuthResult => {
    if (lastTransitionWasSignOut) {
      storage.clearSession();
      return { user: null };
    }
    return readCachedAuthResult(storage, parseTokenClaims) ?? { user: null };
  };

  return {
    ...manager,
    async getUser(): Promise<AuthResult> {
      const startEpoch = sessionEpoch;
      try {
        const live = await manager.getUser();
        if (sessionEpoch !== startEpoch) {
          return handleStaleRead();
        }
        if (live.user !== null) {
          return live;
        }
        return readCachedAuthResult(storage, parseTokenClaims) ?? live;
      } catch (error) {
        if (sessionEpoch !== startEpoch) {
          return handleStaleRead();
        }
        if (isPermanentAuthRejection(error)) {
          storage.clearSession();
          return { user: null };
        }
        const cached = readCachedAuthResult(storage, parseTokenClaims);
        if (cached) {
          return cached;
        }
        throw error;
      }
    },
    async getAccessToken(): Promise<string | null> {
      const startEpoch = sessionEpoch;
      const token = await manager.getAccessToken();
      if (sessionEpoch !== startEpoch) {
        if (lastTransitionWasSignOut) {
          storage.clearSession();
          return null;
        }
        return storage.getSession()?.accessToken ?? null;
      }
      return token;
    },
    async signOut(opts?: { returnTo?: string }): Promise<{ logoutUrl: string }> {
      sessionEpoch += 1;
      lastTransitionWasSignOut = true;
      const result = await manager.signOut(opts);
      if (lastTransitionWasSignOut) {
        storage.clearSession();
      }
      return result;
    },
    async completeCallback(code: string, state?: string): Promise<AuthResult> {
      sessionEpoch += 1;
      lastTransitionWasSignOut = false;
      return await manager.completeCallback(code, state);
    },
  };
}

export class DesktopWorkosAuthInitializationError extends Schema.TaggedError<DesktopWorkosAuthInitializationError>()(
  "DesktopWorkosAuthInitializationError",
  {
    stateDir: Schema.String,
    isDevelopment: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to initialize WorkOS desktop auth for state directory "${this.stateDir}" (development: ${this.isDevelopment}).`;
  }
}

class DesktopWorkosCallbackError extends Schema.TaggedError<DesktopWorkosCallbackError>()(
  "DesktopWorkosCallbackError",
  {
    code: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `WorkOS OAuth callback completion failed (${this.code}).`;
  }
}

export class DesktopWorkosAuth extends Context.Service<
  DesktopWorkosAuth,
  {
    readonly isConfigured: boolean;
    readonly handleCallbackUrl: (url: string) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/app/DesktopWorkosAuth") {}

export interface DesktopWorkosAuthRuntimeDeps {
  readonly ipcMain?: IpcMainLike;
  readonly browserWindow?: BrowserWindowsLike;
  readonly safeStorage?: SafeStorageLike;
  readonly shell?: ShellLike;
  readonly buildClientId?: string;
}

function registerUnconfiguredIpcHandlers(ipcMain: IpcMainLike): () => void {
  const notConfigured = {
    ok: false as const,
    error: {
      code: "NOT_CONFIGURED",
      message: "WorkOS sign-in is not configured in this build.",
    },
  };
  ipcMain.handle(IPC_CHANNELS.getUser, async () => ({ ok: true as const, data: { user: null } }));
  ipcMain.handle(IPC_CHANNELS.getAccessToken, async () => ({ ok: true as const, data: null }));
  ipcMain.handle(IPC_CHANNELS.signIn, async () => notConfigured);
  ipcMain.handle(IPC_CHANNELS.signOut, async () => notConfigured);
  ipcMain.handle(IPC_CHANNELS.switchToOrganization, async () => notConfigured);

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.getUser);
    ipcMain.removeHandler(IPC_CHANNELS.getAccessToken);
    ipcMain.removeHandler(IPC_CHANNELS.signIn);
    ipcMain.removeHandler(IPC_CHANNELS.signOut);
    ipcMain.removeHandler(IPC_CHANNELS.switchToOrganization);
  };
}

function createCallbackHandler(input: {
  readonly isDevelopment: boolean;
  readonly sessionManager: SessionManager;
  readonly broadcast: (payload: ReturnType<typeof toRendererAuthPayload>) => void;
  readonly broadcastError: (error: { code: string; message: string }) => void;
}): (url: string) => Effect.Effect<boolean> {
  return Effect.fn("desktop.workosAuth.handleCallbackUrl")(function* (url: string) {
    if (!isWorkosCallbackUrl(url, input.isDevelopment)) {
      return false;
    }

    const parsed = parseCallback(url);

    if (parsed.error) {
      const code = sanitizeCallbackCode(parsed.error);
      yield* Effect.logWarning("WorkOS OAuth callback returned an error", { code });
      input.broadcastError({
        code,
        message: "Sign-in could not be completed. Try again.",
      });
      return true;
    }

    if (!parsed.code) {
      yield* Effect.logWarning("WorkOS OAuth callback missing authorization code");
      input.broadcastError({
        code: "INVALID_CALLBACK",
        message: "Sign-in callback was incomplete. Try again.",
      });
      return true;
    }

    const code = parsed.code;
    yield* Effect.tryPromise({
      try: () => input.sessionManager.completeCallback(code, parsed.state),
      catch: (cause) =>
        new DesktopWorkosCallbackError({
          code: cause instanceof Error ? sanitizeCallbackCode(cause.name) : "CallbackError",
          cause,
        }),
    }).pipe(
      Effect.tap((auth) =>
        Effect.sync(() => {
          input.broadcast(toRendererAuthPayload(auth));
        }),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("WorkOS OAuth callback completion failed", {
            code: error.code,
            cause: error.cause,
          });
          input.broadcastError({
            code: error.code,
            message: "Could not complete sign-in. Try again.",
          });
        }),
      ),
    );

    return true;
  });
}

/** @public */
export const make = Effect.fn("desktop.workosAuth.make")(function* (
  deps: DesktopWorkosAuthRuntimeDeps = {},
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const env = yield* HostProcess.Environment;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const ipcMain: IpcMainLike = deps.ipcMain ?? Electron.ipcMain;
  const browserWindow: BrowserWindowsLike = deps.browserWindow ?? Electron.BrowserWindow;
  const safeStorage: SafeStorageLike = deps.safeStorage ?? Electron.safeStorage;
  const shell: ShellLike = deps.shell ?? Electron.shell;

  const clientId = resolveWorkosClientId(env, environment.isPackaged, deps.buildClientId);
  if (!clientId) {
    yield* Effect.acquireRelease(
      Effect.sync(() => registerUnconfiguredIpcHandlers(ipcMain)),
      (cleanup) => Effect.sync(cleanup),
    );
    return DesktopWorkosAuth.of({
      isConfigured: false,
      handleCallbackUrl: Effect.fn("desktop.workosAuth.unconfiguredCallback")(() =>
        Effect.succeed(false),
      ),
    });
  }

  const redirectUri = getWorkosRedirectUri(environment.isDevelopment);
  const tokenDirectory = path.resolve(environment.stateDir, "workos");

  const initialized = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const storage = createDesktopWorkosStorage({
          tokenDirectory,
          safeStorage,
        });
        const config = { clientId, redirectUri, storage };
        const authKitConfig = toAuthKitConfig(config, () => storage.getOrCreateCookiePassword());
        const client = createPublicWorkOS(clientId);
        const core = new AuthKitCore(authKitConfig, client, sessionEncryption);
        const originalValidateAndRefresh = core.validateAndRefresh.bind(core);
        core.validateAndRefresh = async (...args) => {
          try {
            return await originalValidateAndRefresh(...args);
          } catch (error) {
            // WorkOS 4xx rejections (e.g., revoked refresh token / invalid_grant) must clear
            // local storage so revoked sessions cannot remain signed in via offline cache.
            if (isPermanentAuthRejection(error)) {
              storage.clearSession();
            }
            throw error;
          }
        };
        const operations = new AuthOperations(core, client, authKitConfig, sessionEncryption);
        const ceremony = createCeremony(config, { shell });
        const baseManager = createSessionManager({
          core,
          operations,
          storage,
          client,
          clientId,
          ceremony,
        });
        const manager = withOfflineCachedSession(baseManager, storage, (token) =>
          core.parseTokenClaims(token),
        );
        const emitAuthChange = (payload: ReturnType<typeof toRendererAuthPayload>) =>
          broadcastAuthChange(payload, { browserWindow });
        const emitAuthError = (error: { code: string; message: string }) =>
          broadcastAuthError(error, { browserWindow });
        const removeIpcHandlers = registerIpcHandlers(manager, {
          ipcMain,
          broadcast: emitAuthChange,
          broadcastError: emitAuthError,
        });
        const handleCallback = createCallbackHandler({
          isDevelopment: environment.isDevelopment,
          sessionManager: manager,
          broadcast: emitAuthChange,
          broadcastError: emitAuthError,
        });
        const removeCeremonyCallback = ceremony.onCallback((callbackUrl) => {
          void runPromise(
            handleCallback(callbackUrl).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("WorkOS ceremony callback failed", cause),
              ),
            ),
          );
        });

        return {
          isConfigured: true as const,
          handleCallbackUrl: handleCallback,
          cleanup: () => {
            removeIpcHandlers();
            removeCeremonyCallback();
          },
        };
      },
      catch: (cause) =>
        new DesktopWorkosAuthInitializationError({
          stateDir: environment.stateDir,
          isDevelopment: environment.isDevelopment,
          cause,
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(
            "WorkOS desktop auth failed to initialize; continuing in local-only mode",
            { message: error.message, cause: error.cause },
          );
          const cleanup = registerUnconfiguredIpcHandlers(ipcMain);
          return {
            isConfigured: false as const,
            handleCallbackUrl: Effect.fn("desktop.workosAuth.fallbackCallback")(() =>
              Effect.succeed(false),
            ),
            cleanup,
          };
        }),
      ),
    ),
    (runtime) => Effect.sync(() => runtime.cleanup()),
  );

  return DesktopWorkosAuth.of({
    isConfigured: initialized.isConfigured,
    handleCallbackUrl: initialized.handleCallbackUrl,
  });
});

export const layer = Layer.effect(DesktopWorkosAuth, make());

export const layerWithDeps = (deps: DesktopWorkosAuthRuntimeDeps) =>
  Layer.effect(DesktopWorkosAuth, make(deps));
