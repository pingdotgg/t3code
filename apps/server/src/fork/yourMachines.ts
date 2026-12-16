/**
 * Your machines (fork): every machine this server links to, its link's record joined with what the
 * machine says of itself. Read only, and it reaches no one but the linked machines, through the
 * links' own probes: nothing at all while a managed policy switches links off.
 */
import type {
  ExecutionEnvironmentDescriptor,
  MachineRoute,
  MachineRouteKind,
  PeerLinkSummary,
  YourMachine,
} from "@t3tools/contracts";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as PeerLinks from "../peer/PeerLinks.ts";

const kindOf = (url: string): MachineRouteKind => {
  const host = URL.parse(url)?.hostname ?? "";
  if (isTailnetHost(host)) return "tailnet";
  if (isLocalLoopbackHost(host)) return "loopback";
  return isPrivateNetworkHost(host) ? "lan" : "public";
};

/** A link's addresses, tailnet first, the rest in the order the link tries them. */
export const routesOf = (urls: ReadonlyArray<string>): ReadonlyArray<MachineRoute> => {
  const routes = urls.map((url) => ({ url, kind: kindOf(url) }));
  return [
    ...routes.filter((route) => route.kind === "tailnet"),
    ...routes.filter((route) => route.kind !== "tailnet"),
  ];
};

/** Capabilities `here` offers that `there` lacks, so an older machine shows what it's behind on. */
const missingCapabilities = (
  here: ExecutionEnvironmentDescriptor["capabilities"],
  there: ExecutionEnvironmentDescriptor["capabilities"],
) =>
  Object.entries(here)
    .filter(([name, offered]) => {
      const theirs = there[name as keyof typeof there];
      return (
        offered !== false && offered !== undefined && (theirs === false || theirs === undefined)
      );
    })
    .map(([name]) => name)
    .toSorted();

const rowOf = (
  links: PeerLinks.PeerLinks["Service"],
  here: ExecutionEnvironmentDescriptor,
  link: PeerLinkSummary,
): Effect.Effect<YourMachine> => {
  const routes = routesOf(link.urls);
  const row: YourMachine = {
    environmentId: link.environmentId,
    label: link.label,
    health: link.status,
    routes,
    route: null,
    platform: null,
    serverVersion: null,
    alwaysOn: null,
    missingCapabilities: null,
    lastSeenAt: link.lastReachedAt,
    lastError: link.lastError,
  };
  if (link.status !== "reachable") return Effect.succeed(row);
  // The listing just heard it, so it was seen now even if its details don't come.
  return DateTime.now.pipe(
    Effect.flatMap((now) =>
      links.resolve(link.environmentId).pipe(
        Effect.map(({ url, descriptor }): YourMachine => {
          const answered = { ...row, lastSeenAt: now };
          if (descriptor === undefined) return answered;
          return {
            ...answered,
            route: routes.find((route) => route.url === url) ?? { url, kind: kindOf(url) },
            platform: descriptor.platform,
            serverVersion: descriptor.serverVersion,
            ...(descriptor.build === undefined ? {} : { build: descriptor.build }),
            alwaysOn: descriptor.alwaysOn ?? null,
            missingCapabilities: missingCapabilities(here.capabilities, descriptor.capabilities),
          };
        }),
        Effect.catch((error) =>
          Effect.succeed({ ...row, lastSeenAt: now, lastError: error.message }),
        ),
      ),
    ),
  );
};

export const list = Effect.fn("YourMachines.list")(function* (
  links: PeerLinks.PeerLinks["Service"],
  here: ExecutionEnvironmentDescriptor,
) {
  // Links are on unless a managed policy switches them off (upstream retired the Labs switch).
  if (links.disabled !== undefined) return { enabled: false, machines: [] };
  const listed = yield* links.list;
  const machines = yield* Effect.forEach(listed, (link) => rowOf(links, here, link), {
    concurrency: "unbounded",
  });
  return { enabled: true, machines };
});
