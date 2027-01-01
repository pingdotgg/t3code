import { threadKey } from "@t3tools/client-runtime/state/entities";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it, vi } from "vite-plus/test";
import { resolveThreadStatusPill } from "./components/Sidebar.logic";
import { resolveProfileBadges } from "./components/sidebar/SidebarProfileBar";
import {
  resolveSidebarRouteReveal,
  type SidebarRouteReveal,
} from "./components/sidebar/routeReveal";
import {
  decodeSidebarProfiles,
  effectiveSidebarProjectScopeKeys,
  resolveSidebarProfileScopeMode,
  selectSidebarProfile,
  useSidebarProfilesStore,
  type SidebarProfile,
} from "./sidebarProfilesStore";
import { makeThreadFixture } from "./test-fixtures";
import { useUiStateStore } from "./uiStateStore";

const work: SidebarProfile = { id: "work", name: "Work", color: "blue", projectKeys: ["api"] };

it("recovers valid profiles without restoring duplicate entries, invalid keys or stale selections", () => {
  const raw = JSON.stringify({
    profiles: [
      null,
      { id: "broken", name: " " },
      { ...work, color: "unknown", projectKeys: [" api ", null, "", 5, "api"] },
      work,
    ],
    activeProfileId: "broken",
  });
  expect(decodeSidebarProfiles(raw)).toEqual({
    profiles: [{ ...work, color: "gray" }],
    activeProfileId: null,
  });
  expect(decodeSidebarProfiles("{")).toEqual({ profiles: [], activeProfileId: null });
});

it("persists membership and selection together, leaving edit requests in memory", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: { setItem: (key: string, value: string) => storage.set(key, value) },
  });
  using stack = new DisposableStack();
  stack.defer(() => vi.unstubAllGlobals());
  const profiles = useSidebarProfilesStore.getState();
  stack.defer(() => useSidebarProfilesStore.setState(profiles, true));
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["legacy"] });
  const profile = profiles.createProfile(["api"]);
  profiles.requestEditProfile(profile.id);
  profiles.updateProfile(profile.id, {
    name: " Work ",
    color: "blue",
    projectKeys: ["api", "web"],
  });
  expect(
    effectiveSidebarProjectScopeKeys(
      useSidebarProfilesStore.getState(),
      useUiStateStore.getState().sidebarProjectScopeKeys,
    ),
  ).toEqual(["api", "web"]);
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(["legacy"]);
  const raw = storage.get("t3code:sidebar-profiles:v1")!;
  expect(JSON.parse(raw)).not.toHaveProperty("pendingEditProfileId");
  expect(decodeSidebarProfiles(raw)).toEqual({
    profiles: [{ ...work, id: profile.id, projectKeys: ["api", "web"] }],
    activeProfileId: profile.id,
  });
  selectSidebarProfile(null);
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
  expect(
    effectiveSidebarProjectScopeKeys(
      useSidebarProfilesStore.getState(),
      useUiStateStore.getState().sidebarProjectScopeKeys,
    ),
  ).toEqual([]);
  selectSidebarProfile(profile.id);
  expect(
    effectiveSidebarProjectScopeKeys(
      useSidebarProfilesStore.getState(),
      useUiStateStore.getState().sidebarProjectScopeKeys,
    ),
  ).toEqual(["api", "web"]);
  const versionBeforeWidening = useSidebarProfilesStore.getState().selectionVersion;
  selectSidebarProfile(null, { resetScroll: false, settleRouteReveal: false });
  expect(useSidebarProfilesStore.getState().selectionVersion).toBe(versionBeforeWidening);
  selectSidebarProfile(profile.id);
  profiles.deleteProfile(profile.id);
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([]);
  expect(useSidebarProfilesStore.getState().activeProfileId).toBeNull();
});

it("keeps unavailable profiles scoped until a route reveal leaves the profile", () => {
  const base = { activeProfile: null, scopedProjectKeys: null, revealWidensScope: false };
  expect(resolveSidebarProfileScopeMode(base).kind).toBe("all");
  expect(
    resolveSidebarProfileScopeMode({ ...base, scopedProjectKeys: new Set(["local:api"]) }).kind,
  ).toBe("ad-hoc-scope");
  expect(
    resolveSidebarProfileScopeMode({ ...base, activeProfile: { ...work, projectKeys: [] } }).kind,
  ).toBe("empty-profile");
  expect(resolveSidebarProfileScopeMode({ ...base, activeProfile: work })).toEqual({
    kind: "profile",
    profile: work,
  });
  expect(
    resolveSidebarProfileScopeMode({ ...base, activeProfile: work, revealWidensScope: true }).kind,
  ).toBe("all");
});

