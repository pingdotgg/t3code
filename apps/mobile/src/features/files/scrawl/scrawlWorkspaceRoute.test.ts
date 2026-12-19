import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { submittedThreadParams } from "../../threads/thread-route-state";
import { matchesScrawlOrigin, scrawlLocation, scrawlPageInspector } from "./scrawlWorkspaceRoute";

const origin = { environmentId: EnvironmentId.make("host"), threadId: ThreadId.make("chat") };
const thread = { key: "detail", name: "Thread", params: origin };

it("keeps a walkthrough in its thread across files and review, even when detail keys are reused", () => {
  const submitted = { ...thread, params: submittedThreadParams("host", "chat") };
  const first = scrawlLocation(submitted);
  expect(first?.thread).toEqual(origin);
  for (const name of ["ThreadFiles", "ThreadReview"]) {
    expect(matchesScrawlOrigin(scrawlLocation({ ...thread, name }), origin)).toBe(true);
  }
  for (const params of [
    { ...origin, environmentId: "other" },
    { ...origin, threadId: "other" },
  ]) {
    const next = scrawlLocation({ ...thread, params });
    expect(next?.key).toBeDefined();
    expect(next?.key).not.toBe(first?.key);
    expect(matchesScrawlOrigin(next, origin)).toBe(false);
  }
});

it("rejects a leftover thread identity when the page actually shows a draft, preview or override", () => {
  for (const extra of [
    { draft: { projectId: "p" } },
    { inspector: { type: "thread", ...origin, threadId: "other" } },
    { inspector: { type: "device" } },
    { threadId: ["chat", "other"] },
    { environmentId: " host" },
    { threadId: "" },
    { threadIds: ["chat", "other"] },
    { prompt: "unsent" },
  ]) {
    expect(scrawlLocation({ ...thread, params: { ...origin, ...extra } })).toBeNull();
  }
  expect(
    scrawlLocation({ ...thread, name: "ThreadFiles", params: { ...origin, cwd: "/elsewhere" } }),
  ).toBeNull();
  expect(scrawlLocation({ ...thread, state: { routes: [thread] } })).toBeNull();
  expect(scrawlPageInspector("ThreadFiles", "route")).toBe(true);
  expect(scrawlPageInspector("ThreadReview", "changes")).toBe(true);
  expect(scrawlPageInspector("Thread", "preview")).toBe(false);
  expect(scrawlPageInspector("ThreadFiles", "agents")).toBe(false);
});

it("requires an explicit destination for pages without a thread and keeps issue and PR captures on their host", () => {
  const project = { environmentId: "host", projectId: "project" };
  for (const route of [
    {
      key: "detail",
      name: "Issue",
      params: { ...project, tracker: "github", scope: "a/b", issueKey: "42" },
    },
    { key: "detail", name: "PullRequest", params: { ...project, repository: "a/b", number: 42 } },
  ]) {
    const current = scrawlLocation(route);
    expect(current?.thread).toBeNull();
    expect(matchesScrawlOrigin(current, origin)).toBe(true);
    expect(
      matchesScrawlOrigin(current, { ...origin, environmentId: EnvironmentId.make("other") }),
    ).toBe(false);
    const changed = scrawlLocation({ ...route, params: { ...route.params, projectId: "changed" } });
    expect(changed?.key).not.toBe(current?.key);
    expect(
      scrawlLocation({ ...route, params: { ...route.params, environmentId: undefined } }),
    ).toBeNull();
    expect(scrawlLocation({ ...route, params: { ...route.params, threadId: "chat" } })).toBeNull();
  }
  for (const name of ["Home", "SettingsAppearance", "SettingsKeyboard", "SettingsLanguage"]) {
    expect(scrawlLocation({ name, key: name })).toMatchObject({
      thread: null,
      environmentId: null,
    });
  }
});

it("defaults unknown, private and malformed pages to unavailable", () => {
  for (const name of [
    "SettingsAuth",
    "SettingsProviderAccounts",
    "SettingsDiagnostics",
    "ThreadTerminal",
    "ThreadAttachment",
    "ThreadFile",
    "ThreadBrowserPreview",
    "LinkedThread",
    "NewScreen",
  ]) {
    expect(scrawlLocation({ ...thread, name })).toBeNull();
  }
  expect(scrawlLocation(undefined)).toBeNull();
  expect(
    scrawlLocation({ key: "issues", name: "Issue", params: { environmentId: "host" } }),
  ).toBeNull();
  expect(matchesScrawlOrigin(null, origin)).toBe(false);
});
