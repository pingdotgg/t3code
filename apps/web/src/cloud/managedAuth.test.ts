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
  changeOrganization,
} from "./managedAuth";

vi.mock("../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(),
  },
}));

const removeRoutes = vi.hoisted(() => vi.fn());
vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {
      label: "remove-relay-environments",
      run: () => Effect.promise(removeRoutes),
    },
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

  it("starts a new relay session once the previous organization's routes and tokens are gone", async () => {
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
    removeRoutes.mockImplementation(async () => {
      steps.push(`remove routes while ${session() === null ? "detached" : "attached"}`);
    });
    vi.mocked(runtime.runPromiseExit).mockImplementation(async () => {
      steps.push(`reset while ${session() === null ? "detached" : "attached"}`);
      return Exit.void as never;
    });
    await changeOrganization(async () => {
      steps.push("set org-2");
    });

    expect(steps).toEqual(["set org-2", "remove routes while detached", "reset while detached"]);
    expect(session()?.accountId).toBe("account-1");
    expect(session()).not.toBe(before);

    // Whoever is signed in must not lose the cloud because a saved route could not be removed.
    removeRoutes.mockRejectedValue(new Error("Storage is full."));
    await expect(changeOrganization(async () => {})).rejects.toThrow("Storage is full.");
    expect(session()?.accountId).toBe("account-1");
    detach();
  });
});
