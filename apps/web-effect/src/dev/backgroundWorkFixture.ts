import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Component from "effect/ui/Component";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { appHostLayer } from "../components/App.ts";
import { BackgroundWorkLine } from "../components/thread/ThreadNow.ts";
import type { BackgroundWork } from "../domain/thread/backgroundWork.ts";
import type { SubagentMember } from "../domain/thread/timeline.ts";
import { I18n } from "../i18n/I18n.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { makeBrowserApp } from "../../testkit/PlayApp.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import { Toast } from "../ui/index.ts";
import { ImageLightbox } from "../ui/ImageLightbox.ts";

// Development only (`?fixture=background-work`): Replay can't leave subagent tasks pending, so
// this shows the Background work line and its Details over the tests' fake server.

const startedAtMs = Date.now() - 95_000;
const mixedThreadId = ThreadId.make("fixture-background-work");
const loneThreadId = ThreadId.make("fixture-background-work-lone");

const member = (id: string, title: string, progress: string): SubagentMember => ({
  id,
  title,
  driver: "claudeAgent",
  status: "running",
  result: "",
  progress,
  startedAt: new Date(startedAtMs).toISOString(),
  completedAt: null,
  childThreadId: ThreadId.make(`${id}-thread`),
  remoteLabel: null,
  remote: null,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  origin: "provider_native",
  model: "claude-haiku-5-5",
  modelSelection: null,
});

/** A subagent with a turn item: its row shows its progress and has the hover card. */
const withTurnItem = (threadId: ThreadId, id: string, title: string, progress: string) => {
  const item = {
    command: null,
    commandItemId: null,
    threadId,
    running: true,
    status: "running" as const,
    startedAtMs,
    activity: progress,
    updatedAtMs: startedAtMs + 60_000,
    remoteChild: null,
    subagent: {
      title,
      childThreadId: ThreadId.make(`${id}-thread`),
      detail: progress,
      member: member(id, title, progress),
    },
  };
  return {
    task: {
      taskId: id,
      kind: "subagent" as const,
      description: title,
      itemId: TurnItemId.make(`${id}-item`),
    },
    line: item,
    detail: item,
  };
};

/** A subagent with no turn item: its row shows its child thread's status, if it has one. */
const pendingSubagent = (taskId: string, description: string, childThreadId?: ThreadId) => ({
  task: {
    taskId,
    kind: "subagent" as const,
    description,
    ...(childThreadId === undefined ? {} : { childThreadId }),
  },
  line: null,
  detail: null,
  childStatus: childThreadId === undefined ? null : "running",
});

const work: Readonly<Record<string, BackgroundWork>> = {
  [mixedThreadId]: [
    withTurnItem(mixedThreadId, "agent-review", "Review the parser", "Reading src/parser.ts"),
    pendingSubagent("agent-lint", "Fix lint warnings", ThreadId.make("agent-lint-thread")),
    pendingSubagent("agent-docs", "Update the docs"),
    {
      task: { taskId: "command-dev", kind: "command", command: "pnpm dev" },
      line: null,
      detail: null,
    },
  ],
  [loneThreadId]: [
    withTurnItem(loneThreadId, "agent-tests", "Audit tests", "Running the unit suite"),
  ],
};

const Page = Html.component({
  name: "BackgroundWorkFixture",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => {
      const line = (title: string, threadId: ThreadId) =>
        h.section.class("flex flex-col gap-2 rounded-lg border border-border p-3").children(
          h.h2.class("text-xs text-muted-foreground").children(title),
          BackgroundWorkLine(h, {
            key: threadId,
            props: {
              environmentId: LOCAL_ENVIRONMENT_ID,
              threadId,
              stopDisabled: false,
              streamsOutput: false,
              appearance: "dark",
              hidden: false,
            },
          }),
        );
      return I18n(h, {
        props: {},
        view: () =>
          Toast.Provider(h, {
            children: [
              h.main
                .class(
                  "mx-auto flex min-h-dvh max-w-3xl flex-col gap-4 bg-background p-4 text-foreground",
                )
                .children(
                  line("Subagents with and without a turn item, and a command", mixedThreadId),
                  line("One subagent with a turn item", loneThreadId),
                ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide(ImageLightbox.layer));

export const mountBackgroundWorkFixture = (root: HTMLElement) =>
  BrowserHost.mount(Page, {}, root).pipe(
    Layer.provide(
      Layer.effect(
        ThreadApi.ThreadApi,
        Effect.map(Effect.service(ThreadApi.ThreadApi), (api) =>
          ThreadApi.ThreadApi.of({
            ...api,
            backgroundWork: (threadId) =>
              Stream.make(work[threadId] ?? []).pipe(Stream.concat(Stream.never)),
          }),
        ),
      ).pipe(Layer.provideMerge(makeBrowserApp())),
    ),
    Layer.provide(appHostLayer),
  );
