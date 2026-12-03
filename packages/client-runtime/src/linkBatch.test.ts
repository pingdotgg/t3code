import { DEFAULT_SERVER_SETTINGS, EnvironmentId, PeerLinkError } from "@t3tools/contracts";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  environmentsWithLinksOff,
  linkBackOffer,
  linkBatchCandidates,
  linkBatchSummary,
  linkListState,
  runLinkBatch,
} from "./linkBatch.ts";
import type { LinkableMachine } from "./linkRequest.ts";

const machine = (name: string, overrides: Partial<LinkableMachine> = {}): LinkableMachine => ({
  environmentId: EnvironmentId.make(`environment-${name}`),
  label: name,
  machine: "server",
  connected: true,
  connectOnly: false,
  linked: false,
  urls: [`https://${name}.example.ts.net`, `http://100.64.0.1:3773`],
  ...overrides,
});
const id = (name: string) => EnvironmentId.make(`environment-${name}`);
const settings = (linkedEnvironmentsEnabled: boolean) => ({
  settings: { ...DEFAULT_SERVER_SETTINGS, linkedEnvironmentsEnabled },
});

describe("linkBatchCandidates", () => {
  it("offers only machines the client can mint a code on and has an address for", () => {
    const machines = [
      machine("ready"),
      machine("linked", { linked: true, connected: false }),
      machine("offline", { connected: false }),
      machine("connect", { connected: false, connectOnly: true }),
      machine("viewer"),
      machine("loopback", { urls: [] }),
      machine("links-off"),
    ];
    const writable = new Set([
      id("ready"),
      id("linked"),
      id("offline"),
      id("loopback"),
      id("links-off"),
    ]);
    const linksOff = environmentsWithLinksOff([
      { environmentId: id("ready"), serverConfig: settings(true) },
      { environmentId: id("offline"), serverConfig: null },
      { environmentId: id("links-off"), serverConfig: settings(false) },
    ]);
    expect(
      linkBatchCandidates(machines, writable, "loaded", linksOff).map(({ machine, blocked }) => [
        machine.label,
        blocked,
      ]),
    ).toEqual([
      ["ready", null],
      ["linked", "linked"],
      ["offline", "not_connected"],
      ["connect", "not_connected"],
      ["viewer", "no_access"],
      ["loopback", "no_address"],
      ["links-off", "links_off"],
    ]);
  });

  it("offers no machine until the linking environment's links have loaded", () => {
    // With no list, a linked machine reads as unlinked.
    const machines = [machine("ready"), machine("linked-but-unlisted")];
    const writable = new Set(machines.map((entry) => entry.environmentId));
    const blockedWhen = (query: Parameters<typeof linkListState>[0]) =>
      linkBatchCandidates(machines, writable, linkListState(query), new Set()).map(
        ({ blocked }) => blocked,
      );
    expect(linkListState({ data: null, error: null })).toBe("loading");
    expect(linkListState({ data: null, error: "The environment request failed." })).toBe("failed");
    expect(blockedWhen({ data: null, error: null })).toEqual(["links_unknown", "links_unknown"]);
    expect(blockedWhen({ data: null, error: "failed" })).toEqual([
      "links_unknown",
      "links_unknown",
    ]);
    expect(blockedWhen({ data: { links: [] }, error: null })).toEqual([null, null]);
  });
});

