import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  dispatchDueProfileReports,
  type ProfileReport,
  type ReportedProfiles,
  takeDueProfileReports,
} from "./BrowserProfileReporter";

const first = EnvironmentId.make("environment-1");
const second = EnvironmentId.make("environment-2");
const input = (recordingFrameRate: number) =>
  ({ profiles: [], defaultProfileId: "default", recordingFrameRate }) as unknown as ProfileReport;

describe("takeDueProfileReports", () => {
  it("reports each environment once per session generation and input", () => {
    const reported: ReportedProfiles = new Map();
    const settings = input(10);
    const targets = new Map([
      [first, 1],
      [second, 1],
    ]);

    expect(
      takeDueProfileReports(reported, targets, settings).map((due) => due.environmentId),
    ).toEqual([first, second]);
    expect(takeDueProfileReports(reported, new Map(targets), settings)).toEqual([]);

    expect(
      takeDueProfileReports(
        reported,
        new Map([
          [first, 2],
          [second, 1],
        ]),
        settings,
      ).map((due) => due.environmentId),
    ).toEqual([first]);
  });

  it("reports every target again when the profile settings change", () => {
    const reported: ReportedProfiles = new Map();
    const targets = new Map([
      [first, 1],
      [second, 1],
    ]);
    takeDueProfileReports(reported, targets, input(10));

    expect(
      takeDueProfileReports(reported, targets, input(30)).map((due) => due.environmentId),
    ).toEqual([first, second]);
  });

  it("reports an environment again once it becomes operable again", () => {
    const reported: ReportedProfiles = new Map();
    const settings = input(10);
    takeDueProfileReports(reported, new Map([[first, 1]]), settings);

    expect(takeDueProfileReports(reported, new Map(), settings)).toEqual([]);
    expect(
      takeDueProfileReports(reported, new Map([[first, 1]]), settings).map(
        (due) => due.environmentId,
      ),
    ).toEqual([first]);
  });

  it("retries after failure without letting a late older failure erase a newer success", async () => {
    const reported: ReportedProfiles = new Map();
    const targets = new Map([[first, 1]]);
    const initial = input(10);
    const updated = input(30);
    const pending: Array<PromiseWithResolvers<AtomCommandResult<unknown, unknown>>> = [];
    const sent: Array<{ readonly environmentId: EnvironmentId; readonly input: ProfileReport }> =
      [];
    const send = (environmentId: EnvironmentId, reportInput: ProfileReport) => {
      sent.push({ environmentId, input: reportInput });
      const deferred = Promise.withResolvers<AtomCommandResult<unknown, unknown>>();
      pending.push(deferred);
      return deferred.promise;
    };

    // First attempt is in-flight; duplicate tick while pending does not re-dispatch.
    const firstRun = dispatchDueProfileReports(reported, targets, initial, send);
    expect(dispatchDueProfileReports(reported, targets, initial, send)).toEqual([]);
    expect(sent).toHaveLength(1);

    // First attempt fails -> next tick retries the same input in the same session.
    pending[0]!.resolve(AsyncResult.failure(Cause.fail(new Error("transient"))));
    await Promise.all(firstRun);

    const retryRun = dispatchDueProfileReports(reported, targets, initial, send);
    expect(sent).toHaveLength(2);

    // Newer report supersedes retryRun (including reverting back to `initial`) and succeeds first.
    const updatedRun = dispatchDueProfileReports(reported, targets, updated, send);
    pending[2]!.resolve(AsyncResult.success(undefined));
    await Promise.all(updatedRun);

    const revertedRun = dispatchDueProfileReports(reported, targets, initial, send);
    pending[3]!.resolve(AsyncResult.success(undefined));
    await Promise.all(revertedRun);
    expect(sent).toHaveLength(4);

    // Older retryRun now settles with Failure -> must not erase revertedRun's newer success.
    pending[1]!.resolve(AsyncResult.failure(Cause.fail(new Error("stale failure"))));
    await Promise.all(retryRun);

    expect(dispatchDueProfileReports(reported, targets, initial, send)).toEqual([]);
    expect(sent).toHaveLength(4);
  });

  it("skips profile lists that are equal by content and reports any change", () => {
    const reported: ReportedProfiles = new Map();
    const targets = new Map([[first, 1]]);
    const work = { id: "work", name: "Work", kind: "persistent" } as const;
    const personal = { id: "personal", name: "Personal", kind: "incognito" } as const;
    const report = (profiles: ProfileReport["profiles"]): ProfileReport => ({
      profiles,
      defaultProfileId: "default",
      recordingFrameRate: 30,
    });

    expect(takeDueProfileReports(reported, targets, report([work, personal]))).toHaveLength(1);
    expect(
      takeDueProfileReports(reported, targets, report([{ ...work }, { ...personal }])),
    ).toEqual([]);
    expect(takeDueProfileReports(reported, targets, report([personal, work]))).toHaveLength(1);
    expect(
      takeDueProfileReports(reported, targets, report([personal, { ...work, kind: "incognito" }])),
    ).toHaveLength(1);
  });
});
