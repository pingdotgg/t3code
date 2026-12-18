import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  activateManagedRelayAuthentication,
  deactivateManagedRelayAuthentication,
} from "./managedAuth";

vi.mock("@clerk/react", () => ({
  useClerk: vi.fn(),
}));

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

  it("forwards observed Clerk token failures to the managed relay session", async () => {
    let storageFailure: {
      readonly stage: "storage";
      readonly message: string;
    } | null = null;
    activateManagedRelayAuthentication(
      "account-1",
      () => {
        storageFailure = {
          stage: "storage",
          message: "Timed out during Clerk token storage getItem after 3500ms",
        };
        return new Promise(() => {});
      },
      () => storageFailure,
    );
    const error = await Effect.gen(function* () {
      const session = appAtomRegistry.get(managedRelaySessionAtom);
      expect(session).not.toBeNull();
      const fiber = yield* session!.readClerkToken().pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("12 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

    expect(error.message).toBe(
      "Timed out obtaining the T3 Connect session token (Timed out during Clerk token storage getItem after 3500ms).",
    );
    expect(error.cause).toEqual(storageFailure);
  });
});
