import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { isProjectCoordinatorCandidate } from "@t3tools/contracts/orchestrationV2";
import type {
  ProjectCoordinator,
  ProjectMemoryFile,
  ProjectWorker,
  ProjectWorkerCursor,
} from "@t3tools/contracts/project";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";
import { resolveLinkedThreadOpen } from "../linkedThread.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import {
  threadRuntimeIsActive,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "./models.ts";
import type { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";
import type { createProjectEnvironmentAtoms } from "./projectCommands.ts";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./runtime.ts";

export { supportsProjectCoordinator } from "../connection/compatibility.ts";

export function workerOverviewKey(member: EnvironmentProject) {
  return JSON.stringify([
    member.environmentId,
    member.id,
    member.coordinator?.threadId,
    member.updatedAt,
  ]);
}

type WorkerTarget = Pick<
  ProjectWorker,
  "environmentId" | "threadId" | "title" | "pendingDecision" | "pendingUserActionOwner"
>;
type Connections = ReadonlyMap<EnvironmentId, { readonly connection: { readonly phase: string } }>;

function workerDestination(worker: WorkerTarget, host: EnvironmentId) {
  const owner = worker.pendingDecision ?? worker.pendingUserActionOwner;
  return {
    environmentId: owner?.environmentId ?? worker.environmentId ?? host,
    threadId: owner?.threadId ?? worker.threadId,
  };
}

export function memoryLocation(file: ProjectMemoryFile, host: string) {
  return file.storagePath ? `${host} · ${file.storagePath}` : undefined;
}

export function projectWorkerTarget(
  viaEnvironmentId: EnvironmentId,
  worker: WorkerTarget,
  presentations: Connections,
  linked?: ReadonlySet<EnvironmentId>,
) {
  let thread = workerDestination(worker, viaEnvironmentId);
  const host = worker.environmentId;
  if (
    host &&
    thread.environmentId !== host &&
    thread.environmentId !== viaEnvironmentId &&
    presentations.get(thread.environmentId)?.connection.phase !== "connected"
  ) {
    // Peer relays only follow one link. The worker can relay its own child when
    // connected, otherwise the coordinator needs its own link to that child.
    if (presentations.get(host)?.connection.phase === "connected") viaEnvironmentId = host;
    else if (!linked?.has(thread.environmentId))
      thread = { environmentId: host, threadId: worker.threadId };
  }
  const { environmentId } = thread;
  const own = presentations.get(environmentId);
  const route = resolveLinkedThreadOpen({
    viaEnvironmentId,
    environmentId,
    own: own && { connected: own.connection.phase === "connected" },
    linked: true,
  });
  return route === "linked"
    ? {
        kind: "linked" as const,
        ...thread,
        viaEnvironmentId,
        label: environmentId,
        title:
          thread.threadId === worker.threadId && environmentId === worker.environmentId
            ? worker.title
            : thread.threadId,
      }
    : { kind: "thread" as const, ...thread };
}

export async function readProjectWorkerTarget(
  host: EnvironmentId,
  worker: WorkerTarget,
  presentations: Connections,
  registry: AtomRegistry.AtomRegistry,
  peers: Pick<ReturnType<typeof createPeerLinkEnvironmentAtoms>, "names">,
) {
  const target = projectWorkerTarget(host, worker, presentations);
  const owner = workerDestination(worker, host);
  if (target.environmentId === owner.environmentId) return target;
  const names = await executeAtomQuery(registry, peers.names({ environmentId: host, input: {} }), {
    label: "project worker links",
    refresh: true,
    reportFailure: false,
  });
  if (names._tag === "Failure") return target;
  return projectWorkerTarget(
    host,
    worker,
    presentations,
    new Set(names.value.links.map((link) => link.environmentId)),
  );
}

export function workerIdentity(worker: ProjectWorker, project: EnvironmentProject) {
  const host = worker.environmentId ?? project.environmentId;
  const owner = workerDestination(worker, host);
  const identity = `${host.slice(-8)} / ${worker.threadId.slice(-8)}`;
  if (owner.threadId === worker.threadId && owner.environmentId === host) return identity;
  const destination = `${owner.environmentId.slice(-8)} / ${owner.threadId.slice(-8)}`;
  return identity === destination
    ? `${host} / ${worker.threadId} → ${owner.environmentId} / ${owner.threadId}`
    : `${identity} → ${destination}`;
}

export function coordinatorChoices(
  ref: ScopedProjectRef,
  threads: readonly EnvironmentThreadShell[],
  search = "",
  configured?: EnvironmentThreadShell | null,
) {
  const query = search.trim().toLowerCase();
  const candidates =
    configured &&
    !threads.some(
      (thread) => thread.id === configured.id && thread.environmentId === configured.environmentId,
    )
      ? [configured, ...threads]
      : threads;
  return candidates.filter(
    (thread) =>
      thread.environmentId === ref.environmentId &&
      isProjectCoordinatorCandidate(thread, ref.projectId) &&
      (!query ||
        thread.title.toLowerCase().includes(query) ||
        thread.id.toLowerCase().includes(query)),
  );
}

export function coordinatorChoiceLabel(thread: EnvironmentThreadShell) {
  return `${thread.id.slice(-8)} · ${thread.title}`;
}

export function overviewKey(member: EnvironmentProject) {
  return JSON.stringify([member.environmentId, member.id]);
}

export function coordinatorThreshold(value: string) {
  const tokens = Number(value);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

export function memoryFiles(file: ProjectMemoryFile | null) {
  return ["INSTRUCTIONS.md", "MEMORY.md", ...(file?.topics ?? [])];
}

export function workerGroups(workers: readonly ProjectWorker[], candidates = false) {
  if (candidates) return [{ state: "available", label: msg`Available threads`, rows: workers }];
  return (
    [
      ["working", msg`Working`],
      ["waiting", msg`Waiting on you`],
      ["failed", msg`Failed`],
      ["review", msg`Ready for review`],
      ["idle", msg`Idle & Resolved`],
    ] as const
  ).map(([state, label]) => ({
    state,
    label,
    rows: workers.filter((worker) => worker.state === state),
  }));
}

// All mounts share the open file, but only dirty drafts survive the last unmount.
const openFiles = Atom.family((_project: string) =>
  Atom.make<{ readonly file: ProjectMemoryFile | null }>({ file: null }),
);
interface DraftVersion {
  readonly text: string;
}
interface MemoryDraft {
  readonly file: ProjectMemoryFile;
  readonly edit: DraftVersion;
  readonly saving: DraftVersion | null;
  readonly error?: string | undefined;
}
const memoryDrafts = Atom.family((_project: string) =>
  Atom.make<MemoryDraft | null>(null).pipe(Atom.keepAlive),
);

export function createProjectOverview(
  registry: AtomRegistry.AtomRegistry,
  commands: {
    [Key in "update" | "readMemory" | "writeMemory"]: Pick<
      ReturnType<typeof createProjectEnvironmentAtoms>[Key],
      "label" | "run"
    >;
  },
  { environmentId, projectId }: ScopedProjectRef,
) {
  const key = JSON.stringify([environmentId, projectId]);
  const savedDraft = memoryDrafts(key);
  const openFile = openFiles(key);
  const local = Atom.make({ busy: false, error: null as string | null, editorVersion: 0 });
  const state = Atom.make((get) => {
    const current = get(local);
    const pending = get(savedDraft);
    const opened = get(openFile).file;
    const file = pending?.file ?? opened;
    const saving = pending?.saving != null;
    return {
      ...current,
      file,
      draft: pending?.edit.text ?? file?.content ?? "",
      error: pending?.error ?? current.error,
      saving,
      busy: current.busy || saving,
    };
  });
  const perform = async <Value>(
    run: () => Promise<AtomCommandResult<Value, unknown>>,
    success: (value: Value) => void,
  ) => {
    if (registry.get(state).busy) return;
    registry.update(local, (current) => ({ ...current, busy: true, error: null }));
    const result = await run();
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      registry.update(local, (current) => ({
        ...current,
        busy: false,
        error: errorDisplayMessage(cause) ?? String(cause),
      }));
      return;
    }
    success(result.value);
    registry.update(local, (current) => ({ ...current, busy: false }));
  };
  const options = { reportFailure: false };
  return {
    state,
    configure: (coordinator: ProjectCoordinator | null) =>
      perform(
        () =>
          runAtomCommand(
            registry,
            commands.update,
            { environmentId, input: { projectId, coordinator } },
            options,
          ),
        () => undefined,
      ),
    open: (name: string) => {
      if (registry.get(savedDraft) || registry.get(state).busy) return;
      // A later selection or edit on any mount supersedes this read.
      const selection = { file: registry.get(openFile).file };
      registry.set(openFile, selection);
      return perform(
        () =>
          runAtomCommand(
            registry,
            commands.readMemory,
            { environmentId, input: { projectId, name } },
            options,
          ),
        (file) => {
          if (registry.get(openFile) !== selection || registry.get(savedDraft)) return;
          registry.set(openFile, { file });
          registry.update(local, (current) => ({
            ...current,
            editorVersion: current.editorVersion + 1,
          }));
        },
      );
    },
    edit: (draft: string) => {
      const { file, busy, saving } = registry.get(state);
      if (!file || file.truncated || (busy && !saving)) return;
      registry.set(openFile, { file });
      const submitted = registry.get(savedDraft)?.saving ?? null;
      const edit = submitted?.text === draft ? submitted : { text: draft };
      registry.set(
        savedDraft,
        !submitted && draft === file.content ? null : { file, edit, saving: submitted },
      );
    },
    discard: () => {
      const { file, busy, editorVersion } = registry.get(state);
      if (busy) return;
      registry.set(openFile, { file });
      registry.set(savedDraft, null);
      registry.set(local, { busy: false, editorVersion: editorVersion + 1, error: null });
    },
    save: async () => {
      const pending = registry.get(savedDraft);
      if (!pending || registry.get(state).busy) return;
      const { file, edit: submitted } = pending;
      registry.set(savedDraft, { file, edit: submitted, saving: submitted });
      registry.update(local, (current) => ({ ...current, error: null }));
      const result = await runAtomCommand(
        registry,
        commands.writeMemory,
        {
          environmentId,
          input: { projectId, name: file.name, revision: file.revision, content: submitted.text },
        },
        options,
      );
      const latest = registry.get(savedDraft);
      if (latest?.saving !== submitted) return;
      if (result._tag === "Failure") {
        const cause = squashAtomCommandFailure(result);
        const error = errorDisplayMessage(cause) ?? String(cause);
        registry.set(
          savedDraft,
          latest.edit.text === file.content ? null : { ...latest, saving: null, error },
        );
        if (latest.edit.text === file.content)
          registry.update(local, (current) => ({ ...current, error }));
        return;
      }
      registry.set(openFile, { file: result.value });
      registry.set(
        savedDraft,
        latest.edit === submitted ? null : { ...latest, file: result.value, saving: null },
      );
    },
  };
}

export function coordinatorForm(current: EnvironmentProject["coordinator"]) {
  return {
    source: JSON.stringify(current),
    selected: current?.threadId,
    threshold: String(current?.tokenThreshold ?? 120000),
    expiry: current?.rolloverOnCacheExpiry ?? false,
  };
}

interface WorkerState {
  readonly candidates: boolean;
  readonly workers: readonly ProjectWorker[] | null;
  readonly nextCursor: ProjectWorkerCursor | null;
  readonly busy: boolean;
  readonly error: string | null;
}

export function createProjectWorkers(
  registry: AtomRegistry.AtomRegistry,
  command: Pick<ReturnType<typeof createProjectEnvironmentAtoms>["workers"], "label" | "run">,
  shells: Atom.Atom<readonly EnvironmentThreadShell[]>,
  { environmentId, id: projectId, coordinator, updatedAt }: EnvironmentProject,
) {
  const coordinatorId = coordinator?.threadId;
  const state = Atom.make<WorkerState>({
    candidates: false,
    workers: null,
    nextCursor: null,
    busy: false,
    error: null,
  });
  const patch = (next: Partial<WorkerState>) =>
    registry.update(state, (current) => ({ ...current, ...next }));
  let loadedPages = 1;
  let pending = false;
  let generation = 0;
  const refresh = async (older = false): Promise<void> => {
    if (!coordinatorId) return;
    const prior = registry.get(state);
    if (prior.busy) {
      pending = true;
      return;
    }
    const request = generation;
    if (older && !prior.nextCursor) return;
    let cursor = older ? prior.nextCursor : null;
    const rows = older ? [...(prior.workers ?? [])] : [];
    const pages = older ? 1 : loadedPages;
    patch({ busy: true, error: null });
    for (let page = 1; page <= pages; page++) {
      const result = await runAtomCommand(
        registry,
        command,
        {
          environmentId,
          input: {
            projectId,
            projectRevision: updatedAt,
            coordinatorId,
            ...(prior.candidates ? { candidates: true } : {}),
            ...(cursor ? { cursor } : {}),
          },
        },
        { reportFailure: false },
      );
      if (request !== generation) return;
      if (result._tag === "Failure") {
        const cause = squashAtomCommandFailure(result);
        patch({ busy: false, error: errorDisplayMessage(cause) ?? String(cause) });
        break;
      }
      rows.push(...result.value.workers);
      cursor = result.value.nextCursor;
      if (cursor && page < pages) continue;
      loadedPages = older ? loadedPages + 1 : page;
      const unique = new Map(
        rows.map((row) => [JSON.stringify([row.environmentId, row.threadId]), row]),
      );
      patch({ busy: false, workers: [...unique.values()], nextCursor: cursor });
      break;
    }
    if (pending) {
      pending = false;
      await refresh();
    }
  };
  const showCandidates = (candidates: boolean) => {
    if (registry.get(state).busy) return;
    loadedPages = 1;
    patch({ candidates, workers: null, nextCursor: null });
    return refresh();
  };
  const setLinked = async (
    update: Pick<ReturnType<typeof createProjectEnvironmentAtoms>["update"], "label" | "run">,
    row: ProjectWorker,
    linked: boolean,
  ) => {
    if (!coordinatorId || registry.get(state).busy) return;
    const request = generation;
    patch({ busy: true, error: null });
    const worker = {
      coordinatorId,
      threadId: row.threadId,
      environmentId: row.environmentId,
      linked,
    };
    const result = await runAtomCommand(
      registry,
      update,
      { environmentId, input: { projectId, worker } },
      { reportFailure: false },
    );
    if (request !== generation) return;
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      patch({ busy: false, error: errorDisplayMessage(cause) ?? String(cause) });
      return;
    }
    pending = false;
    patch({ busy: false });
    await showCandidates(false);
  };
  const watch = () => {
    const id = coordinatorId;
    if (!id) return;
    // Subscribe only while the panel is visible. Coalesce shell bursts and
    // ignore transcript deltas on unrelated threads.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changes = Atom.make((get) => {
      const { workers, candidates, nextCursor } = get(state);
      const roots = new Set([id]);
      if (!candidates) {
        for (const row of workers ?? []) {
          if (!row.environmentId) roots.add(row.threadId);
        }
      }
      return JSON.stringify(
        get(shells).flatMap((thread) =>
          thread.environmentId === environmentId &&
          (roots.has(thread.id) ||
            roots.has(thread.lineage.rootThreadId) ||
            (thread.lineage.parentThreadId && roots.has(thread.lineage.parentThreadId)) ||
            // A separately linked remote worker can outlive its local delegator's membership.
            (thread.projectId === projectId && thread.remoteTaskRevision !== undefined) ||
            // Independent links outside the loaded page have no coordinator lineage.
            (!candidates &&
              nextCursor &&
              thread.projectId === projectId &&
              (threadRuntimeIsActive(thread.runtime) ||
                thread.hasPendingApprovals ||
                thread.hasPendingUserInput ||
                thread.pendingSubagentRequest ||
                thread.hasActionableProposedPlan ||
                thread.pendingBackgroundTasks.length ||
                thread.runningSubagentCount ||
                thread.remoteWorking)))
            ? [
                [
                  thread.id,
                  // Older hosts only advance the local delegator's timestamp on remote decisions.
                  thread.remoteTaskRevision,
                  thread.id === id || (thread.runningSubagentCount && !thread.remoteTaskRevision)
                    ? thread.updatedAt
                    : null,
                  thread.title,
                  thread.runtime?.status,
                  thread.hasPendingApprovals,
                  thread.hasPendingUserInput,
                  thread.pendingUserInputAt,
                  thread.pendingSubagentRequest,
                  thread.hasActionableProposedPlan,
                  thread.pendingBackgroundTasks.length,
                  thread.pendingBackgroundTasks.find((task) => task.needsUserAction)?.description,
                  thread.settledAt,
                  thread.archivedAt,
                  thread.runningSubagentCount,
                  visibleThreadPullRequests(thread.pullRequests).at(-1)?.url,
                  thread.linkedPullRequest?.url,
                  thread.branchPullRequest?.url,
                ],
              ]
            : [],
        ),
      );
    });
    const stop = registry.subscribe(changes, () => {
      // oxlint-disable-next-line effecttsgo/global-timers -- Atom subscriptions run outside an Effect runtime.
      timer ??= setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 500);
    });
    void refresh();
    return () => {
      generation++;
      pending = false;
      if (timer !== undefined) clearTimeout(timer);
      stop();
      patch({ busy: false });
    };
  };
  return { state, watch, refresh, showCandidates, setLinked };
}
