import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, removeHandler: () => {} },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => {} },
}));

import { IPC_CHANNELS, type IpcMainLike } from "@workos/authkit-electron/internals";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWorkosAuth from "./DesktopWorkosAuth.ts";

function makeFakeIpcMain() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain: IpcMainLike = {
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
  };
  return { ipcMain, handlers };
}

describe("DesktopWorkosAuth", () => {
  it("matches only Wrapper auth callback URLs for the matching environment", () => {
    assert.isTrue(
      DesktopWorkosAuth.isWorkosCallbackUrl(
        "wrapper://auth/callback?code=abc&state=xyz",
        false,
      ),
    );
    assert.isTrue(
      DesktopWorkosAuth.isWorkosCallbackUrl(
        "wrapper-dev://auth/callback?code=abc&state=xyz",
        true,
      ),
    );
    assert.isFalse(
      DesktopWorkosAuth.isWorkosCallbackUrl("wrapper-dev://auth/callback?code=abc", false),
    );
    assert.isFalse(DesktopWorkosAuth.isWorkosCallbackUrl("wrapper://app/settings", false));
    assert.isFalse(DesktopWorkosAuth.isWorkosCallbackUrl("wrapper://pair?token=1", false));
    assert.isFalse(DesktopWorkosAuth.isWorkosCallbackUrl("not-a-url", true));
  });

  it("resolves client ID safely without reading unrelated WORKOS_CLIENT_ID env vars", () => {
    assert.equal(
      DesktopWorkosAuth.resolveWorkosClientId(
        { WRAPPER_WORKOS_CLIENT_ID: "client_env", WORKOS_CLIENT_ID: "client_other_project" },
        false,
        "client_build",
      ),
      "client_env",
    );
    assert.equal(
      DesktopWorkosAuth.resolveWorkosClientId(
        { WORKOS_CLIENT_ID: "client_other_project", VITE_WORKOS_CLIENT_ID: "client_other_vite" },
        false,
        "client_build",
      ),
      "client_build",
    );
    assert.equal(
      DesktopWorkosAuth.resolveWorkosClientId(
        { WRAPPER_WORKOS_CLIENT_ID: "client_env" },
        true,
        "client_build",
      ),
      "client_build",
    );
    assert.isUndefined(DesktopWorkosAuth.resolveWorkosClientId({}, false, "   "));
  });

  it("keeps cached user signed in on offline null or rejection, stays signed out when cleared, and blocks sign-out races", async () => {
    let cachedSession: {
      accessToken: string;
      refreshToken: string;
      user: { id: string; email: string };
    } | null = {
      accessToken: "cached_access",
      refreshToken: "cached_refresh",
      user: { id: "user_1", email: "andres@wrapper.run" },
    };
    let getUserImpl: () => Promise<{ user: { id: string; email: string } | null }> = async () => ({
      user: null,
    });
    const baseManager = {
      getUser: () => getUserImpl(),
      getAccessToken: async () => null,
      signOut: async () => ({ logoutUrl: "" }),
      switchToOrganization: async () => ({ user: null }),
      beginSignIn: async () => {},
      completeCallback: async () => ({ user: null }),
    };
    const wrapped = DesktopWorkosAuth.withOfflineCachedSession(
      baseManager as never,
      {
        getSession: () => cachedSession as never,
        clearSession: () => {
          cachedSession = null;
        },
      },
      () => ({ sid: "sess_1", sub: "user_1" }) as never,
    );

    const offlineNullResult = await wrapped.getUser();
    assert.equal(offlineNullResult.user?.id, "user_1");
    assert.isNull(await wrapped.getAccessToken());

    getUserImpl = async () => {
      throw new Error("ENOTFOUND api.workos.com");
    };
    const offlineErrorResult = await wrapped.getUser();
    assert.equal(offlineErrorResult.user?.id, "user_1");

    // Permanent 4xx auth rejection (e.g. revoked refresh token) must clear local session.
    getUserImpl = async () => {
      const cause = Object.assign(new Error("invalid_grant"), { status: 400, code: "invalid_grant" });
      throw new Error("Token refresh failed", { cause });
    };
    const revokedResult = await wrapped.getUser();
    assert.isNull(revokedResult.user);
    assert.isNull(cachedSession);

    // Restore session and verify in-flight refresh completing after signOut cannot re-authenticate.
    cachedSession = {
      accessToken: "cached_access",
      refreshToken: "cached_refresh",
      user: { id: "user_1", email: "andres@wrapper.run" },
    };
    let resolveInFlight!: (value: { user: { id: string; email: string } | null }) => void;
    getUserImpl = () =>
      new Promise((resolve) => {
        resolveInFlight = resolve;
      });
    const inFlightGetUser = wrapped.getUser();
    await wrapped.signOut();
    resolveInFlight({ user: { id: "user_1", email: "andres@wrapper.run" } });
    const afterSignOut = await inFlightGetUser;
    assert.isNull(afterSignOut.user);

    cachedSession = null;
    getUserImpl = async () => ({ user: null });
    const clearedResult = await wrapped.getUser();
    assert.isNull(clearedResult.user);
  });

  it.effect("registers safe unconfigured IPC handlers when no WorkOS client ID is set", () =>
    Effect.gen(function* () {
      const { ipcMain, handlers } = makeFakeIpcMain();
      const environment = DesktopEnvironment.DesktopEnvironment.of({
        stateDir: "/tmp/wrapper-test-unconfigured",
        isDevelopment: true,
        platform: "darwin",
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopWorkosAuth.layerWithDeps({
        ipcMain,
        buildClientId: "",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodePathLayer.layerPosix,
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* DesktopWorkosAuth.DesktopWorkosAuth;
          assert.isFalse(auth.isConfigured);
          assert.isFalse(yield* auth.handleCallbackUrl("wrapper-dev://auth/callback?code=1"));

          const getUser = handlers.get(IPC_CHANNELS.getUser);
          const getAccessToken = handlers.get(IPC_CHANNELS.getAccessToken);
          const signIn = handlers.get(IPC_CHANNELS.signIn);
          const signOut = handlers.get(IPC_CHANNELS.signOut);
          const switchToOrganization = handlers.get(IPC_CHANNELS.switchToOrganization);
          assert.isDefined(getUser);
          assert.isDefined(getAccessToken);
          assert.isDefined(signIn);
          assert.isDefined(signOut);
          assert.isDefined(switchToOrganization);

          assert.deepEqual(yield* Effect.promise(async () => getUser!()), {
            ok: true,
            data: { user: null },
          });
          assert.deepEqual(yield* Effect.promise(async () => getAccessToken!()), {
            ok: true,
            data: null,
          });
          for (const mutator of [signIn!, signOut!, switchToOrganization!]) {
            assert.deepEqual(yield* Effect.promise(async () => mutator()), {
              ok: false,
              error: {
                code: "NOT_CONFIGURED",
                message: "WorkOS sign-in is not configured in this build.",
              },
            });
          }
        }).pipe(Effect.provide(layer)),
      ).pipe(Effect.provideService(HostProcess.Environment, {}));

      assert.equal(handlers.size, 0);
    }),
  );
});
