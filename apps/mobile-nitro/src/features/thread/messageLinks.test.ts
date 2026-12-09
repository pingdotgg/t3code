import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { vi } from "vite-plus/test";

import type { DetailRoutes } from "../../routes.ts";

import { messageLinkTarget, threadLinkRef } from "./messageLinks.ts";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  openURL: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: async () => ({
    _tag: "Success",
    value: {
      trackers: [{ tracker: "jira", account: "demo", workspace: "demo.atlassian.net" }],
      bindings: {},
    },
  }),
  isAtomCommandInterrupted: () => false,
}));
vi.mock("../../platform/native.ts", () => ({ t3Platform: () => ({ openURL: mocks.openURL }) }));
vi.mock("../../state/forge.ts", () => ({ pullRequests: { preview: () => "pullRequestPreview" } }));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: { get: mocks.get } }));
vi.mock("../../state/server.ts", () => ({
  serverEnvironment: { configValueAtom: () => "config" },
}));
vi.mock("../../state/sourceControl.ts", () => ({
  issueTrackerEnvironment: { connections: () => "trackers" },
}));
vi.mock("../../state/threads.ts", () => ({
  environmentProjects: { projectsAtom: "projects" },
  environmentThreadDetails: { threadAtom: () => "detail" },
  environmentThreadShells: { threadShellAtom: () => "shell" },
}));
vi.mock("./git/threadGit.ts", () => ({
  tryOpenThreadPullRequest: () => false,
}));

const { openThreadWebLink } = await import("./openThreadWebLink.ts");

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const ref = (environmentId: EnvironmentId, threadId: string): ScopedThreadRef => ({
  environmentId,
  threadId: ThreadId.make(threadId),
});
const known = (...refs: ReadonlyArray<ScopedThreadRef>) => ({
  has: (candidate: ScopedThreadRef) =>
    refs.some(
      (entry) =>
        entry.environmentId === candidate.environmentId && entry.threadId === candidate.threadId,
    ),
  refs: () => refs,
});

describe("messageLinkTarget", () => {
  it("routes each kind of link a message can hold", () => {
    expect(
      [
        "t3-thread://v2/env-there/thread-1",
        "https://app.t3.codes/threads/env-there/thread-1",
        "https://github.com/pingdotgg/t3code/pull/49508",
        "//example.com/docs",
        "http://localhost:3000/page",
        "http://0.0.0.0:5173",
        "mailto:hello@example.com",
        "/repo/src/http.ts:42",
        "src/http.ts",
        "t3-settings://general",
      ].map((href) => {
        const target = messageLinkTarget(href);
        return target.kind === "thread"
          ? `thread ${target.link.environmentId} ${target.link.threadId}`
          : target.kind === "file"
            ? `file ${target.path} ${target.line}`
            : target.kind === "none"
              ? "none"
              : `${target.kind} ${target.url}`;
      }),
    ).toEqual([
      "thread env-there thread-1",
      "thread env-there thread-1",
      "web https://github.com/pingdotgg/t3code/pull/49508",
      "web https://example.com/docs",
      "loopback http://localhost:3000/page",
      "loopback http://localhost:5173/",
      "external mailto:hello@example.com",
      "file /repo/src/http.ts 42",
      "file src/http.ts undefined",
      "none",
    ]);
  });

  it("opens a localhost page as a web link when the preview tunnel is off", () => {
    expect(messageLinkTarget("http://localhost:3000/page", true)).toEqual({
      kind: "web",
      url: "http://localhost:3000/page",
    });
  });
});

describe("threadLinkRef", () => {
  const v1 = { environmentId: null, threadId: ThreadId.make("thread-1") };

  it("opens a v2 link in the environment it names, known to this device or not", () => {
    expect(
      threadLinkRef({ environmentId: there, threadId: ThreadId.make("thread-1") }, here, known()),
    ).toEqual(ref(there, "thread-1"));
  });

  it("places a v1 link in the message's environment, else in the only one with that thread", () => {
    expect(threadLinkRef(v1, here, known(ref(here, "thread-1"), ref(there, "thread-1")))).toEqual(
      ref(here, "thread-1"),
    );
    expect(threadLinkRef(v1, here, known(ref(there, "thread-1")))).toEqual(ref(there, "thread-1"));
    expect(threadLinkRef(v1, here, known())).toEqual(ref(here, "thread-1"));
  });
});

describe("openThreadWebLink", () => {
  it("opens connected Jira links through the No project shell and keeps other sites external", async () => {
    const projectId = ProjectId.make("no-project");
    const atoms = {
      config: { environment: { capabilities: { issues: true } } },
      shell: { projectId },
      projects: [{ id: projectId, environmentId: here, repositoryIdentity: null }],
    } as const;
    mocks.get.mockReset().mockImplementation((atom: keyof typeof atoms) => atoms[atom]);
    mocks.openURL.mockReset().mockResolvedValue(false);
    const push = vi.fn();
    const navigation = { push } as unknown as StackNavigationProp<DetailRoutes>;
    const open = (url: string) =>
      openThreadWebLink(navigation, ref(here, "thread-1"), url, () => true);

    expect(await open("https://demo.atlassian.net/browse/DEMO-42")).toBe(true);
    expect(push).toHaveBeenCalledExactlyOnceWith("Issue", {
      environmentId: here,
      projectId,
      tracker: IssueTrackerKind.make("jira"),
      host: "atlassian.net",
      scope: "DEMO",
      issueKey: "DEMO-42",
      title: "DEMO-42",
    });

    const otherSite = "https://other.atlassian.net/browse/DEMO-42";
    expect(await open(otherSite)).toBe(false);
    expect(mocks.openURL).toHaveBeenCalledExactlyOnceWith(otherSite);
    expect(push).toHaveBeenCalledTimes(1);
  });
});
