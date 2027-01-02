import {
  type AcpRegistryListSessionsResult,
  type AcpRegistrySession,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createAcpSessionList, needsAcpSessionImport } from "./acpSessions.ts";

const session = (sessionId: string): AcpRegistrySession => ({
  sessionId,
  cwd: "/work",
  additionalDirectories: [],
  title: sessionId,
  updatedAt: null,
  importedThreadId: null,
});
const page = (
  ids: ReadonlyArray<string>,
  nextCursor: string | null,
): AcpRegistryListSessionsResult => ({
  sessions: ids.map(session),
  nextCursor,
  canLoad: true,
  canResume: true,
  canDelete: true,
});
const makeList = () =>
  createAcpSessionList({
    environmentId: EnvironmentId.make("environment"),
    instanceId: ProviderInstanceId.make("agent"),
    projectId: ProjectId.make("project"),
  });

it("lists a session once when the agent repeats it on a later page", async () => {
  const pages: Record<string, AcpRegistryListSessionsResult> = {
    first: page(["a", "b"], "next"),
    next: page(["b", "c"], null),
  };
  const list = makeList();
  const load = (cursor?: string) =>
    list.load(async ({ input }) => AsyncResult.success(pages[input.cursor ?? "first"]!), cursor);

  await load();
  await load(list.getState().nextCursor!);
  expect(list.getState().sessions.map(({ sessionId }) => sessionId)).toEqual(["a", "b", "c"]);
});

it("keeps a list empty that was cleared while it loaded", async () => {
  const list = makeList();
  const pending = Promise.withResolvers<AcpRegistryListSessionsResult>();
  const loading = list.load(async () => AsyncResult.success(await pending.promise));
  list.clear();
  pending.resolve(page(["of the signed-out account"], "next"));
  await loading;
  expect(list.getState()).toMatchObject({ sessions: [], nextCursor: null, loading: false });
});

it.each([
  { canLoad: true, needsImport: true },
  { canLoad: false, needsImport: false },
])(
  "asks for a missing history again only from an agent that has one (canLoad $canLoad)",
  ({ canLoad, needsImport }) => {
    const nativeSessions = { canList: true, canLoad, canResume: true };
    const imported = {
      importedThreadId: ThreadId.make("thread"),
      nativeHistoryPending: true,
    };
    expect(needsAcpSessionImport(imported, { nativeSessions })).toBe(needsImport);
    expect(needsAcpSessionImport(session("new"), { nativeSessions })).toBe(true);
  },
);
