import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import { I18n } from "../../i18n/I18n.ts";
import { Toast } from "../../ui/index.ts";
import {
  ProjectCloneToasts,
  ProjectCloneToastsEvents,
  ProjectCloneToastsMessage as Msg,
  SetCloneToastsSilenced,
} from "./ProjectCloneToasts.ts";

const project = { environmentId: EnvironmentId.make("studio"), projectId: ProjectId.make("p-1") };
const toastId = "project-clone:studio:p-1";

const clone = (phase: ProjectCloneSnapshot["phase"]): ProjectCloneSnapshot => ({
  projectId: project.projectId,
  remoteUrl: "https://github.com/pingdotgg/t3code.git",
  destinationPath: "/home/theo/t3code",
  repository: null,
  phase,
  stage: phase === "done" ? "checkout" : "receiving",
  percent: phase === "done" ? 100 : 40,
  detail: null,
  error: null,
  startedAt: "2026-12-10T12:00:00.000Z",
  endedAt: phase === "done" ? "2026-12-10T12:01:00.000Z" : null,
  sequence: phase === "done" ? 2 : 1,
});
const listed = (phase: ProjectCloneSnapshot["phase"]) =>
  Msg.ReceivedClones({
    clones: [{ environmentId: project.environmentId, clone: clone(phase), silenced: false }],
  });

const running = Toast.add({
  id: toastId,
  title: "Cloning t3code",
  description: "Receiving objects · 40%",
  variant: "loading",
  timeout: 0,
});
const cloned = Toast.update(toastId, {
  title: "Cloned t3code",
  description: "/home/theo/t3code",
  variant: "success",
  timeout: 8_000,
});

it.effect(
  "a Cloned toast that outlived its clone still closes on Open project, as apps/web (#52906)",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectCloneToasts, { viewingProject: null });
      s.shared(I18n, { locale: "en" })
        .send(listed("running"))
        .sent(Toast.Owner, running)
        .send(listed("done"))
        .sent(Toast.Owner, cloned)
        // The server drops the finished clone; its toast stays, and so does its entry.
        .send(Msg.ReceivedClones({ clones: [] }));
      assert.strictEqual(s.model.tracked["studio:p-1"]?.phase, "done");

      s.send(Msg.ChoseAction({ project, choice: "open" }))
        .sent(Toast.Owner, Toast.close(toastId))
        .emitted(ProjectCloneToastsEvents.RequestedOpenProject({ project }))
        .expectExact(SetCloneToastsSilenced.make({ project, silenced: true }))
        .resolve(SetCloneToastsSilenced, Component.noop);
      assert.isUndefined(s.model.tracked["studio:p-1"]);
    }),
);

it.effect(
  "a closed toast stays closed for its attempt, and is forgotten once its clone leaves",
  () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProjectCloneToasts, { viewingProject: null });
      s.shared(I18n, { locale: "en" })
        .send(listed("running"))
        .sent(Toast.Owner, running)
        .send(Msg.ChoseAction({ project, choice: "closed" }))
        .send(listed("done"));
      assert.isTrue(s.model.tracked["studio:p-1"]?.closed);
      s.send(Msg.ReceivedClones({ clones: [] })).sent(Toast.Owner, Toast.close(toastId));
      assert.isUndefined(s.model.tracked["studio:p-1"]);
    }),
);

it.effect("the open project's draft shows the progress, so no toast shows for it", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(ProjectCloneToasts, { viewingProject: project });
    s.shared(I18n, { locale: "en" })
      .send(listed("running"))
      .expectExact(SetCloneToastsSilenced.make({ project, silenced: true }))
      .resolve(SetCloneToastsSilenced, Component.noop);
    assert.isUndefined(s.model.tracked["studio:p-1"]);
  }),
);
