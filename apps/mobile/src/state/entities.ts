import { useAtomValue } from "@effect/atom-react";
import { deriveReportedModelSelection } from "@t3tools/client-runtime/state/thread-execution";

import { appAtomRegistry } from "./atom-registry";
import type { EnvironmentThreadOutline } from "@t3tools/client-runtime/state/models";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { mentionedThreadRefs, relabelThreadMentions } from "@t3tools/client-runtime/user-message";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import {
  guessThreadLinkRef,
  hasThreadLinks,
  threadLinkCandidates,
  threadLinkRefs,
  type ThreadLink,
} from "@t3tools/shared/threadLinks";
import { relabelThreadLinks } from "@t3tools/shared/threadLinksCopy";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT, useMessages } from "gt-react-native";

import { orchestrationEnvironment } from "./orchestration";
import { linkedThreadTitleAtom } from "./peerLinks";
import { environmentProjects } from "./projects";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

const EMPTY_PROJECT_ATOM = Atom.make<EnvironmentProject | null>(null).pipe(
  Atom.withLabel("mobile-project:empty"),
);
const EMPTY_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]).pipe(
  Atom.withLabel("mobile-thread-shells:empty"),
);
const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("mobile-thread-shell:empty"),
);
const EMPTY_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("mobile-server-config:empty"),
);
const EMPTY_THREAD_OUTLINE_ATOM = Atom.make<EnvironmentThreadOutline | null>(null).pipe(
  Atom.withLabel("mobile-thread-reported-model:empty"),
);
/** Stands for the localized fallback title, resolved where the link renders. */
const FALLBACK_THREAD_TITLE = Symbol("fallback-thread-title");
type ThreadLinkTitle = string | typeof FALLBACK_THREAD_TITLE;

const EMPTY_THREAD_LINK_TITLES_ATOM = Atom.make<ReadonlyMap<string, ThreadLinkTitle>>(
  new Map(),
).pipe(Atom.withLabel("mobile-thread-link-titles:empty"));

const decodeThreadKey = Schema.decodeUnknownSync(Schema.Tuple([EnvironmentId, ThreadId]));
const threadKey = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);

// Omitted and archived targets need only a metadata lookup, not their conversation history.
const threadTitleAtom = Atom.family((key: string) => {
  const ref = scopeThreadRef(...decodeThreadKey(JSON.parse(key)));
  return Atom.make((get): ThreadLinkTitle | null => {
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    if (shell !== null) return shell.title;
    const titles = get(
      orchestrationEnvironment.threadLinkMetadata({
        environmentId: ref.environmentId,
        input: { threadIds: [ref.threadId] },
      }),
    );
    return AsyncResult.isSuccess(titles)
      ? (titles.value[ref.threadId]?.title ?? (titles.waiting ? FALLBACK_THREAD_TITLE : null))
      : FALLBACK_THREAD_TITLE;
  }).pipe(Atom.withLabel(`mobile-thread-title:${key}`));
});

const decodeThreadKeys = Schema.decodeUnknownSync(Schema.Array(Schema.String));

/** The titles of one message's threads; its key is the message's environment, then theirs. */
const threadLinkTitlesAtom = Atom.family((key: string) => {
  const [environment = "", ...refKeys] = decodeThreadKeys(JSON.parse(key));
  const environmentId = EnvironmentId.make(environment);
  return Atom.make((get) => {
    const titles = new Map<string, ThreadLinkTitle>();
    for (const refKey of refKeys) {
      const ref = scopeThreadRef(...decodeThreadKey(JSON.parse(refKey)));
      const title = get(linkedThreadTitleAtom(environmentId, ref)) ?? get(threadTitleAtom(refKey));
      if (title !== null) titles.set(refKey, title);
    }
    return titles;
  }).pipe(Atom.withLabel(`mobile-thread-link-titles:${key}`));
});

export function waitForProject(
  ref: ScopedProjectRef,
  timeoutMs = 10_000,
): Promise<EnvironmentProject | null> {
  const atom = environmentProjects.projectAtom(ref);
  const current = appAtomRegistry.get(atom);
  if (current !== null) return Promise.resolve(current);
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    const timeout = setTimeout(() => {
      unsubscribe?.();
      resolve(null);
    }, timeoutMs);
    const finish = (project: EnvironmentProject | null) => {
      if (project === null) return;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(project);
    };
    unsubscribe = appAtomRegistry.subscribe(atom, finish);
    finish(appAtomRegistry.get(atom));
  });
}

export function useProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}

export function useThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(environmentThreadShells.threadShellsAtom);
}

/** Thread shells minus those the tag filter hides, for lists that show threads to the user. */
export function useVisibleThreadShells(enabled = true): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled ? environmentThreadShells.visibleThreadShellsAtom : EMPTY_THREAD_SHELLS_ATOM,
  );
}

// Only the scheduled task destination screen reads this, so it reseeds from live rows on each open.
const destinationThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
);

/** Visible thread shells held through streaming ticks and recorded opens. */
export function useDestinationThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(destinationThreadShellsAtom);
}

