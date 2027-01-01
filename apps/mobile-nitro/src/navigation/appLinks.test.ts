import { configureHostedAppUrl } from "@t3tools/shared/connectAuth";
import { describe, expect, it } from "@effect/vitest";

import { parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody, threadDeepLinkOnScreen } from "./notificationLinks.ts";

configureHostedAppUrl("https://app.example.test");

describe("parseAppLink", () => {
  it("maps apps/mobile paths across the app scheme and the hosted app", () => {
    expect(parseAppLink("cabricode://threads/env%201/thread-1")).toEqual({
      kind: "thread",
      environmentId: "env 1",
      threadId: "thread-1",
    });
    expect(parseAppLink("cabricode://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("cabricode-dev://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("cabricode-preview://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink(`https://app.example.test/threads/env-1/thread-2`)).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(
      parseAppLink("cabricode-dev://pull-requests/env/proj/acme%2Fapp/42?host=github.com"),
    ).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
      host: "github.com",
    });
    expect(parseAppLink("cabricode://settings/environments/env")).toEqual({
      kind: "settings",
      screen: { name: "Environment", environmentId: "env" },
    });
    expect(parseAppLink("cabricode://wrapped")).toEqual({ kind: "wrapped" });
    expect(parseAppLink("cabricode://workflows")).toEqual({ kind: "workflows" });
    expect(parseAppLink("cabricode://workflows/env/run")).toEqual({
      kind: "workflow-run",
      environmentId: "env",
      runId: "run",
    });
    expect(parseAppLink("cabricode://threads/env/thread/device")).toEqual({
      kind: "thread-device",
      environmentId: "env",
      threadId: "thread",
    });
    expect(parseAppLink("cabricode://settings/thread-rows")).toEqual({
      kind: "settings",
      screen: { name: "ThreadRows" },
    });
    expect(parseAppLink("cabricode://settings/navigation")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("cabricode://settings/navigation-tabs")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("cabricode://settings/organization")).toEqual({
      kind: "settings",
      screen: { name: "General" },
    });
    expect(parseAppLink("cabricode://settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
  });

  it("parses workflow runs and all thread sub-routes", () => {
    expect(parseAppLink(`https://app.example.test/workflows/env-1/run-9`)).toEqual({
      kind: "workflow-run",
      environmentId: "env-1",
      runId: "run-9",
    });
    expect(parseAppLink("cabricode://threads/env-1/thread-1/files")).toEqual({
      kind: "thread-files",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("cabricode://threads/env-1/thread-1/files/src/app%20main.ts")).toEqual({
      kind: "thread-file",
      environmentId: "env-1",
      threadId: "thread-1",
      path: "src/app main.ts",
    });
    expect(
      parseAppLink(`https://app.example.test/threads/env-1/thread-1/browser?tabId=tab-2`),
    ).toEqual({
      kind: "thread-browser",
      environmentId: "env-1",
      threadId: "thread-1",
      tabId: "tab-2",
    });
    expect(parseAppLink("cabricode://threads/env-1/thread-1/git")).toEqual({
      kind: "thread-git",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("cabricode://threads/env-1/thread-1/git/commit")).toEqual({
      kind: "thread-git-commit",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("cabricode://threads/env-1/thread-1/git/branches")).toEqual({
      kind: "thread-git-branches",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(
      parseAppLink(
        "cabricode://threads/env-1/thread-1/apps/item-7?conversationThreadId=child-1&revision=r2&title=Linear",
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
    expect(parseAppLink("cabricode://threads/env-1/thread-1/devices")).toEqual({
      kind: "thread-device",
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("parses settings routes including web page names, licenses, and scheduled-tasks/new", () => {
    expect(parseAppLink("cabricode://settings/language")).toEqual({
      kind: "settings",
      screen: { name: "Language" },
    });
    expect(parseAppLink(`https://app.example.test/settings/diagnostics`)).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
    expect(parseAppLink("https://app.example.test/settings/storage")).toEqual({
      kind: "settings",
      screen: { name: "ServerSettings", page: "maintenance" },
    });
    expect(
      parseAppLink("cabricode://settings/open-source-licenses/%40effect%2Fatom-react%404.1.5"),
    ).toEqual({
      kind: "settings",
      screen: { name: "LicenseDetail", entryKey: "@effect/atom-react@4.1.5" },
    });
    expect(parseAppLink("cabricode://settings/scheduled-tasks/new")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew" },
    });
    expect(parseAppLink("cabricode://settings/scheduled-tasks/new?environmentId=env-2")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew", environmentId: "env-2" },
    });
  });

  it("extracts prompt-prefill query params for /new and /threads/:env/:id", () => {
    expect(
      parseAppLink(
        `https://app.example.test/new?prompt=Fix+the+bug&repo=pingdotgg/t3code&provider=codex&model=gpt-5`,
      ),
    ).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Fix+the+bug&repo=pingdotgg%2Ft3code&provider=codex&model=gpt-5",
    });
    expect(parseAppLink("cabricode://threads/env-1/thread-1?prompt=Follow+up")).toEqual({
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
        `cabricode://connections/new?pairingUrl=${encodeURIComponent(pairingUrl)}&autoConnect=1`,
      ),
    ).toEqual({ kind: "settings", screen: { name: "AddEnvironment", pairingUrl } });
  });

  it("ignores parameters in a URL fragment", () => {
    expect(parseAppLink(`https://app.example.test/new#prompt=foo`)).toEqual({ kind: "new-chat" });
    expect(
      parseAppLink("cabricode://connections/new#pairingUrl=https://evil.example/pair"),
    ).toEqual({
      kind: "settings",
      screen: { name: "AddEnvironment" },
    });
    expect(parseAppLink("cabricode://pull-requests/env/proj/acme%2Fapp/42#host=evil.com")).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
    });
  });

  it("ignores unknown hosts, launcher URLs, and invalid paths", () => {
    expect(parseAppLink("https://example.com/threads/env/thread")).toBeNull();
    expect(
      parseAppLink("cabricode://expo-development-client/?url=http://localhost:8081"),
    ).toBeNull();
    expect(parseAppLink("cabricode://unknown/env/run")).toBeNull();
    expect(parseAppLink("cabricode://workflows/env")).toBeNull();
    expect(parseAppLink("cabricode://pull-requests/env/proj/repo/abc")).toBeNull();
    expect(parseAppLink("cabricode://settings/constructor")).toBeNull();
    expect(parseAppLink("cabricode://settings/voice/advanced/extra")).toBeNull();
    expect(parseAppLink("cabricode://settings/voice/other")).toBeNull();
    expect(parseAppLink("cabricode://new/other")).toBeNull();
    expect(parseAppLink("cabricode://new/project/extra")).toBeNull();
  });

  it("maps classic thread-preferences, voice/advanced, and new/project links", () => {
    expect(parseAppLink("cabricode://settings/thread-preferences")).toEqual({
      kind: "settings",
      screen: { name: "ServerSettings", page: "threads" },
    });
    expect(parseAppLink(`https://app.example.test/settings/voice/advanced`)).toEqual({
      kind: "settings",
      screen: { name: "VoiceAdvanced" },
    });
    expect(parseAppLink("cabricode://new/project")).toEqual({ kind: "new-chat" });
    expect(parseAppLink(`https://app.example.test/new/project?prompt=Start+app`)).toEqual({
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

describe("threadDeepLinkOnScreen", () => {
  it("names the open thread on its own pages, not one whose sheet opened over the list", () => {
    const params = { environmentId: "env", threadId: "mcp:launch:1" };
    const home = { name: "Home" };
    const thread = { name: "Thread", params };
    const link = "/threads/env/mcp%3Alaunch%3A1";

    expect(threadDeepLinkOnScreen([home, thread])).toBe(link);
    expect(threadDeepLinkOnScreen([home, thread, { name: "ThreadFiles", params }])).toBe(link);
    expect(threadDeepLinkOnScreen([home, thread, { name: "ThreadAgents", params }])).toBe(link);
    expect(threadDeepLinkOnScreen([home, { name: "ThreadHandoff", params }])).toBeUndefined();
    expect(threadDeepLinkOnScreen([home])).toBeUndefined();
  });
});
