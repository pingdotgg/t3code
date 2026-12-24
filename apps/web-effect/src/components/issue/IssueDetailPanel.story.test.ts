import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Story from "effect/ui/testing/Story";

import { initialMemoryIssues } from "../../../testkit/fixtures/SourceControl.ts";
import {
  IssueDetailPanel,
  IssueDetailPanelEvents,
  IssueDetailPanelMessage,
  IssueWrite,
  matchingAssignees,
  ReadIssueCommentDraft,
  ReloadIssue,
  SaveIssueCommentDraft,
  WriteIssue,
} from "./IssueDetailPanel.ts";

const reference = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "pingdotgg/t3code",
  key: "98",
};

const issueDetail98 = () =>
  initialMemoryIssues().find((issue) => issue.detail.key === "98")!.detail;

it.effect("unassigning removes the person by login, whatever id the tracker gives them", () =>
  Effect.gen(function* () {
    const detail = issueDetail98();
    assert.deepStrictEqual(
      detail.assignees.map((actor) => actor.login),
      ["julius"],
    );
    const s = yield* Story.make(IssueDetailPanel, { reference, theme: "dark" });
    s.resolve(ReadIssueCommentDraft, null)
      .keepPending("linkedThreads")
      .loaded("issue", detail)
      .emitted(
        IssueDetailPanelEvents.Changed({
          stateName: detail.state.name,
          stateCategory: detail.state.category,
          title: detail.title,
          commentCount: detail.commentCount,
          url: detail.url,
        }),
      );

    s.send(IssueDetailPanelMessage.PressedToggleAssignee({ id: "U_julius", login: "Julius" }));
    const unassign = s.pending.find((entry) => entry.command.name === WriteIssue.key);
    const write = IssueWrite.Update({ title: null, body: null, labels: null, assignees: [] });
    assert.deepStrictEqual(unassign?.command.args, { reference, write });
    s.resolve(WriteIssue, IssueDetailPanelMessage.SucceededWriteIssue({ write }));
    s.resolve(ReloadIssue, Component.noop);
  }),
);

it.effect(
  "an issue's unsent comment comes back with the panel, and posts to the audience picked",
  () =>
    Effect.gen(function* () {
      const detail = { ...issueDetail98(), commentAudiences: true };
      const s = yield* Story.make(IssueDetailPanel, { reference, theme: "dark" });
      s.resolve(ReadIssueCommentDraft, { body: "Fixed in 2.0.1", audience: "public" })
        .keepPending("linkedThreads")
        .loaded("issue", detail)
        .emitted(
          IssueDetailPanelEvents.Changed({
            stateName: detail.state.name,
            stateCategory: detail.state.category,
            title: detail.title,
            commentCount: detail.commentCount,
            url: detail.url,
          }),
        );
      assert.strictEqual(s.model.commentDraft, "Fixed in 2.0.1");
      s.send(IssueDetailPanelMessage.PressedSubmitComment()).keepPending(WriteIssue);
      const post = s.pending.find((entry) => entry.command.name === WriteIssue.key);
      assert.deepStrictEqual(post?.command.args, {
        reference,
        write: IssueWrite.Comment({ body: "Fixed in 2.0.1", audience: "public" }),
      });
      // Posted, the issue's draft is gone.
      s.resolve(HtmlCommand.Focus, { found: true })
        .resolve(
          WriteIssue,
          IssueDetailPanelMessage.SucceededWriteIssue({
            write: IssueWrite.Comment({ body: "Fixed in 2.0.1", audience: "public" }),
          }),
        )
        .resolve(ReloadIssue, Component.noop)
        .resolve(SaveIssueCommentDraft, Component.noop);
      assert.strictEqual(s.model.commentDraft, "");
    }),
);

it("the assignee picker finds people typed without their accents, by login or name, as apps/web (#51688)", () => {
  const person = (login: string, name: string | null) => ({
    id: `U_${login}`,
    login,
    name,
    avatarUrl: null,
  });
  const people = [person("jalvarez", "José Álvarez"), person("theo", "Theo"), person("zoë", null)];
  assert.deepStrictEqual(
    matchingAssignees(people, " jose alvarez ").map((p) => p.login),
    ["jalvarez"],
  );
  assert.deepStrictEqual(
    matchingAssignees(people, "ZOE").map((p) => p.login),
    ["zoë"],
  );
  assert.strictEqual(matchingAssignees(people, "").length, 3);
});
