import { describe, expect, it } from "@effect/vitest";

import { parseAppLink } from "./appLinks.ts";
import { issueRouteKey } from "./issueRouteKey.ts";
import { notificationLinkFromBody } from "./notificationLinks.ts";

describe("parseAppLink", () => {
  it("maps apps/mobile paths across t3nitro, t3code, and https://app.t3.codes", () => {
    expect(parseAppLink("t3nitro://threads/env%201/thread-1")).toEqual({
      kind: "thread",
      environmentId: "env 1",
      threadId: "thread-1",
    });
    expect(parseAppLink("t3code://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("t3code-dev://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("t3code-preview://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("https://app.t3.codes/threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(
      parseAppLink("t3nitro-dev://pull-requests/env/proj/acme%2Fapp/42?host=github.com"),
    ).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
      host: "github.com",
    });
    expect(parseAppLink("t3nitro://settings/environments/env")).toEqual({
      kind: "settings",
      screen: { name: "Environment", environmentId: "env" },
    });
    expect(parseAppLink("t3nitro://workflows")).toEqual({ kind: "workflows" });
    expect(parseAppLink("t3nitro://workflows/env/run")).toEqual({
      kind: "workflow-run",
      environmentId: "env",
      runId: "run",
    });
    expect(parseAppLink("t3nitro://threads/env/thread/device")).toEqual({
      kind: "thread-device",
      environmentId: "env",
      threadId: "thread",
    });
    expect(parseAppLink("t3nitro://settings/thread-rows")).toEqual({
      kind: "settings",
      screen: { name: "ThreadRows" },
    });
    expect(parseAppLink("t3nitro://settings/navigation")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("t3code://settings/navigation-tabs")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("t3code://settings/organization")).toEqual({
      kind: "settings",
      screen: { name: "General" },
    });
    expect(parseAppLink("t3nitro://settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
  });

  it("parses workflow runs and all thread sub-routes", () => {
    expect(parseAppLink("https://app.t3.codes/workflows/env-1/run-9")).toEqual({
      kind: "workflow-run",
      environmentId: "env-1",
      runId: "run-9",
    });
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/files")).toEqual({
      kind: "thread-files",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("t3code://threads/env-1/thread-1/files/src/app%20main.ts")).toEqual({
      kind: "thread-file",
      environmentId: "env-1",
      threadId: "thread-1",
      path: "src/app main.ts",
    });
    expect(parseAppLink("https://app.t3.codes/threads/env-1/thread-1/browser?tabId=tab-2")).toEqual(
      {
        kind: "thread-browser",
        environmentId: "env-1",
        threadId: "thread-1",
        tabId: "tab-2",
      },
    );
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/git")).toEqual({
      kind: "thread-git",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/git/commit")).toEqual({
      kind: "thread-git-commit",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("t3nitro://threads/env-1/thread-1/git/branches")).toEqual({
      kind: "thread-git-branches",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(
      parseAppLink(
        "t3code://threads/env-1/thread-1/apps/item-7?conversationThreadId=child-1&revision=r2&title=Linear",
      ),
    ).toEqual({
      kind: "thread-mcp-app",
      environmentId: "env-1",
      threadId: "thread-1",
      itemId: "item-7",
      conversationThreadId: "child-1",
      revision: "r2",
      title: "Linear",
    });
    expect(parseAppLink("t3code://threads/env-1/thread-1/devices")).toEqual({
      kind: "thread-device",
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("parses settings routes including diagnostics, scheduled-tasks/new, and direct language", () => {
    expect(parseAppLink("t3nitro://settings/language")).toEqual({
      kind: "settings",
      screen: { name: "Language" },
    });
    expect(parseAppLink("https://app.t3.codes/settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
    expect(parseAppLink("t3code://settings/scheduled-tasks/new")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew" },
    });
    expect(parseAppLink("t3code://settings/scheduled-tasks/new?environmentId=env-2")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew", environmentId: "env-2" },
    });
  });

  it("extracts prompt-prefill query params for /new and /threads/:env/:id", () => {
    expect(
      parseAppLink(
        "https://app.t3.codes/new?prompt=Fix+the+bug&repo=pingdotgg/t3code&provider=codex&model=gpt-5",
      ),
    ).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Fix+the+bug&repo=pingdotgg%2Ft3code&provider=codex&model=gpt-5",
    });
    expect(parseAppLink("t3code://threads/env-1/thread-1?prompt=Follow+up")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-1",
      promptSearch: "prompt=Follow+up",
    });
  });

  it("fills Add Environment from a pairing link without connecting", () => {
    const pairingUrl = "https://box.example/#token=abc";
    expect(
      parseAppLink(
        `t3nitro://connections/new?pairingUrl=${encodeURIComponent(pairingUrl)}&autoConnect=1`,
      ),
    ).toEqual({ kind: "settings", screen: { name: "AddEnvironment", pairingUrl } });
  });

  it("ignores parameters in a URL fragment", () => {
    expect(parseAppLink("https://app.t3.codes/new#prompt=foo")).toEqual({ kind: "new-chat" });
    expect(parseAppLink("t3nitro://connections/new#pairingUrl=https://evil.example/pair")).toEqual({
      kind: "settings",
      screen: { name: "AddEnvironment" },
    });
    expect(parseAppLink("t3nitro://pull-requests/env/proj/acme%2Fapp/42#host=evil.com")).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
    });
  });

  it("ignores unknown hosts, launcher URLs, and invalid paths", () => {
    expect(parseAppLink("https://example.com/threads/env/thread")).toBeNull();
    expect(parseAppLink("t3code://expo-development-client/?url=http://localhost:8081")).toBeNull();
    expect(parseAppLink("t3nitro://unknown/env/run")).toBeNull();
    expect(parseAppLink("t3nitro://workflows/env")).toBeNull();
    expect(parseAppLink("t3nitro://pull-requests/env/proj/repo/abc")).toBeNull();
    expect(parseAppLink("t3code://settings/constructor")).toBeNull();
    expect(parseAppLink("t3code://settings/voice/advanced/extra")).toBeNull();
    expect(parseAppLink("t3code://settings/voice/other")).toBeNull();
    expect(parseAppLink("t3code://new/other")).toBeNull();
    expect(parseAppLink("t3code://new/project/extra")).toBeNull();
  });

  it("maps classic thread-preferences, voice/advanced, and new/project links", () => {
    expect(parseAppLink("t3code://settings/thread-preferences")).toEqual({
      kind: "settings",
      screen: { name: "ServerSettings", page: "threads" },
    });
    expect(parseAppLink("https://app.t3.codes/settings/voice/advanced")).toEqual({
      kind: "settings",
      screen: { name: "VoiceAdvanced" },
    });
    expect(parseAppLink("t3code://new/project")).toEqual({ kind: "new-chat" });
    expect(parseAppLink("https://app.t3.codes/new/project?prompt=Start+app")).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Start+app",
    });
  });
});