it("rolls up listed, awake threads and gives Needs you priority over failures, results and work", () => {
  const now = "2026-03-09T10:05:00.000Z";
  const earlier = "2026-03-09T10:00:00.000Z";
  const run = {
    runId: RunId.make("1"),
    assistantMessageId: null,
    requestedAt: earlier,
    startedAt: earlier,
    completedAt: now,
  };
  const baseRuntime = {
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    lastErrorClass: null,
    lastErrorCode: null,
    usageLimitResetAt: null,
    updatedAt: now,
  };
  const working = makeThreadFixture({ remoteWorking: true });
  const done = makeThreadFixture({
    latestRun: { ...run, status: "completed" },
    runtime: { ...baseRuntime, status: "completed" },
  });
  const failed = makeThreadFixture({
    latestRun: { ...run, status: "failed" },
    runtime: { ...baseRuntime, status: "failed" },
  });
  const question = makeThreadFixture({
    hasPendingUserInput: true,
    pendingBackgroundTasks: [
      {
        taskId: "login",
        kind: "command",
        description: "Sign in",
        awaited: true,
        needsUserAction: true,
      },
    ],
  });
  const hidden = ThreadId.make("hidden");
  const home = ThreadId.make("home");
  const threads = [
    working,
    makeThreadFixture({ remoteWorking: true, snoozedUntil: "2026-03-10T10:00:00.000Z" }),
    makeThreadFixture({ hasPendingApprovals: true, archivedAt: earlier }),
    makeThreadFixture({ hasPendingApprovals: true, id: hidden }),
    makeThreadFixture({ hasPendingApprovals: true, id: home }),
  ];
  const badges = () =>
    resolveProfileBadges({
      profiles: [work, { ...work, id: "other", projectKeys: ["web"] }],
      projectGroupByKey: new Map([
        [`${working.environmentId}:${working.projectId}`, { projectKey: "api" }],
      ]),
      threads,
      now,
      delegatedUnderParent: new Set([
        threadKey({ environmentId: working.environmentId, threadId: hidden }),
      ]),
      homeThread: { environmentId: working.environmentId, threadId: home },
      lastVisitedAt: () => earlier,
    });
  expect(badges().get("work")).toMatchObject({ kind: "working", pulse: true, working: 1 });
  threads.push(done);
  expect(badges().get("work")?.kind).toBe("done");
  threads.push(failed);
  expect(badges().get("work")?.kind).toBe("failed");
  threads.push(question);
  const pill = resolveThreadStatusPill({ thread: question });
  expect(pill?.label).toBe("Needs you");
  const result = badges();
  expect(result.get("work")).toMatchObject({
    kind: "attention",
    attention: 1,
    failed: 1,
    done: 1,
    working: 1,
    dotClass: pill?.dotClass,
    pulse: false,
  });
  expect(result.get(null)).toEqual(result.get("work"));
  expect(result.has("other")).toBe(false);
});

it("settles a pending route reveal when the user switches profiles explicitly", () => {
  const thread = makeThreadFixture();
  const routeKey = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
  const other = makeThreadFixture({ id: ThreadId.make("other-thread") });
  const otherKey = threadKey({ environmentId: other.environmentId, threadId: other.id });
  const reveal: SidebarRouteReveal = { observedKey: null, pendingKey: null };
  const narrowScope = new Set(["local:other-project"]);
  const base = {
    reveal,
    routeKeyInPlace: false,
    isSearching: false,
    delegatedUnderParent: new Set<string>(),
    findThread: (key: string) => (key === routeKey ? thread : key === otherKey ? other : undefined),
  };

  expect(
    resolveSidebarRouteReveal({
      ...base,
      routeKey,
      scopedProjectKeys: null,
      profileSelectionVersion: 0,
    }),
  ).toEqual({ pendingKey: routeKey, hiddenThread: null });

  expect(
    resolveSidebarRouteReveal({
      ...base,
      routeKey,
      scopedProjectKeys: narrowScope,
      profileSelectionVersion: 1,
    }),
  ).toEqual({ pendingKey: null, hiddenThread: null });

  expect(
    resolveSidebarRouteReveal({
      ...base,
      routeKey: otherKey,
      scopedProjectKeys: narrowScope,
      profileSelectionVersion: 1,
    }),
  ).toEqual({ pendingKey: otherKey, hiddenThread: other });
});
