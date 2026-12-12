import { DraftLinkedIssue } from "@t3tools/client-runtime/issue-agent-tasks";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";

const PENDING_ISSUE_LINKS_FILE = "thread-issue-links.json";

export const PendingIssueLinkSchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  commandId: CommandId,
  linkedIssue: DraftLinkedIssue,
});
export type PendingIssueLink = typeof PendingIssueLinkSchema.Type;

const PendingIssueLinksDocumentSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  links: Schema.Array(Schema.Unknown),
});

const decodePendingIssueLinksFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(PendingIssueLinksDocumentSchema),
);
const isPendingIssueLink = Schema.is(PendingIssueLinkSchema);
const encodePendingIssueLinksFile = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Literal(1),
      links: Schema.Array(PendingIssueLinkSchema),
    }),
  ),
);

const inFlightWrites = new Set<Promise<void>>();

function trackInFlightWrite(operation: Promise<void>): Promise<void> {
  inFlightWrites.add(operation);
  void operation.catch(() => undefined).finally(() => inFlightWrites.delete(operation));
  return operation;
}

export async function flushPendingIssueLinkWrites(): Promise<void> {
  while (inFlightWrites.size > 0) {
    await Promise.allSettled(inFlightWrites);
  }
}

export interface PendingIssueLinksStorage {
  readonly load: () => Promise<ReadonlyArray<PendingIssueLink>>;
  readonly write: (links: ReadonlyArray<PendingIssueLink>) => Promise<void>;
}

async function getPendingIssueLinksFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, PENDING_ISSUE_LINKS_FILE);
}

export const expoPendingIssueLinksStorage: PendingIssueLinksStorage = {
  load: async () => {
    const file = await getPendingIssueLinksFile();
    if (!file.exists) return [];
    const raw = await file.text();
    const decoded = decodePendingIssueLinksFile(raw);
    return Option.isSome(decoded) ? decoded.value.links.filter(isPendingIssueLink) : [];
  },
  write: async (links) => {
    await trackInFlightWrite(
      (async () => {
        const file = await getPendingIssueLinksFile();
        await writeFileAtomically(file, encodePendingIssueLinksFile({ schemaVersion: 1, links }));
      })(),
    );
  },
};

export interface PendingIssueLinksManagerOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly storage: PendingIssueLinksStorage;
  readonly warn?: (message: string, error: unknown) => void;
}

export function createPendingIssueLinksManager(options: PendingIssueLinksManagerOptions) {
  const linksAtom = Atom.make<ReadonlyArray<PendingIssueLink>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel("mobile:thread-outbox:pending-issue-links"),
  );
  const warn =
    options.warn ??
    ((message: string, error: unknown) => {
      console.warn(message, error);
    });
  let loaded = false;
  let mutationQueue: Promise<void> = Promise.resolve();

  const serialize = <A>(mutation: () => Promise<A>): Promise<A> => {
    const result = mutationQueue.then(mutation, mutation);
    mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const currentLinks = (): ReadonlyArray<PendingIssueLink> => options.registry.get(linksAtom);
  const setLinks = (links: ReadonlyArray<PendingIssueLink>): void => {
    options.registry.set(linksAtom, links);
  };

  const ensureLoaded = async (): Promise<void> => {
    if (loaded) return;
    const saved = await options.storage.load();
    const current = currentLinks();
    const currentIds = new Set(current.map((link) => link.commandId));
    const merged = [...saved.filter((link) => !currentIds.has(link.commandId)), ...current];
    loaded = true;
    if (merged.length !== current.length) setLinks(merged);
  };

  const load = (): Promise<boolean> =>
    serialize(async () => {
      await ensureLoaded();
      return true;
    }).catch((error) => {
      warn("[thread-outbox] failed to load pending issue links", error);
      return false;
    });

  const enqueue = (link: PendingIssueLink): Promise<void> =>
    serialize(async () => {
      await ensureLoaded();
      const current = currentLinks();
      if (current.some((candidate) => candidate.commandId === link.commandId)) return;
      const next = [...current, link];
      await options.storage.write(next);
      setLinks(next);
    });

  const remove = (commandId: CommandId): Promise<void> =>
    serialize(async () => {
      await ensureLoaded();
      const current = currentLinks();
      const next = current.filter((candidate) => candidate.commandId !== commandId);
      if (next.length === current.length) return;
      await options.storage.write(next);
      setLinks(next);
    });

  const clearEnvironment = (environmentId: EnvironmentId): Promise<void> =>
    serialize(async () => {
      await ensureLoaded();
      const current = currentLinks();
      const next = current.filter((candidate) => candidate.environmentId !== environmentId);
      if (next.length === current.length) return;
      await options.storage.write(next);
      setLinks(next);
    });

  return {
    linksAtom,
    serialize,
    load,
    enqueue,
    remove,
    clearEnvironment,
  };
}

export const pendingIssueLinksManager = createPendingIssueLinksManager({
  registry: appAtomRegistry,
  storage: expoPendingIssueLinksStorage,
});

export async function flushPendingIssueLinks(): Promise<void> {
  await pendingIssueLinksManager.serialize(async () => {});
  await flushPendingIssueLinkWrites();
}
