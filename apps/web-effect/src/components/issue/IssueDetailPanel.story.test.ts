import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import {
  IssueDetailPanel,
  IssueDetailPanelEvents,
  IssueDetailPanelMessage,
  IssueWrite,
  ReloadIssue,
  WriteIssue,
} from "./IssueDetailPanel.ts";
import { toIssueRef } from "./issueRef.ts";

const reference = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "pingdotgg/t3code",
  key: "98",
};

it.effect("unassigning removes the person by login, whatever id the tracker gives them", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const detail = yield* api.issueDetail(toIssueRef(reference));
    assert.deepStrictEqual(
      detail.assignees.map((actor) => actor.login),
      ["julius"],
    );
    const s = yield* Story.make(IssueDetailPanel, { reference, theme: "dark" });
    s.keepPending("linkedThreads")
      .loaded("issue", detail)
      .emitted(
        IssueDetailPanelEvents.Changed({
          stateName: detail.state.name,
          stateCategory: detail.state.category,
          title: detail.title,
          commentCount: detail.commentCount,
        }),
      );

    s.send(IssueDetailPanelMessage.PressedToggleAssignee({ id: "U_julius", login: "Julius" }));
    const unassign = s.pending.find((entry) => entry.command.name === WriteIssue.key);
    const write = IssueWrite.Update({ title: null, body: null, labels: null, assignees: [] });
    assert.deepStrictEqual(unassign?.command.args, { reference, write });
    s.resolve(WriteIssue, IssueDetailPanelMessage.SucceededWriteIssue({ write }));
    s.resolve(ReloadIssue, Component.noop);
  }).pipe(Effect.provide(SourceControlApiFixtures.layerMemory)),
);