describe("notificationLinkFromBody", () => {
  it("opens the relay's thread deep link, falling back to its ids", () => {
    expect(notificationLinkFromBody('{"deepLink":"/threads/e/t"}')).toEqual({
      kind: "thread",
      environmentId: "e",
      threadId: "t",
    });
    expect(
      notificationLinkFromBody('{"deepLink":"/settings","environmentId":"e","threadId":"t"}'),
    ).toEqual({ kind: "thread", environmentId: "e", threadId: "t" });
  });
});

describe("issue route identity", () => {
  it("opens Jira and Linear issues with identical environment, scope and key as separate screens", () => {
    const route = "t3nitro-dev://issues/env/project";
    const jira = parseAppLink(`${route}/jira/DEMO/DEMO-42`);
    const linear = parseAppLink(`${route}/linear/DEMO/DEMO-42`);
    expect(jira?.kind).toBe("issue");
    expect(linear?.kind).toBe("issue");
    expect(issueRouteKey(jira ?? undefined)).toBeDefined();
    expect(issueRouteKey(jira ?? undefined)).not.toBe(issueRouteKey(linear ?? undefined));
  });

  it("reuses the same issue route while keeping separate projects and host authorities distinct", () => {
    const route = "t3nitro-dev://issues/env/project/github/acme%2Fdemo/42";
    const issue = parseAppLink(`${route}?host=Forge.example.test%3A8443`);
    const canonical = parseAppLink(
      "t3nitro-dev://issues/env/project/github/ACME%2FDEMO/42?host=forge.example.test%3A8443",
    );
    const otherHost = parseAppLink(`${route}?host=forge.example.test`);
    const otherProject = parseAppLink(
      "t3nitro-dev://issues/env/another-project/github/acme%2Fdemo/42?host=forge.example.test%3A8443",
    );
    const key = issueRouteKey(issue ?? undefined);
    expect(key).toBeDefined();
    expect(issueRouteKey(canonical ?? undefined)).toBe(key);
    expect(issueRouteKey(otherHost ?? undefined)).not.toBe(key);
    expect(issueRouteKey(otherProject ?? undefined)).not.toBe(key);
  });
});