describe("runLinkBatch", () => {
  it("links each machine with its own code, reports each failure, and retries only those", async () => {
    const machines = ["a", "b", "c", "d", "e", "f"].map((name) => machine(name));
    const linked: Array<unknown> = [];
    const failures: Record<string, unknown> = {
      b: new PeerLinkError({
        reason: "pairing_rejected",
        message: "The peer refused the sign-in.",
      }),
      c: new PeerLinkError({ reason: "unreachable", message: "c did not answer." }),
      d: new PeerLinkError({
        reason: "unreachable",
        message: "d answered as another environment, Impostor.",
        answeredAs: "Impostor",
      }),
      f: new PeerLinkError({
        reason: "disabled",
        message: "Linked environments is off on that machine.",
      }),
    };
    const seen: Array<string> = [];
    const outcomes = await runLinkBatch({
      machines,
      access: "auto",
      mint: async (environmentId) =>
        environmentId === id("e")
          ? Result.fail(new Error("no session"))
          : Result.succeed(`code-for-${environmentId}`),
      link: async (input) => {
        linked.push(input);
        const failure = failures[input.expectedLabel ?? ""];
        return failure === undefined ? Result.succeed(null) : Result.fail(failure);
      },
      refreshLinks: () => {},
      onOutcome: (environmentId) => seen.push(environmentId),
    });

    expect(linked[0]).toEqual({
      url: "https://a.example.ts.net",
      alternateUrls: ["http://100.64.0.1:3773"],
      expectedEnvironmentId: id("a"),
      expectedLabel: "a",
      pairingCode: `code-for-${id("a")}`,
      access: "auto",
    });
    // A machine with no code is never linked.
    expect(linked.length).toBe(5);
    expect(Object.fromEntries(outcomes)).toEqual({
      [id("a")]: { kind: "linked" },
      [id("b")]: {
        kind: "failed",
        failure: "code_refused",
        detail: "The peer refused the sign-in.",
      },
      [id("c")]: { kind: "failed", failure: "unreachable", detail: "c did not answer." },
      [id("d")]: {
        kind: "failed",
        failure: "wrong_environment",
        detail: "d answered as another environment, Impostor.",
      },
      [id("e")]: { kind: "failed", failure: "no_code", detail: null },
      [id("f")]: {
        kind: "failed",
        failure: "disabled",
        detail: "Linked environments is off on that machine.",
      },
    });
    expect(seen.toSorted()).toEqual(machines.map((entry) => entry.environmentId));
    expect(linkBatchSummary(outcomes)).toEqual({
      linked: 1,
      failed: [id("b"), id("c"), id("d"), id("e"), id("f")],
    });
  });

  it("never shows a failure that may carry the request and its pairing code", async () => {
    const outcomes = await runLinkBatch({
      machines: [machine("a")],
      access: "auto",
      mint: async () => Result.succeed("secret-code"),
      link: async (input) => Result.fail(new Error(`request failed: ${JSON.stringify(input)}`)),
      refreshLinks: () => {},
    });
    expect(outcomes.get(id("a"))).toEqual({ kind: "failed", failure: "other", detail: null });
  });

  it("opens at most four pairings at once", async () => {
    let open = 0;
    let most = 0;
    await runLinkBatch({
      machines: Array.from({ length: 10 }, (_, index) => machine(`vm-${index}`)),
      access: "auto",
      mint: async () => {
        open += 1;
        most = Math.max(most, open);
        return Result.succeed("code");
      },
      link: async () => {
        await Promise.resolve();
        open -= 1;
        return Result.succeed(null);
      },
      refreshLinks: () => {},
    });
    expect(most).toBe(4);
  });

  it("refreshes the links list once for the whole batch, after its last link", async () => {
    const events: Array<string> = [];
    const run = (names: ReadonlyArray<string>, fails: boolean) =>
      runLinkBatch({
        machines: names.map((name) => machine(name)),
        access: "auto",
        mint: async () => Result.succeed("code"),
        link: async () => {
          await Promise.resolve();
          events.push("link");
          return fails ? Result.fail(new Error("refused")) : Result.succeed(null);
        },
        refreshLinks: () => events.push("refresh"),
      });
    const names = Array.from({ length: 12 }, (_, index) => `vm-${index}`);
    await run(names, false);
    expect(events).toEqual([...names.map(() => "link"), "refresh"]);
    // A retry batch is one more refresh; a batch that linked nothing changed no list.
    await run(names.slice(0, 3), false);
    await run(names.slice(0, 3), true);
    expect(events.filter((event) => event === "refresh").length).toBe(2);
  });
});

