import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  environmentFormChoice,
  environmentFormTargets,
  settleFormSave,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import {
  environmentWriteFailure,
  type MatrixEnvironment,
  writeToEnvironments,
} from "./environmentMatrix.ts";

const environment = (id: string, online = true): MatrixEnvironment => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  online,
});
const sameDraft = (left: string, right: string) => left === right;

describe("a form that saves to several environments", () => {
  it("names what was saved and what wasn't when some environments fail", async () => {
    const outcome = await writeToEnvironments(
      ["a", "b", "c"].map((id) => environment(id)),
      (to) =>
        Promise.resolve(
          to.label === "a"
            ? AsyncResult.success(undefined)
            : to.label === "b"
              ? AsyncResult.failure(Cause.fail(new Error("disk full")))
              : { refused: "Managed by Example Corp." },
        ),
    );
    expect(outcome.saved.map(({ label }) => label)).toEqual(["a"]);
    expect(outcome.failed.map(({ refused }) => refused)).toEqual([undefined, true]);
    expect(environmentWriteFailure(outcome, mFallback)).toEqual({
      title: "Not saved on 2 environments",
      message: "b: disk full\nc: Managed by Example Corp.\nSaved on: a",
    });
  });

  it("counts a write that landed before the connection dropped as saved", () => {
    const offline = environment("a", false);
    const id = offline.environmentId;
    const choice = settleFormSave<MatrixEnvironment, string>(
      environmentFormChoice([id]),
      "draft",
      new Set(),
      { saved: [], failed: [{ environment: offline, reason: () => "dropped" }] },
      sameDraft,
    );
    const targets = (now: MatrixEnvironment, landed = false, current = choice) =>
      environmentFormTargets({
        environments: [now],
        choice: current,
        landed: landed ? [id] : [],
        ready: ({ online }) => online,
        lock: () => null,
        lists: () => true,
      });

    const dropped = targets(offline);
    expect(dropped.waiting.map(({ picked }) => picked)).toEqual([true]);
    expect(dropped).toMatchObject({ complete: false, fixed: true });
    // Unticked, it frees the fields but still says the save may have reached it.
    const unticked = targets(offline, false, toggleFormEnvironment(choice, id));
    expect(unticked).toMatchObject({ fixed: false, failure: null });
    expect(unticked.listed[0]?.blocked).toContain("may have reached it");

    // Trying the others again while it's away must not forget that it may have landed.
    const retried = settleFormSave(
      choice,
      "draft",
      new Set(),
      { saved: [environment("b")], failed: [] },
      sameDraft,
    );
    expect(retried.attempt?.outcome.failed.map((failure) => failure.environment.label)).toEqual([
      "a",
    ]);
    expect([...retried.doubted]).toEqual([id]);

    expect(targets(environment("a"), true)).toMatchObject({
      complete: true,
      landed: true,
      failure: null,
    });
    expect(targets(environment("a")).complete).toBe(false);
  });
});
