import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";

import type { PanelRow, SubagentsPanelData } from "../../domain/thread/subagentsOverview.ts";
import { SubagentsPanelNoDeps } from "./SubagentsPanel.ts";

const props = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("parent"),
  locale: "en",
  openThreadIds: [],
};

const timing = { status: "running" as const, startedAt: null, completedAt: null };
const row = (fields: Partial<PanelRow>): PanelRow => ({
  key: "thread:child",
  depth: 0,
  childThreadId: ThreadId.make("child"),
  title: "Child",
  status: "running",
  active: true,
  attention: null,
  timing,
  updatedAt: null,
  childCount: 0,
  model: null,
  modelSelection: null,
  providerInstanceId: null,
  driver: null,
  branch: null,
  preview: null,
  stop: null,
  card: null,
  workflow: null,
  remote: null,
  ...fields,
});
const member = (id: string, title: string) => ({
  id,
  title,
  status: "running" as const,
  childThreadId: null,
  timing,
  detail: null,
  card: {
    id,
    title,
    driver: "claudeAgent",
    status: "running" as const,
    result: "",
    progress: "",
    startedAt: null,
    completedAt: null,
    childThreadId: null,
    remoteLabel: null,
    remote: null,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    origin: "provider_native" as const,
    model: null,
    modelSelection: null,
  },
});
const data = (fields: Partial<SubagentsPanelData>): SubagentsPanelData => ({
  rows: [],
  memberDescendants: {},
  statuses: [],
  totalCount: 0,
  read: "settled",
  loading: false,
  ...fields,
});

const panel = (given: SubagentsPanelData) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(SubagentsPanelNoDeps, props);
    return s.given((model) => ({ ...model, data: given })).keepPending("config");
  });

describe("SubagentsPanel, as apps/web ThreadSubagentsPanel (#49751)", () => {
  it.effect("shows what a nested subagent asks for, under its parent", () =>
    Effect.gen(function* () {
      (yield* panel(
        data({
          rows: [
            row({ childCount: 1 }),
            row({
              key: "thread:grandchild",
              depth: 1,
              childThreadId: ThreadId.make("grandchild"),
              title: "Grandchild",
              attention: "approval",
            }),
          ],
          statuses: ["running", "running"],
          totalCount: 2,
        }),
      ))
        .expect(HtmlLocator.role("list", { name: "Subagents" }))
        .toHaveText(/Child[\s\S]*Running[\s\S]*Grandchild[\s\S]*Needs approval/)
        .expect(Locator.attr("data-subagent-panel-row", "grandchild"))
        .toHaveAttribute("style", "padding-left:1.75rem");
    }),
  );

  it.effect("mounts only the agents in view, as apps/web (#61365)", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 200 }, (_, index) =>
        row({
          key: `thread:child-${index}`,
          childThreadId: ThreadId.make(`child-${index}`),
          title: `Child ${index}`,
        }),
      );
      (yield* panel(data({ rows, statuses: rows.map(() => "running"), totalCount: 200 })))
        .expect(Locator.attr("data-subagent-panel-row", "child-0"))
        .toExist()
        .expect(Locator.attr("data-subagent-panel-row", "child-199"))
        .toBeAbsent();
    }),
  );

  it.effect("expands a workflow into its phases, the running one open", () =>
    Effect.gen(function* () {
      (yield* panel(
        data({
          rows: [
            row({
              title: "Audit",
              workflow: {
                subtreeActive: true,
                phases: [
                  {
                    index: 0,
                    title: "Scan",
                    running: false,
                    settledCount: 1,
                    timing,
                    members: [member("a", "Scanner")],
                  },
                  {
                    index: 1,
                    title: "Fix",
                    running: true,
                    settledCount: 0,
                    timing,
                    members: [member("b", "Fixer")],
                  },
                ],
                unphased: [],
              },
            }),
          ],
          totalCount: 1,
        }),
      ))
        .expect(HtmlLocator.role("button", { name: "Collapse Audit" }))
        .toHaveAttribute("aria-expanded", "true")
        .expect(Locator.text("Fixer", { exact: false }))
        .toHaveCount(1)
        .expect(Locator.text("Scanner", { exact: false }))
        .toBeAbsent()
        .click(HtmlLocator.role("button", { name: /Scan/ }))
        .expect(Locator.text("Scanner", { exact: false }))
        .toHaveCount(1);
    }),
  );

  it.effect("offers Retry when the subagents could not load", () =>
    Effect.gen(function* () {
      (yield* panel(data({ read: "failed" })))
        .expect(Locator.text("Could not load subagents", { exact: false }))
        .toHaveCount(1)
        .expect(HtmlLocator.role("button", { name: "Retry" }))
        .toHaveCount(1);
    }),
  );
});
