import * as Context from "effect/Context";

/** A process shared by many threads, whose tool shells carry `variable=value` for one of them. */
export interface SharedProcessRoot {
  readonly pid: number;
  readonly variable: string;
  readonly value: string;
}

export interface ProviderProcessRootsShape {
  /** Records a provider process for a thread; call the result when it exits. */
  readonly register: (threadId: string, pid: number) => () => void;
  readonly rootsOf: (threadId: string) => ReadonlyArray<number>;
  /** Records a command the thread started, such as a shell; call the result when it exits. */
  readonly registerCommand: (threadId: string, pid: number) => () => void;
  readonly commandsOf: (threadId: string) => ReadonlyArray<number>;
  /** Records a server shared by threads; only descendants marked for this thread count as its. */
  readonly registerShared: (threadId: string, root: SharedProcessRoot) => () => void;
  readonly sharedRootsOf: (threadId: string) => ReadonlyArray<SharedProcessRoot>;
  readonly allShared: () => ReadonlyArray<SharedProcessRoot & { readonly threadId: string }>;
}

function makeRegistry<T>() {
  const entries = new Map<string, Array<T>>();
  return {
    add: (threadId: string, entry: T) => {
      entries.set(threadId, [...(entries.get(threadId) ?? []), entry]);
      return () => {
        const remaining = (entries.get(threadId) ?? []).filter((candidate) => candidate !== entry);
        if (remaining.length === 0) entries.delete(threadId);
        else entries.set(threadId, remaining);
      };
    },
    of: (threadId: string): ReadonlyArray<T> => entries.get(threadId) ?? [],
    all: () =>
      [...entries].flatMap(([threadId, list]) => list.map((entry) => ({ threadId, entry }))),
  };
}

function makeProviderProcessRoots(): ProviderProcessRootsShape {
  const providers = makeRegistry<number>();
  const commands = makeRegistry<number>();
  const shared = makeRegistry<SharedProcessRoot>();
  return {
    register: providers.add,
    rootsOf: providers.of,
    registerCommand: commands.add,
    commandsOf: commands.of,
    registerShared: (threadId, root) => shared.add(threadId, { ...root }),
    sharedRootsOf: shared.of,
    allShared: () => shared.all().map(({ threadId, entry }) => ({ ...entry, threadId })),
  };
}

// One registry per process, so adapters and the server see the same roots without wiring.
const shared = makeProviderProcessRoots();

export const ProviderProcessRoots = Context.Reference<ProviderProcessRootsShape>(
  "@t3tools/shared/ProviderProcessRoots",
  { defaultValue: () => shared },
);
