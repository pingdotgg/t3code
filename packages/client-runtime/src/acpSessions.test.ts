import {
  type AcpRegistryListSessionsResult,
  type AcpRegistrySession,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { createAcpSessionList } from "./acpSessions.ts";

it("lists a session once when the agent repeats it on a later page", async () => {
  const session = (sessionId: string): AcpRegistrySession => ({
    sessionId,
    cwd: "/work",
    additionalDirectories: [],
    title: sessionId,
    updatedAt: null,
    importedThreadId: null,
  });
  const page = (ids: ReadonlyArray<string>, nextCursor: string | null) => ({
    sessions: ids.map(session),
    nextCursor,
    canLoad: true,
    canResume: true,
    canDelete: true,
  });
  const pages: Record<string, AcpRegistryListSessionsResult> = {
    first: page(["a", "b"], "next"),
    next: page(["b", "c"], null),
  };
  const list = createAcpSessionList({
    environmentId: EnvironmentId.make("environment"),
    instanceId: ProviderInstanceId.make("agent"),
    projectId: ProjectId.make("project"),
  });
  const load = (cursor?: string) =>
    list.load(async ({ input }) => AsyncResult.success(pages[input.cursor ?? "first"]!), cursor);

  await load();
  await load(list.getState().nextCursor!);
  expect(list.getState().sessions.map(({ sessionId }) => sessionId)).toEqual(["a", "b", "c"]);
});
