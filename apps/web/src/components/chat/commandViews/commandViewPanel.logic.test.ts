import { describe, expect, it } from "vite-plus/test";

import digestOutput from "../../../../../../packages/shared/src/commandViews/fixtures/dp-pair-digest.json?raw";
import initiativeOutput from "../../../../../../packages/shared/src/commandViews/fixtures/dp-initiative-show.json?raw";
import ciGetOutput from "../../../../../../packages/shared/src/commandViews/fixtures/glab-ci-get.json?raw";
import ciStatusOutput from "../../../../../../packages/shared/src/commandViews/fixtures/glab-ci-status.json?raw";
import mrOutput from "../../../../../../packages/shared/src/commandViews/fixtures/glab-mr-view.json?raw";
import { commandViewForOutput, digestLastCheckIn, stageStatus } from "./commandViewPanel.logic";

const MR_COMMAND = "glab mr view 42 -R example/project -F json";
const mrFixture = JSON.parse(mrOutput);

const settled = (command: string, output: string, exitCode?: number) =>
  commandViewForOutput({ command, output, truncated: false, running: false, exitCode });

describe("commandViewForOutput", () => {
  it("gives the merge request view for settled glab mr view JSON with exit 0 or no exit code", () => {
    for (const exitCode of [0, undefined]) {
      expect(settled(MR_COMMAND, mrOutput, exitCode)).toMatchObject({
        view: "glab.mr.view",
        iid: mrFixture.iid,
        title: mrFixture.title,
        state: mrFixture.state,
        webUrl: mrFixture.web_url,
      });
    }
  });

  it.each([
    ["still running", { running: true, truncated: false, exitCode: undefined }],
    ["truncated", { running: false, truncated: true, exitCode: 0 }],
    ["failed with exit 1", { running: false, truncated: false, exitCode: 1 }],
    ["failed with a negative exit code", { running: false, truncated: false, exitCode: -1 }],
  ])("gives no view when the command is %s", (_case, state) => {
    expect(commandViewForOutput({ command: MR_COMMAND, output: mrOutput, ...state })).toBe(
      undefined,
    );
  });

  it.each([
    ["an unknown command", "kubectl get pods -o json", mrOutput],
    ["empty output", MR_COMMAND, ""],
    ["output of an unknown shape", MR_COMMAND, '{"unexpected":true}'],
    ["output that is not JSON", MR_COMMAND, "!42 Example merge request title"],
  ])("gives no view for %s", (_case, command, output) => {
    expect(settled(command, output, 0)).toBeUndefined();
  });

  it.each([
    [
      "glab ci get",
      "glab ci get -R example/project -b example-branch -F json",
      ciGetOutput,
      "glab.ci.get",
    ],
    [
      "glab ci status",
      "glab ci status -R example/project -b example-branch -F json",
      ciStatusOutput,
      "glab.ci.status",
    ],
  ])("gives the pipeline view for %s", (_case, command, output, view) => {
    const fixture = JSON.parse(output);
    const pipeline = fixture.pipeline ?? fixture;
    expect(settled(command, output, 0)).toMatchObject({
      view,
      id: pipeline.id,
      status: pipeline.status,
    });
  });

  it("gives the digest view for dp pair digest JSON", () => {
    const fixture = JSON.parse(digestOutput);
    expect(settled("dp pair digest example-pair --json", digestOutput, 0)).toMatchObject({
      view: "dp.pair.digest",
      state: fixture.state,
      flags: fixture.flags,
      spend: { spentUsd: 187.29, ceilingUsd: 920 },
    });
  });

  it("gives the initiative view for dp initiative show JSON", () => {
    const fixture = JSON.parse(initiativeOutput);
    expect(
      settled("dp initiative show example-initiative --json", initiativeOutput, 0),
    ).toMatchObject({
      view: "dp.initiative.show",
      slug: fixture.initiative.slug,
      title: fixture.initiative.title,
      partCount: fixture.parts.length,
    });
  });
});

describe("stageStatus", () => {
  const job = (status: string, allowFailure = false) => ({
    id: 1,
    name: "job",
    status,
    allowFailure,
    durationSeconds: undefined,
    failureReason: undefined,
    webUrl: undefined,
  });
  const stage = (...jobs: ReturnType<typeof job>[]) => ({ name: "test", jobs });

  it.each([
    ["a blocking failure beside a running job", stage(job("running"), job("failed")), "failed"],
    ["a running job beside a passed one", stage(job("success"), job("running")), "running"],
    ["a waiting job beside a passed one", stage(job("success"), job("pending")), "pending"],
    ["a created job", stage(job("created")), "pending"],
    [
      "an allowed failure beside a passed job",
      stage(job("success"), job("failed", true)),
      "warning",
    ],
    ["an allowed failure alone", stage(job("failed", true)), "warning"],
    ["passed jobs beside a skipped one", stage(job("success"), job("skipped")), "passed"],
    ["only manual and skipped jobs", stage(job("manual", true), job("skipped")), "skipped"],
    ["only canceled jobs", stage(job("canceled")), "skipped"],
    ["no jobs", stage(), "skipped"],
  ])("rolls up %s", (_case, input, expected) => {
    expect(stageStatus(input)).toBe(expected);
  });

  it("rolls up the captured pipeline's stages in run order", () => {
    const view = settled(
      "glab ci get -R example/project -b example-branch -F json",
      ciGetOutput,
      0,
    );
    const stages = view?.view === "glab.ci.get" ? view.stages : [];
    // The fixture's jobs: .pre success, build manual, security success, test success, and an
    // allowed-to-fail maintenance failure.
    expect(stages.map((entry) => [entry.name, stageStatus(entry)])).toEqual([
      [".pre", "passed"],
      ["build", "skipped"],
      ["security", "passed"],
      ["test", "passed"],
      ["maintenance", "warning"],
    ]);
  });
});

describe("digestLastCheckIn", () => {
  const digest = (sections: ReadonlyArray<{ name: string; lines: ReadonlyArray<string> }>) => ({
    view: "dp.pair.digest" as const,
    state: undefined,
    mode: undefined,
    flags: [],
    spend: undefined,
    sections,
  });

  it("reads the timestamp from the captured digest's activity line", () => {
    const fixture = JSON.parse(digestOutput);
    expect(fixture.sections.activity).toEqual(["dp activity: 2026-11-28T18:52:04.785791919Z"]);
    const view = settled("dp pair digest example-pair --json", digestOutput, 0);
    expect(view?.view === "dp.pair.digest" ? digestLastCheckIn(view) : null).toBe(
      "2026-11-28T18:52:04.785791919Z",
    );
  });

  it("gives nothing without an activity section or a timestamp in it", () => {
    expect(digestLastCheckIn(digest([{ name: "spend", lines: ["2026-11-28T18:52:04Z"] }]))).toBe(
      undefined,
    );
    expect(digestLastCheckIn(digest([{ name: "activity", lines: [] }]))).toBeUndefined();
    expect(
      digestLastCheckIn(digest([{ name: "activity", lines: ["dp activity: none"] }])),
    ).toBeUndefined();
  });
});