// Only the command palette reads this, and it mounts only while open, so it reseeds from live
// rows on each open. It ranks Recent Threads by recorded opens, so it follows them.
const paletteThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
  { followOpens: true },
);

/** Visible thread shells held through streaming ticks while mounted. */
export function usePaletteThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(paletteThreadShellsAtom);
}

export function readThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
}

/** Tasks linked environments run for a listed thread, by thread key; lists show them under it. */
export function useDelegatedUnderParent(): ReadonlySet<string> {
  return useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
}

export function useNavigationThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
}

export function useProject(ref: ScopedProjectRef | null): EnvironmentProject | null {
  return useAtomValue(ref === null ? EMPTY_PROJECT_ATOM : environmentProjects.projectAtom(ref));
}

export function useThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.threadShellAtom(ref),
  );
}

/** Streaming timestamps, item counts, and the latest message can be stale during a run. */
export function useQuietThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
  );
}

/** One field of the quiet shell; re-renders only when the selected value changes. */
export function useQuietThreadShellSelector<A>(
  ref: ScopedThreadRef | null,
  select: (shell: EnvironmentThreadShell | null) => A,
): A {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
    select,
  );
}

export function useChildThreadInputs(ref: ScopedThreadRef) {
  return useAtomValue(environmentThreadShells.childThreadInputsAtom(ref));
}

const EMPTY_SIDE_CHATS = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);

export function useSideChats(ref: ScopedThreadRef | null) {
  return useAtomValue(ref === null ? EMPTY_SIDE_CHATS : environmentThreadShells.sideChatsAtom(ref));
}

const NO_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

/**
 * `linked` names the machines `environmentId` links to, whose threads open read-only. `records`
 * are a sent message's, so its thread mentions read as their threads' current titles too.
 */
export function useLiveThreadLinkLabels(
  markdown: string,
  environmentId: EnvironmentId,
  linked = NO_LINKED_ENVIRONMENTS,
  records?: ReadonlyArray<ComposerContextRecord>,
): string {
  const resolve = useMessages();
  const gt = useGT();
  const refs = [
    ...(hasThreadLinks(markdown) ? threadLinkRefs(markdown, environmentId) : []),
    ...mentionedThreadRefs(records),
  ];
  const titles = useAtomValue(
    refs.length > 0
      ? threadLinkTitlesAtom(JSON.stringify([environmentId, ...refs.map(threadKey)]))
      : EMPTY_THREAD_LINK_TITLES_ATOM,
  );
  const mentioned = relabelThreadMentions(markdown, records, (ref) => {
    const title = titles.get(threadKey(ref));
    return typeof title === "string" ? title : undefined;
  });
  return relabelThreadLinks(
    mentioned,
    environmentId,
    (ref, label) => {
      const title = titles.get(threadKey(ref));
      if (typeof title === "string") return title;
      // A thread the link has not named keeps its written name.
      const machine = linked.get(ref.environmentId);
      if (machine !== undefined) {
        return label?.trim() || gt`Thread on ${{ label: machine }}`;
      }
      return title && resolve(msg({ context: "fallback title of a linked thread" })`Thread`);
    },
    resolve,
  );
}

/** Keyed reads; every thread is read only to place a v1 link its message's environment lacks. */
export function resolveThreadLink(
  read: <A>(atom: Atom.Atom<A>) => A,
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
): ScopedThreadRef | null {
  const known = threadLinkCandidates(link, messageEnvironmentId).find((ref) => {
    if (read(environmentThreadShells.threadWorkspaceAtom(ref)) !== null) return true;
    const metadata = read(
      orchestrationEnvironment.threadLinkMetadata({
        environmentId: ref.environmentId,
        input: { threadIds: [ref.threadId] },
      }),
    );
    return AsyncResult.getOrElse(metadata, () => null)?.[ref.threadId] !== undefined;
  });
  if (known) return known;
  return link.environmentId === null
    ? guessThreadLinkRef(link, read(environmentThreadShells.threadRefsAtom))
    : scopeThreadRef(link.environmentId, link.threadId);
}

export function useEnvironmentServerConfig(
  environmentId: EnvironmentId | null,
): ServerConfig | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_SERVER_CONFIG_ATOM
      : serverEnvironment.configValueAtom(environmentId),
  );
}

/** Whether the environment turned its preview tunnel off; false until its config loads. */
export function useEnvironmentPreviewTunnelOff(environmentId: EnvironmentId | null): boolean {
  const config = useEnvironmentServerConfig(environmentId);
  return config !== null && !allowsPreviewTunnel(config);
}

export function useServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig> {
  return useAtomValue(environmentServerConfigsAtom);
}

const selectReportedModelSelection = (thread: EnvironmentThreadOutline | null) =>
  thread === null ? null : deriveReportedModelSelection(thread.projection);

export function useThreadReportedModelSelection(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_OUTLINE_ATOM : environmentThreadDetails.threadOutlineAtom(ref),
    selectReportedModelSelection,
  );
}
