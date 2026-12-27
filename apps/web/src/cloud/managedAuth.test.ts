import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { runtime } from "../lib/runtime";
import {
  activateManagedRelayAuthentication,
  attachManagedRelayAccount,
  deactivateManagedRelayAuthentication,
  switchActiveOrganization,
} from "./managedAuth";

vi.mock("../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(),
  },
}));

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

afterEach(() => {
  deactivateManagedRelayAuthentication();
  vi.unstubAllGlobals();
});

describe("managed relay authentication", () => {
  it("clears all token access synchronously before account cleanup can fail", async () => {
    activateManagedRelayAuthentication("account-1", async () => "account-1-token");
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");
    const token = await Effect.fromNullishOr(appAtomRegistry.get(managedRelaySessionAtom)).pipe(
      Effect.flatMap((session) => session.readClerkToken()),
      Effect.runPromise,
    );
    expect(token).toBe("account-1-token");

    deactivateManagedRelayAuthentication();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    await cleanup;
  });

  it("starts a new relay session once the switched organization's old tokens are gone", async () => {
    const cloudAuth = {
      getSession: async () => ({ user: { id: "account-1", name: "", email: "", image: null } }),
      getJwt: async () => "token",
      onSessionChanged: () => () => {},
    };
    vi.stubGlobal("window", Object.assign(new EventTarget(), { desktopBridge: { cloudAuth } }));
    const session = () => appAtomRegistry.get(managedRelaySessionAtom);
    const detach = attachManagedRelayAccount();
    await vi.waitUntil(() => session() !== null);
    const before = session();

    const steps: string[] = [];
    vi.mocked(runtime.runPromiseExit).mockImplementation(async () => {
      steps.push(`reset while ${session() === null ? "detached" : "attached"}`);
      return Exit.void as never;
    });
    await switchActiveOrganization("org-2", async (id) => {
      steps.push(`set ${id}`);
    });

    expect(steps).toEqual(["set org-2", "reset while detached"]);
    expect(session()?.accountId).toBe("account-1");
    expect(session()).not.toBe(before);
    detach();
  });
});
