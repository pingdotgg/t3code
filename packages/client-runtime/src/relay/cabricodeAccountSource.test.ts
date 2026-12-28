import { describe, expect, it } from "vite-plus/test";

import { makeCabriCodeAccountSource } from "./cabricodeAccountSource.ts";
import { type CloudAccountSource, createCloudAccountService } from "./cloudAccountService.ts";

type Session = { readonly user: { readonly id: string } } | null;

/** A port whose session reads the test answers one at a time. */
function makePort() {
  const reads: Array<PromiseWithResolvers<Session>> = [];
  let onChange: (() => void) | null = null;
  return {
    reads,
    change: () => onChange?.(),
    isSubscribed: () => onChange !== null,
    port: {
      getSession: () => {
        const read = Promise.withResolvers<Session>();
        reads.push(read);
        return read.promise;
      },
      subscribe: (next: () => void) => {
        onChange = next;
        return () => {
          onChange = null;
        };
      },
    },
  };
}

function observe(source: CloudAccountSource) {
  const emissions: Array<unknown> = [];
  const unsubscribe = source.addListener((resources) => emissions.push(resources));
  return { emissions, unsubscribe };
}

const signedIn = (id: string) => ({ user: { id } });
const emission = (user: { readonly id: string } | null) => ({
  client: { id: "better-auth", signedInSessions: [] },
  user,
});

/** Settles a read and lets the source's continuation after it run. */
async function answer(read: PromiseWithResolvers<Session>, session: Session | Error) {
  if (session instanceof Error) read.reject(session);
  else read.resolve(session);
  await read.promise.then(
    () => undefined,
    () => undefined,
  );
  await Promise.resolve();
}

describe("makeCabriCodeAccountSource", () => {
  it("emits sign-in, account switch and confirmed sign-out", async () => {
    const { port, reads, change } = makePort();
    const { emissions } = observe(makeCabriCodeAccountSource(port));

    await answer(reads[0]!, signedIn("a"));
    change();
    await answer(reads[1]!, signedIn("b"));
    change();
    await answer(reads[2]!, null);

    expect(emissions).toEqual([emission({ id: "a" }), emission({ id: "b" }), emission(null)]);
  });

  it("emits nothing when the server cannot answer, then recovers", async () => {
    const { port, reads, change } = makePort();
    const { emissions } = observe(makeCabriCodeAccountSource(port));

    await answer(reads[0]!, new Error("offline"));
    expect(emissions).toEqual([]);
    change();
    await answer(reads[1]!, signedIn("a"));
    change();
    await answer(reads[2]!, new Error("offline"));

    expect(emissions).toEqual([emission({ id: "a" })]);
  });

  it("drops an older answer that arrives after a newer one, and any after unsubscribing", async () => {
    const { port, reads, change, isSubscribed } = makePort();
    const { emissions, unsubscribe } = observe(makeCabriCodeAccountSource(port));

    change();
    await answer(reads[1]!, null);
    await answer(reads[0]!, signedIn("a"));
    expect(emissions).toEqual([emission(null)]);

    change();
    unsubscribe();
    await answer(reads[2]!, signedIn("a"));
    expect(emissions).toEqual([emission(null)]);
    expect(isSubscribed()).toBe(false);
  });

  it("keeps the account's data through an outage and removes it on a confirmed sign-out", async () => {
    const { port, reads, change } = makePort();
    const cleanedUp: Array<string | null> = [];
    const activated = Promise.withResolvers<void>();
    const cleaned = Promise.withResolvers<void>();
    const service = createCloudAccountService<CloudAccountSource>({
      deactivate: () => undefined,
      detach: () => undefined,
      activate: () => activated.resolve(),
      cleanUp: async ({ accountId }) => {
        cleanedUp.push(accountId);
        cleaned.resolve();
      },
    });
    service.attach(makeCabriCodeAccountSource(port));

    await answer(reads[0]!, signedIn("a"));
    await activated.promise;
    change();
    await answer(reads[1]!, new Error("offline"));
    expect(service.getState()).toEqual({ _tag: "Active", accountId: "a" });
    expect(cleanedUp).toEqual([]);

    change();
    await answer(reads[2]!, null);
    await cleaned.promise;
    expect(service.getState()).toEqual({ _tag: "SignedOut" });
    expect(cleanedUp).toEqual(["a"]);
  });
});
