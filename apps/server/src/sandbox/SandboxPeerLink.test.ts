import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PeerLinkCreateInput, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { type SandboxEnsureEvent } from "@t3tools/contracts/sandbox";
import type { SandboxLinkTicket } from "@t3tools/shared/sandbox/controlPlane";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { PeerLinks } from "../peer/PeerLinks.ts";
import { linkedEnvironmentOf, linkOpenedSandbox } from "./SandboxPeerLink.ts";
import type { SandboxServiceShape } from "./SandboxService.ts";

const CONTROL_PLANE = { url: "https://sbx.example.com", token: "id-token" };
const TICKET: SandboxLinkTicket = {
  environmentId: "env-1",
  label: "sbx-api",
  urls: ["https://prod-1.example.com", "https://api.example.ts.net"],
  pairingCode: "ABCDEFGH2345",
  access: "full-access",
};

/** A link as listed, `days` from `now` (the test clock's, under `it.effect`). */
const summary = (
  status: PeerLinkSummary["status"],
  days: number,
  now: DateTime.Utc = DateTime.makeUnsafe(0),
): PeerLinkSummary => {
  return {
    environmentId: EnvironmentId.make("env-1"),
    label: "sbx-api",
    urls: ["https://prod-1.example.com"],
    access: "full-access",
    linkedAt: now,
    expiresAt: DateTime.add(now, { days }),
    lastReachedAt: now,
    lastError: null,
    status,
  };
};

/** The two services as linking uses them, noting what was asked of them. */
const world = (o: { links?: PeerLinkSummary[]; ticket?: SandboxLinkTicket | null } = {}) => {
  const tickets: unknown[] = [];
  const made: PeerLinkCreateInput[] = [];
  const sandboxes = {
    linkTicket: (input: unknown) =>
      Effect.sync(() => {
        tickets.push(input);
        return o.ticket === undefined ? TICKET : o.ticket;
      }),
    status: () =>
      Effect.succeed({
        sandboxes: [{ name: "api", profile: "team", s3EnvironmentId: "env-1" }],
      }),
  } as unknown as SandboxServiceShape;
  const peerLinks = {
    list: Effect.succeed(o.links ?? []),
    link: (input: PeerLinkCreateInput) =>
      Effect.sync(() => {
        made.push(input);
        return { ...summary("reachable", 30), access: input.access };
      }),
  } as unknown as PeerLinks["Service"];
  return { sandboxes, peerLinks, tickets, made };
};

const READY: SandboxEnsureEvent = {
  stage: "ready",
  message: "ready",
  sandboxName: "api",
  profile: "team",
  connection: { kind: "relay", environmentId: "env-1", sandboxWorkdir: "/work/api" },
};
const INPUT = { mode: "new" as const, controlPlane: CONTROL_PLANE };

describe("linking the sandboxes this server opens", () => {
  it.effect("links a ready sandbox from its ticket, through the addresses that answer as it", () =>
    Effect.gen(function* () {
      const w = world();
      yield* linkOpenedSandbox(w.sandboxes, w.peerLinks, INPUT, READY);
      expect(w.tickets).toEqual([{ name: "api", profile: "team", controlPlane: CONTROL_PLANE }]);
      expect(w.made).toEqual([
        {
          url: "https://prod-1.example.com",
          alternateUrls: ["https://api.example.ts.net"],
          pairingCode: "ABCDEFGH2345",
          access: "full-access",
          expectedEnvironmentId: "env-1",
          expectedLabel: "sbx-api",
        },
      ]);
    }),
  );

  it.effect("leaves a link that answers and has time left as it is, without a ticket", () =>
    Effect.gen(function* () {
      const w = world({ links: [summary("reachable", 29)] });
      yield* linkOpenedSandbox(w.sandboxes, w.peerLinks, INPUT, READY);
      expect(w.tickets).toEqual([]);
    }),
  );

  it.effect("links again one that stopped answering or is near its end", () =>
    Effect.gen(function* () {
      for (const link of [summary("unreachable", 29), summary("reachable", 3)]) {
        const w = world({ links: [link] });
        yield* linkOpenedSandbox(w.sandboxes, w.peerLinks, INPUT, READY);
        expect(w.made.length).toBe(1);
      }
    }),
  );

  it.effect("links nothing where the profile does not link sandboxes, or before it is ready", () =>
    Effect.gen(function* () {
      const off = world({ ticket: null });
      yield* linkOpenedSandbox(off.sandboxes, off.peerLinks, INPUT, READY);
      expect(off.made).toEqual([]);
      const early = world();
      yield* linkOpenedSandbox(early.sandboxes, early.peerLinks, INPUT, {
        ...READY,
        stage: "connecting",
      });
      expect(early.tickets).toEqual([]);
    }),
  );

  it.effect("finds the link a sandbox about to be removed has here, and none without one", () =>
    Effect.gen(function* () {
      const linked = world({ links: [summary("reachable", 29)] });
      expect(
        yield* linkedEnvironmentOf(linked.sandboxes, linked.peerLinks, {
          name: "api",
          profile: "team",
        }),
      ).toBe("env-1");
      const none = world();
      expect(yield* linkedEnvironmentOf(none.sandboxes, none.peerLinks, { name: "api" })).toBe(
        null,
      );
    }),
  );
});
