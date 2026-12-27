import type { AiMemoryEntry, AiMemoryDocument } from "@t3tools/contracts/aiMemory";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ExternalCliSessionSummary,
  SessionImportListResult,
} from "@t3tools/contracts/sessionImport";
import { formatBytes } from "@t3tools/shared/formatBytes";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import {
  atomCommandFailureMessage,
  runAtomCommand,
  type AtomCommandResult,
} from "./state/runtime.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";
import { destination } from "./sessionImport.ts";

export function memoryGroups(entries: readonly AiMemoryEntry[], search: string) {
  const needle = search.toLowerCase().trim();
  return (["project", "global"] as const).flatMap((scope) => {
    const files = entries.filter(
      (e) =>
        e.scope === scope &&
        [e.source, e.filePath, e.projectPath, e.preview].join(" ").toLowerCase().includes(needle),
    );
    return files.length ? [{ scope, files }] : [];
  });
}
export function memoryDetail(e: AiMemoryEntry) {
  return [formatBytes(e.sizeBytes), new Intl.DateTimeFormat().format(Date.parse(e.updatedAt))].join(
    " · ",
  );
}
type State = {
  busy: boolean;
  error: string | null;
  sessions: typeof SessionImportListResult.Type.sessions;
  projects: typeof SessionImportListResult.Type.projects;
  entries: readonly AiMemoryEntry[];
  document: AiMemoryDocument | null;
  draft: string | null;
};
export function createProviderLibrary(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  server: ReturnType<typeof createServerEnvironmentAtoms>,
  mode: "sessions" | "memory",
  m: M,
) {
  let state: State = {
    busy: false,
    error: null,
    sessions: [],
    projects: [],
    entries: [],
    document: null,
    draft: null,
  };
  const listeners = new Set<() => void>();
  function update(patch: Partial<State>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  async function request<A>(
    execute: () => Promise<AtomCommandResult<A, unknown>>,
    success: (value: A) => Partial<State>,
  ) {
    if (state.busy) return;
    update({ busy: true, error: null });
    const result = await execute();
    update({
      busy: false,
      ...(result._tag === "Success"
        ? success(result.value)
        : { error: atomCommandFailureMessage(result, m) }),
    });
  }
  const options = { reportFailure: false };
  function refresh() {
    if (mode === "sessions") {
      if (!registry.get(server.sessionImportList.permissionAtom(environmentId)))
        return update({ error: m(msg("Filesystem access required.")) });
      return request(
        () =>
          runAtomCommand(registry, server.sessionImportList, { environmentId, input: {} }, options),
        (result) => result,
      );
    }
    if (!registry.get(server.aiMemoryList.permissionAtom(environmentId)))
      return update({ error: m(msg("Filesystem access required.")) });
    return request(
      () => runAtomCommand(registry, server.aiMemoryList, { environmentId, input: {} }, options),
      (result) => ({ ...result, document: null, draft: null }),
    );
  }
  let started = false;
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!started) {
        started = true;
        void refresh();
      }
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    open(entry: AiMemoryEntry) {
      return request(
        () =>
          runAtomCommand(
            registry,
            server.aiMemoryRead,
            { environmentId, input: { id: entry.id } },
            options,
          ),
        (document) => ({ document, draft: null }),
      );
    },
    close() {
      update({ document: null, draft: null, error: null });
    },
    edit(draft: string | null) {
      update({ draft });
    },
    save() {
      const { document, draft } = state;
      if (
        !document ||
        draft === null ||
        !document.entry.editable ||
        !registry.get(server.aiMemoryWrite.permissionAtom(environmentId))
      )
        return;
      const input = { id: document.entry.id, content: draft, expectedMtimeMs: document.mtimeMs };
      return request(
        () => runAtomCommand(registry, server.aiMemoryWrite, { environmentId, input }, options),
        (saved) => ({
          document: saved,
          draft: null,
          entries: state.entries.map((e) => (e.id === input.id ? saved.entry : e)),
        }),
      );
    },
    remove(doc: AiMemoryDocument) {
      if (
        !doc.entry.editable ||
        doc !== state.document ||
        !registry.get(server.aiMemoryDelete.permissionAtom(environmentId))
      )
        return;
      const input = { id: doc.entry.id, expectedMtimeMs: doc.mtimeMs };
      return request(
        () => runAtomCommand(registry, server.aiMemoryDelete, { environmentId, input }, options),
        () => ({
          document: null,
          draft: null,
          entries: state.entries.filter((e) => e.id !== input.id),
        }),
      );
    },
    importSession(
      session: ExternalCliSessionSummary,
      selected: ProjectId | null,
      onOpen: (threadId: ThreadId) => void,
    ) {
      if (session.alreadyImportedThreadId) return onOpen(session.alreadyImportedThreadId);
      const target = destination(state.projects, session, selected);
      if (!target)
        return update({
          error: m(msg("Select a destination project or add the session folder first.")),
        });
      if (!registry.get(server.sessionImportImport.permissionAtom(environmentId))) return;
      const input = {
        projectId: target.id,
        provider: session.provider,
        sessionId: session.sessionId,
      };
      return request(
        () =>
          runAtomCommand(registry, server.sessionImportImport, { environmentId, input }, options),
        ({ threadId }) => {
          if (listeners.size) onOpen(threadId);
          return {
            sessions: state.sessions.map((s) =>
              s.id === session.id ? { ...s, alreadyImportedThreadId: threadId } : s,
            ),
          };
        },
      );
    },
  };
}
