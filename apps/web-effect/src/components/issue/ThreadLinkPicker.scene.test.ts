import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { Command } from "../../ui/index.ts";
import { SidebarRequestError } from "../../services/SidebarApi.ts";
import type { ShellState, ThreadItem } from "../../model.ts";
import { ThreadLinkPickerNoDeps } from "./ThreadLinkPicker.ts";

const here = EnvironmentId.make("laptop");
const remote = EnvironmentId.make("remote");
const BEFORE = "2026-11-01T00:00:00.000Z";

const thread = (environmentId: EnvironmentId, id: string, title: string): ThreadItem => ({
  id: ThreadId.make(id),
  environmentId,
  projectId: ProjectId.make("application"),
  title,
  status: "idle",
  provider: ProviderInstanceId.make("devReplay"),
  model: "showcase",
  interactionMode: "default",
  runtimeMode: "full-access",
  branch: null,
  updatedAt: "2026-10-01T00:00:00.000Z",
  latestMessagePreview: null,
  hasPendingApproval: false,
  lastError: null,
});

const shell = (
  environmentId: EnvironmentId,
  threads: ReadonlyArray<ThreadItem>,
  olderSettled: boolean,
): ShellState => ({
  projects: [
    {
      id: ProjectId.make("application"),
      environmentId,
      title: "Application",
      workspaceRoot: "/work/application",
      defaultProvider: null,
      defaultModel: null,
    },
  ],
  threads,
  olderSettled: olderSettled ? { before: BEFORE, count: 26 } : null,
});

const props = {
  environmentId: here,
  linking: false,
  target: {
    _tag: "Issue" as const,
    key: {
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "example/demo",
      key: "42",
    },
  },
};

const status = HtmlLocator.role("status");
const search = (environmentId: EnvironmentId, query: string) => ({
  environmentId,
  query,
  olderSettledBefore: BEFORE,
  titlesOnly: true,
});
it.effect(
  "keeps searching until the other environment answers, then says why its match can't be linked",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadLinkPickerNoDeps, props);
      s.shared(I18n, { locale: "en" })
        .loaded("environments", [
          { environmentId: here, label: "Laptop" },
          { environmentId: remote, label: "Machine B" },
        ])
        .loadedMany("shells", [
          {
            args: { environmentId: here },
            value: shell(here, [thread(here, "a", "Release notes")], false),
          },
          { args: { environmentId: remote }, value: shell(remote, [], true) },
        ])
        .expect(Locator.text("Release notes"))
        .toHaveAttribute("dir", "ltr")
        .childEmit(Command.Root, "thread-link-command", Command.typed("deployment notes"))
        .keepPending("search")
        .expect(status)
        .toHaveText("Searching…")
        .loaded("search", search(remote, "deployment notes"), {
          matches: [],
          threads: [thread(remote, "older", "Older deployment notes")],
        })
        .expect(status)
        .toHaveText(
          "No matching active threads on Laptop. Threads on other environments can't be linked here.",
        )
        .expect(Locator.text("Older deployment notes"))
        .toBeAbsent();
    }),
);

it.effect("finds an older settled thread here that the shell left out, and links it", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadLinkPickerNoDeps, props);
    s.shared(I18n, { locale: "en" })
      .loaded("environments", [{ environmentId: here, label: "Laptop" }])
      .loadedMany("shells", [{ args: { environmentId: here }, value: shell(here, [], true) }])
      .childEmit(Command.Root, "thread-link-command", Command.typed("older"))
      .keepPending("search")
      .expect(status)
      .toHaveText("Searching…")
      .loadFailed(
        "search",
        search(here, "older"),
        new SidebarRequestError({ operation: "searchThreadMessages", cause: "offline" }),
      )
      .expect(status)
      .toHaveText("Search failed")
      .childEmit(Command.Root, "thread-link-command", Command.typed("older plan"))
      .keepPending("search")
      .loaded("search", search(here, "older plan"), {
        matches: [],
        threads: [thread(here, "older", "Older plan")],
      })
      .expect(HtmlLocator.role("option", { name: /Older plan/ }))
      .toExist()
      .childEmit(Command.Root, "thread-link-command", Command.picked("older"))
      .emitted({ _tag: "RequestedLink", threadId: ThreadId.make("older") });
  }),
);

it.effect(
  "offers side chats, subagents and workflow steps beside listed threads, newest first",
  () =>
    Effect.gen(function* () {
      const at = (item: ThreadItem, updatedAt: string): ThreadItem => ({ ...item, updatedAt });
      const s = yield* HtmlScene.make(ThreadLinkPickerNoDeps, props);
      s.shared(I18n, { locale: "en" })
        .loaded("environments", [{ environmentId: here, label: "Laptop" }])
        .loadedMany("shells", [
          {
            args: { environmentId: here },
            value: {
              ...shell(
                here,
                [at(thread(here, "listed", "Release notes"), "2026-10-02T00:00:00.000Z")],
                false,
              ),
              unlistedThreads: [
                at(thread(here, "side", "Side chat about the release"), "2026-10-03T00:00:00.000Z"),
                at(thread(here, "step", "Workflow step: test"), "2026-10-01T00:00:00.000Z"),
              ],
            },
          },
        ])
        .expect(HtmlLocator.role("option"))
        .toHaveCount(3)
        .expect(
          Locator.and(
            HtmlLocator.role("option", { name: /Side chat about the release/ }),
            Locator.attr("data-highlighted"),
          ),
        )
        .toExist()
        .childEmit(Command.Root, "thread-link-command", Command.typed("workflow"))
        .expect(HtmlLocator.role("option"))
        .toHaveCount(1)
        .childEmit(Command.Root, "thread-link-command", Command.picked("step"))
        .emitted({ _tag: "RequestedLink", threadId: ThreadId.make("step") });
    }),
);

it.effect("offers an older settled side chat the search found", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadLinkPickerNoDeps, props);
    s.shared(I18n, { locale: "en" })
      .loaded("environments", [{ environmentId: here, label: "Laptop" }])
      .loadedMany("shells", [{ args: { environmentId: here }, value: shell(here, [], true) }])
      .childEmit(Command.Root, "thread-link-command", Command.typed("old side chat"))
      .keepPending("search")
      .loaded("search", search(here, "old side chat"), {
        matches: [],
        threads: [],
        unlistedThreads: [thread(here, "old-side", "Old side chat")],
      })
      .expect(HtmlLocator.role("option", { name: /Old side chat/ }))
      .toExist()
      .childEmit(Command.Root, "thread-link-command", Command.picked("old-side"))
      .emitted({ _tag: "RequestedLink", threadId: ThreadId.make("old-side") });
  }),
);