describe("linkBackOffer", () => {
  const source = {
    environmentId: id("source"),
    connected: true,
    writable: true,
    urls: ["https://source.example.ts.net"],
  };
  const target = { connected: true, offersLinks: true, writable: true, links: [] };
  const offer = (overrides: {
    readonly source?: Partial<typeof source>;
    readonly target?: Partial<Parameters<typeof linkBackOffer>[0]["target"]> | null;
  }) =>
    linkBackOffer({
      source: { ...source, ...overrides.source },
      target: overrides.target === null ? null : { ...target, ...overrides.target },
    });

  it("is offered only when the client can make the reverse link with no pasted code", () => {
    expect(offer({})).toEqual({ kind: "offered" });
    // An expired reverse link no longer counts: linking back renews it.
    expect(
      offer({ target: { links: [{ environmentId: id("source"), status: "expired" }] } }),
    ).toEqual({ kind: "offered" });
    expect(
      offer({ target: { links: [{ environmentId: id("other"), status: "reachable" }] } }),
    ).toEqual({ kind: "offered" });
  });

  it("says nothing where the user would not expect it", () => {
    for (const hidden of [
      offer({ target: null }),
      offer({ target: { connected: false } }),
      offer({ source: { connected: false } }),
      // Not known yet, or already linked back: offering could replace a working token.
      offer({ target: { links: null } }),
      offer({ target: { links: [{ environmentId: id("source"), status: "reachable" }] } }),
      offer({ target: { links: [{ environmentId: id("source"), status: "unreachable" }] } }),
    ]) {
      expect(hidden).toEqual({ kind: "hidden" });
    }
  });

  it("names what is in the way between two connected environments", () => {
    expect(offer({ target: { offersLinks: false } })).toEqual({
      kind: "blocked",
      reason: "target_links_off",
    });
    expect(offer({ target: { writable: false } })).toEqual({
      kind: "blocked",
      reason: "target_no_access",
    });
    expect(offer({ source: { writable: false } })).toEqual({
      kind: "blocked",
      reason: "source_no_access",
    });
    expect(offer({ source: { urls: [] } })).toEqual({
      kind: "blocked",
      reason: "source_no_address",
    });
  });
});

describe("runLinkBatch link back", () => {
  it("links back from each eligible machine, and a reverse failure keeps the forward link", async () => {
    const source = machine("source");
    const reverse: Array<unknown> = [];
    const minted: Array<string> = [];
    const outcomes = await runLinkBatch({
      machines: [machine("a"), machine("b"), machine("c"), machine("d")],
      access: "full-access",
      mint: async (environmentId) => {
        minted.push(environmentId);
        return Result.succeed(`code-for-${environmentId}`);
      },
      link: async (input) =>
        input.expectedLabel === "d" ? Result.fail(new Error("refused")) : Result.succeed(null),
      back: {
        source,
        targets: new Set([id("a"), id("b"), id("d")]),
        link: async (environmentId, input) => {
          reverse.push([environmentId, input]);
          return environmentId === id("b")
            ? Result.fail(
                new PeerLinkError({ reason: "unreachable", message: "source did not answer." }),
              )
            : Result.succeed(null);
        },
      },
      refreshLinks: () => {},
    });
    expect(Object.fromEntries(outcomes)).toEqual({
      [id("a")]: { kind: "linked", back: { kind: "linked" } },
      [id("b")]: {
        kind: "linked",
        back: { kind: "failed", failure: "unreachable", detail: "source did not answer." },
      },
      // Not eligible, so not attempted.
      [id("c")]: { kind: "linked" },
      // Its own link failed, so nothing links back.
      [id("d")]: { kind: "failed", failure: "other", detail: null },
    });
    // The reverse link is made on the machine, with a code minted on the source for it.
    expect(reverse[0]).toEqual([
      id("a"),
      {
        url: "https://source.example.ts.net",
        alternateUrls: ["http://100.64.0.1:3773"],
        expectedEnvironmentId: id("source"),
        expectedLabel: "source",
        pairingCode: `code-for-${id("source")}`,
        access: "full-access",
      },
    ]);
    expect(minted.filter((environmentId) => environmentId === id("source")).length).toBe(2);
    expect(linkBatchSummary(outcomes)).toEqual({ linked: 3, failed: [id("d")] });
  });
});
