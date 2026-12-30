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

    s.send(
      IssueDetailPanelMessage.PressedToggleAssignee({
        candidate: { id: "U_julius", login: "Julius", name: null, avatarUrl: null },
      }),
    );
    const unassign = s.pending.find((entry) => entry.command.name === WriteIssue.key);
    const write = IssueWrite.Update({ title: null, body: null, labels: null, assignees: [] });
    assert.deepStrictEqual(unassign?.command.args, { reference, write });
    s.resolve(WriteIssue, IssueDetailPanelMessage.SucceededWriteIssue({ write }));
    s.resolve(ReloadIssue, Component.noop);
  }),
);

it.effect("a single-assignee tracker's pick replaces its assignee, and unpicking clears it", () =>
  Effect.gen(function* () {
    const detail = { ...issueDetail98(), tracker: IssueTrackerKind.make("linear") };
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
    const writes = [
      [{ id: "U_theo", login: "theo", name: null, avatarUrl: null }, ["U_theo"]],
      [{ id: "U_julius", login: "julius", name: null, avatarUrl: null }, []],
    ] as const;
    for (const [candidate, assignees] of writes) {
      s.send(IssueDetailPanelMessage.PressedToggleAssignee({ candidate }));
      const pending = s.pending.find((entry) => entry.command.name === WriteIssue.key);
      const write = IssueWrite.Update({ title: null, body: null, labels: null, assignees });
      assert.deepStrictEqual(pending?.command.args, { reference, write });
      s.resolve(WriteIssue, IssueDetailPanelMessage.SucceededWriteIssue({ write }));
      s.resolve(ReloadIssue, Component.noop);
    }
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

it.effect("a title editor reopened while its own save runs stays open with the saved title", () =>
  Effect.gen(function* () {
    const detail = issueDetail98();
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
    const title = `${detail.title} again`;
    s.send(IssueDetailPanelMessage.PressedEditTitle())
      .send(IssueDetailPanelMessage.UpdatedTitleDraft({ value: title }))
      .send(IssueDetailPanelMessage.PressedSaveTitle())
      .keepPending(WriteIssue);
    // While it saves, Escape closes the editor and Edit title opens it again.
    s.send(IssueDetailPanelMessage.PressedCancelTitle())
      .resolve(HtmlCommand.Focus, { found: true })
      .send(IssueDetailPanelMessage.PressedEditTitle());
    assert.strictEqual(s.model.editingTitle, detail.title);
    const write = IssueWrite.Update({ title, body: null, labels: null, assignees: null });
    s.resolve(WriteIssue, IssueDetailPanelMessage.SucceededWriteIssue({ write })).resolve(
      ReloadIssue,
      Component.noop,
    );
    assert.strictEqual(s.model.editingTitle, title);
    assert.strictEqual(s.model.titleSaved, false);
  }),
);
