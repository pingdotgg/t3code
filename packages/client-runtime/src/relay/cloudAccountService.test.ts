import { describe, expect, it } from "vite-plus/test";

import { type CloudAccountSource, createCloudAccountService } from "./cloudAccountService.ts";

type Emit = (
  user: { readonly id: string } | null | undefined,
  clientId?: string,
  signedInSessions?: ReadonlyArray<unknown>,
) => void;

function makeSource() {
  let listener: Parameters<CloudAccountSource["addListener"]>[0] | null = null;
  const source: CloudAccountSource = {
    addListener: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  const emit: Emit = (user, clientId = "client_1", signedInSessions = []) =>
    listener?.({ user, client: { id: clientId, signedInSessions } });
  return { source, emit, isSubscribed: () => listener !== null };
}

function makeService() {
  const log: string[] = [];
  const activated: Array<PromiseWithResolvers<void>> = [];
  const cleanedUp: Array<PromiseWithResolvers<void>> = [];
  const gates = new Map<
    string,
    { readonly started: PromiseWithResolvers<void>; readonly release: PromiseWithResolvers<void> }
  >();
  const service = createCloudAccountService<CloudAccountSource>({
    deactivate: () => log.push("deactivate"),
    detach: () => log.push("detach"),
    onSignOutTransition: () => log.push("signOutTransition"),
    cleanUp: async ({ accountId, wasActive }) => {
      log.push(`cleanUp:${accountId}:${wasActive}`);
      cleanedUp.shift()?.resolve();
    },
    prepare: async ({ accountId }) => {
      log.push(`prepare:${accountId}`);
      const gate = gates.get(accountId);
      gate?.started.resolve();
      await gate?.release.promise;
    },
    activate: ({ accountId, isAccountTransition }) => {
      log.push(`activate:${accountId}:${isAccountTransition}`);
      activated.shift()?.resolve();
    },
  });
  const nextActivation = () => {
    const deferred = Promise.withResolvers<void>();
    activated.push(deferred);
    return deferred.promise;
  };
  const nextCleanUp = () => {
    const deferred = Promise.withResolvers<void>();
    cleanedUp.push(deferred);
    return deferred.promise;
  };
  const gate = (accountId: string) => {
    const deferred = {
      started: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    gates.set(accountId, deferred);
    return deferred;
  };
  return { service, log, nextActivation, nextCleanUp, gate };
}

describe("createCloudAccountService", () => {
  it("activates once per account however often Clerk emits", async () => {
    const { service, log, nextActivation } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);

    emit(undefined);
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
    const activation = nextActivation();
    emit({ id: "a" });
    emit({ id: "a" });
    expect(service.getState()).toEqual({ _tag: "Activating", accountId: "a" });
    await activation;

    expect(service.getState()).toEqual({ _tag: "Active", accountId: "a" });
    expect(log).toEqual(["prepare:a", "activate:a:false"]);
  });

  it("drops credentials synchronously and cleans up before activating the next account", async () => {
    const { service, log, nextActivation } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);
    const first = nextActivation();
    emit({ id: "a" });
    await first;
    log.length = 0;

    const second = nextActivation();
    emit({ id: "b" });
    expect(log).toEqual(["deactivate"]);
    await second;

    expect(log).toEqual(["deactivate", "cleanUp:a:true", "prepare:b", "activate:b:true"]);
  });

  it("cleans up on sign-out, including a signed-out first observation", async () => {
    const { service, log, nextActivation, nextCleanUp } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);

    const initialCleanUp = nextCleanUp();
    emit(null);
    await initialCleanUp;
    expect(log).toEqual(["deactivate", "cleanUp:null:false"]);

    const activation = nextActivation();
    emit({ id: "a" });
    await activation;
    log.length = 0;

    const cleanUp = nextCleanUp();
    emit(null);
    await cleanUp;
    expect(service.getState()).toEqual({ _tag: "SignedOut" });
    expect(log).toEqual(["signOutTransition", "deactivate", "cleanUp:a:true"]);
  });

  it("waits for Clerk's API to confirm a signed-out launch before cleaning up", async () => {
    const { service, log, nextActivation, nextCleanUp } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);

    // Offline: an id-less client, the placeholder built from the session cookie,
    // or the placeholder Expo's empty resource cache loads.
    emit(null, "");
    emit(null, "client_init");
    emit(null, "client_DUMMY_ID");
    // Back online: the real client, before its session is selected.
    emit(null, "client_1", [{}]);
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
    expect(log).toEqual([]);

    const cleanUp = nextCleanUp();
    emit(null);
    await cleanUp;
    expect(log).toEqual(["deactivate", "cleanUp:null:false"]);

    const activation = nextActivation();
    emit({ id: "a" });
    await activation;
    log.length = 0;
    const signOut = nextCleanUp();
    emit(null, "client_init");
    await signOut;
    expect(log).toEqual(["signOutTransition", "deactivate", "cleanUp:a:true"]);
  });

  it("never activates an account that signed out while it was activating", async () => {
    const { service, log, nextCleanUp, gate } = makeService();
    const { source, emit } = makeSource();
    service.attach(source);
    const prepared = gate("a");
    emit({ id: "a" });
    await prepared.started.promise;
    const cleanUp = nextCleanUp();
    emit(null);
    prepared.release.resolve();
    await cleanUp;

    expect(service.getState()).toEqual({ _tag: "SignedOut" });
    expect(log).toEqual(["prepare:a", "signOutTransition", "deactivate", "cleanUp:a:false"]);
  });

  it("retries a rejected activation on the next emission for the same account", async () => {
    const log: string[] = [];
    const failed = Promise.withResolvers<void>();
    const activated = Promise.withResolvers<void>();
    let attempts = 0;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
      },
      prepare: async ({ accountId }) => {
        attempts += 1;
        log.push(`prepare:${accountId}`);
        if (attempts === 1) {
          // Queued before the rejection, so the service's catch runs before
          // the test's `await failed.promise` continuation.
          queueMicrotask(failed.resolve);
          throw new Error("restore failed");
        }
      },
      activate: ({ accountId, isAccountTransition }) => {
        log.push(`activate:${accountId}:${isAccountTransition}`);
        activated.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);
    emit(null);
    emit({ id: "a" });
    await failed.promise;
    expect(service.getState()).toMatchObject({ _tag: "Failed", accountId: "a" });

    emit({ id: "a" });
    await activated.promise;

    expect(service.getState()).toEqual({ _tag: "Active", accountId: "a" });
    expect(log).toEqual([
      "deactivate",
      "cleanUp:null:false",
      "prepare:a",
      "prepare:a",
      "activate:a:true",
    ]);
  });

  it("keeps the previous account as cleanup owner after a failed switch", async () => {
    for (const nextTarget of [null, { id: "a" }, { id: "c" }] as const) {
      const log: string[] = [];
      const activatedA = Promise.withResolvers<void>();
      const failed = Promise.withResolvers<void>();
      const recovered = Promise.withResolvers<void>();
      let failOnce = true;
      const service = createCloudAccountService<CloudAccountSource>({
        deactivate: () => log.push("deactivate"),
        detach: () => log.push("detach"),
        onSignOutTransition: () => log.push("signOutTransition"),
        cleanUp: async ({ accountId, wasActive }) => {
          log.push(`cleanUp:${accountId}:${wasActive}`);
          if (accountId === "a" && failOnce) {
            failOnce = false;
            queueMicrotask(failed.resolve);
            throw new Error("archive failed");
          }
          if (accountId === "a" && nextTarget === null) queueMicrotask(recovered.resolve);
        },
        prepare: async ({ accountId }) => {
          log.push(`prepare:${accountId}`);
        },
        activate: ({ accountId }) => {
          log.push(`activate:${accountId}`);
          if (accountId === "a") {
            if (log.includes("cleanUp:a:true")) recovered.resolve();
            else activatedA.resolve();
          }
          if (accountId === "c") recovered.resolve();
        },
      });
      const { source, emit } = makeSource();
      service.attach(source);

      emit({ id: "a" });
      await activatedA.promise;
      log.length = 0;

      emit({ id: "b" });
      await failed.promise;
      expect(service.getState()).toMatchObject({
        _tag: "Failed",
        accountId: "b",
        wasActive: true,
      });

      emit(nextTarget);
      await recovered.promise;
      expect(log).toContain("cleanUp:a:true");
      if (nextTarget === null) {
        expect(service.getState()).toEqual({ _tag: "SignedOut" });
      } else {
        expect(service.getState()).toEqual({ _tag: "Active", accountId: nextTarget.id });
      }
    }
  });

  it("does not repeat completed cleanup after preparation fails", async () => {
    const log: string[] = [];
    const activatedA = Promise.withResolvers<void>();
    const activatedB = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    let prepareBAttempts = 0;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
      },
      prepare: async ({ accountId }) => {
        log.push(`prepare:${accountId}`);
        if (accountId === "b" && ++prepareBAttempts === 1) {
          queueMicrotask(failed.resolve);
          throw new Error("restore failed");
        }
      },
      activate: ({ accountId }) => {
        log.push(`activate:${accountId}`);
        if (accountId === "a") activatedA.resolve();
        if (accountId === "b") activatedB.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);

    emit({ id: "a" });
    await activatedA.promise;
    emit({ id: "b" });
    await failed.promise;
    emit({ id: "b" });
    await activatedB.promise;

    expect(log).toEqual([
      "prepare:a",
      "activate:a",
      "deactivate",
      "cleanUp:a:true",
      "prepare:b",
      "prepare:b",
      "activate:b",
    ]);
  });

  it("retains a failed in-flight cleanup for a superseding account switch", async () => {
    const log: string[] = [];
    const activatedA = Promise.withResolvers<void>();
    const activatedC = Promise.withResolvers<void>();
    const cleanupStarted = Promise.withResolvers<void>();
    const cleanupGate = Promise.withResolvers<void>();
    let cleanupCalls = 0;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
        if (++cleanupCalls === 1) {
          cleanupStarted.resolve();
          await cleanupGate.promise;
        }
      },
      prepare: async ({ accountId }) => {
        log.push(`prepare:${accountId}`);
      },
      activate: ({ accountId }) => {
        log.push(`activate:${accountId}`);
        if (accountId === "a") activatedA.resolve();
        if (accountId === "c") activatedC.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);

    emit({ id: "a" });
    await activatedA.promise;
    log.length = 0;

    emit({ id: "b" });
    await cleanupStarted.promise;
    emit({ id: "c" });
    cleanupGate.reject(new Error("archive failed"));
    await activatedC.promise;

    expect(service.getState()).toEqual({ _tag: "Active", accountId: "c" });
    expect(log).toEqual([
      "deactivate",
      "cleanUp:a:true",
      "deactivate",
      "cleanUp:a:true",
      "prepare:c",
      "activate:c",
    ]);
  });

  it("cleans up the failed account before a later account activates", async () => {
    const log: string[] = [];
    const activatedA = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const activatedC = Promise.withResolvers<void>();
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
      },
      prepare: async ({ accountId }) => {
        log.push(`prepare:${accountId}`);
        if (accountId === "b") {
          queueMicrotask(failed.resolve);
          throw new Error("restore failed");
        }
      },
      activate: ({ accountId }) => {
        log.push(`activate:${accountId}`);
        if (accountId === "a") activatedA.resolve();
        if (accountId === "c") activatedC.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);

    emit({ id: "a" });
    await activatedA.promise;
    emit({ id: "b" });
    await failed.promise;
    emit({ id: "c" });
    await activatedC.promise;

    expect(log).toEqual([
      "prepare:a",
      "activate:a",
      "deactivate",
      "cleanUp:a:true",
      "prepare:b",
      "deactivate",
      "cleanUp:b:false",
      "prepare:c",
      "activate:c",
    ]);
  });

  it("retains null cleanup ownership after failed cold-start sign-out", async () => {
    const log: string[] = [];
    const failed = Promise.withResolvers<void>();
    const cleanedUp = Promise.withResolvers<void>();
    const activated = Promise.withResolvers<void>();
    let cleanupAttempts = 0;
    let prepareAttempts = 0;
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => log.push("deactivate"),
      detach: () => log.push("detach"),
      cleanUp: async ({ accountId, wasActive }) => {
        log.push(`cleanUp:${accountId}:${wasActive}`);
        if (++cleanupAttempts === 1) throw new Error("remove environments failed");
        cleanedUp.resolve();
      },
      prepare: async ({ accountId }) => {
        log.push(`prepare:${accountId}`);
        if (++prepareAttempts === 1) {
          queueMicrotask(failed.resolve);
          throw new Error("restore failed");
        }
      },
      activate: ({ accountId }) => {
        log.push(`activate:${accountId}`);
        activated.resolve();
      },
    });
    const { source, emit } = makeSource();
    service.attach(source);

    emit({ id: "b" });
    await failed.promise;
    emit(null);
    emit({ id: "b" });
    await cleanedUp.promise;
    await activated.promise;

    expect(log).toEqual([
      "prepare:b",
      "deactivate",
      "cleanUp:null:false",
      "cleanUp:null:false",
      "prepare:b",
      "activate:b",
    ]);
  });

  it("releases credentials and stops observing when detached", async () => {
    const { service, log, nextActivation } = makeService();
    const { source, emit, isSubscribed } = makeSource();
    const detach = service.attach(source);
    const activation = nextActivation();
    emit({ id: "a" });
    await activation;

    detach();
    expect(isSubscribed()).toBe(false);
    expect(service.getState()).toEqual({ _tag: "Unobserved" });
    expect(log).toEqual(["prepare:a", "activate:a:false", "detach"]);
  });
});
