import { PendingIssueLink } from "@t3tools/client-runtime/state/thread-outbox";
import type { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";

export type { PendingIssueLink };

type Links = ReadonlyArray<PendingIssueLink>;
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ schemaVersion: Schema.Literal(1), links: Schema.Array(Schema.Unknown) }),
  ),
);
const isPendingIssueLink = Schema.is(PendingIssueLink);

async function linksFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "thread-issue-links.json");
}

export function createPendingIssueLinksManager(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly storage: {
    readonly load: () => Promise<Links>;
    readonly write: (links: Links) => Promise<void>;
  };
}) {
  const linksAtom = Atom.make<Links>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("mobile:thread-outbox:pending-issue-links"),
  );
  let loaded = false;
  let settled = Promise.resolve();

  // Serialize the initial read with every mutation. Publish only after the file is durable.
  const serialize = (mutation: () => Promise<void>) => {
    const result = settled.then(mutation);
    settled = result.catch(() => undefined);
    return result;
  };

  const update = (change: (links: Links) => Links) =>
    serialize(async () => {
      if (!loaded) {
        const saved = await options.storage.load();
        loaded = true;
        options.registry.set(linksAtom, saved);
      }
      const links = options.registry.get(linksAtom);
      const next = change(links);
      if (next.length === links.length) return;
      await options.storage.write(next);
      options.registry.set(linksAtom, next);
    });

  return {
    linksAtom,
    serialize,
    load: () =>
      update((links) => links).then(
        () => true,
        (error: unknown) => {
          console.warn("[thread-outbox] failed to load pending issue links", error);
          return false;
        },
      ),
    enqueue: (link: PendingIssueLink) =>
      update((links) =>
        links.some((entry) => entry.commandId === link.commandId) ? links : [...links, link],
      ),
    remove: (id: CommandId) => update((links) => links.filter((link) => link.commandId !== id)),
    clearEnvironment: (id: EnvironmentId) =>
      update((links) => links.filter((link) => link.environmentId !== id)),
  };
}

export const pendingIssueLinksManager = createPendingIssueLinksManager({
  registry: appAtomRegistry,
  storage: {
    load: async () => {
      const file = await linksFile();
      if (!file.exists) return [];
      const saved = decode(await file.text());
      return Option.isSome(saved) ? saved.value.links.filter(isPendingIssueLink) : [];
    },
    write: async (links) =>
      writeFileAtomically(await linksFile(), JSON.stringify({ schemaVersion: 1, links })),
  },
});

export function flushPendingIssueLinks(): Promise<void> {
  return pendingIssueLinksManager.serialize(async () => {});
}
