// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { parseCommandView, summarizeCommandExecution } from "./registry.ts";

const fixtureText = (name: string) =>
  NodeFS.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const mrOutput = fixtureText("glab-mr-view.json");
const mrFixture = JSON.parse(mrOutput);
const ciGetOutput = fixtureText("glab-ci-get.json");
const ciGetFixture = JSON.parse(ciGetOutput);
const ciStatusOutput = fixtureText("glab-ci-status.json");
const ciStatusFixture = JSON.parse(ciStatusOutput);

const MR_COMMAND = "glab mr view 42 -R example/project -F json";
const CI_GET_COMMAND = "glab ci get -R example/project -b example-branch -F json";
const CI_STATUS_COMMAND = "glab ci status -R example/project -b example-branch -F json";

const succeeded = (command: string, output: string) =>
  summarizeCommandExecution({ command, output, exitCode: 0, running: false });

describe("glab mr view", () => {
  it("summarizes the captured merge request from its state, draft and head pipeline", () => {
    expect(mrFixture.state).toBe("opened");
    expect(mrFixture.draft).toBe(true);
    expect(mrFixture.head_pipeline.status).toBe("success");
    expect(succeeded(MR_COMMAND, mrOutput)).toEqual({
      view: "glab.mr.view",
      subject: "!42",
      chips: [
        { fact: "status", value: "opened", tone: "info" },
        { fact: "flag", value: "draft" },
        { fact: "status", value: "success", tone: "success" },
      ],
    });
  });

  it("leaves out the draft chip for a ready merge request and the pipeline chip without one", () => {
    const output = JSON.stringify({ ...mrFixture, draft: false, head_pipeline: null });
    expect(succeeded(MR_COMMAND, output)?.chips).toEqual([
      { fact: "status", value: "opened", tone: "info" },
    ]);
  });

  it.each([
    ["merged", "failed", "success", "error"],
    ["closed", "canceled", undefined, undefined],
    ["opened", "running", "info", "info"],
  ] as const)(
    "tones a %s merge request with a %s pipeline",
    (state, pipelineStatus, stateTone, pipelineTone) => {
      const output = JSON.stringify({
        ...mrFixture,
        state,
        draft: false,
        head_pipeline: { ...mrFixture.head_pipeline, status: pipelineStatus },
      });
      expect(succeeded(MR_COMMAND, output)?.chips).toEqual([
        { fact: "status", value: state, ...(stateTone ? { tone: stateTone } : {}) },
        { fact: "status", value: pipelineStatus, ...(pipelineTone ? { tone: pipelineTone } : {}) },
      ]);
    },
  );

  it.each([
    ["a number", "glab mr view 42 -F json", "!42"],
    ["a number after a repo flag", "glab mr view -R example/project 42 -F json", "!42"],
    [
      "a URL",
      "glab mr view https://gitlab.example.com/example/project/-/merge_requests/42 -F json",
      "!42",
    ],
    ["a branch", "glab mr view example-branch -F json", "example-branch"],
  ])("takes the subject from %s", (_case, command, subject) => {
    expect(
      summarizeCommandExecution({ command, output: undefined, exitCode: undefined, running: true }),
    ).toEqual({ view: "glab.mr.view", subject, chips: [] });
  });

  it("has no subject while running without an argument, then takes it from the output", () => {
    const command = "glab mr view -F json";
    expect(
      summarizeCommandExecution({ command, output: undefined, exitCode: undefined, running: true }),
    ).toEqual({ view: "glab.mr.view", chips: [] });
    expect(succeeded(command, mrOutput)?.subject).toBe(`!${mrFixture.iid}`);
  });

  it("parses the captured merge request into its view", () => {
    expect(parseCommandView(MR_COMMAND, mrOutput)).toEqual({
      view: "glab.mr.view",
      iid: mrFixture.iid,
      title: mrFixture.title,
      state: mrFixture.state,
      draft: mrFixture.draft,
      sourceBranch: mrFixture.source_branch,
      targetBranch: mrFixture.target_branch,
      author: mrFixture.author.name,
      webUrl: mrFixture.web_url,
      mergeStatus: mrFixture.detailed_merge_status,
      hasConflicts: mrFixture.has_conflicts,
      blockingDiscussionsResolved: mrFixture.blocking_discussions_resolved,
      pipeline: {
        id: mrFixture.head_pipeline.id,
        status: mrFixture.head_pipeline.status,
        webUrl: mrFixture.head_pipeline.web_url,
      },
    });
  });
});

describe("glab ci get and ci status", () => {
  const failedJob = ciGetFixture.jobs.find((job: { status: string }) => job.status === "failed");

  it("reads the captured pipeline's facts the summaries rely on", () => {
    expect(ciGetFixture.status).toBe("success");
    expect(ciStatusFixture.pipeline.status).toBe("success");
    expect(ciGetFixture.jobs).toHaveLength(5);
    expect(failedJob.allow_failure).toBe(true);
  });

  it.each([
    ["glab.ci.get", CI_GET_COMMAND, ciGetOutput],
    ["glab.ci.status", CI_STATUS_COMMAND, ciStatusOutput],
  ])("summarizes %s from status, failed jobs and stages", (view, command, output) => {
    expect(succeeded(command, output)).toEqual({
      view,
      subject: "example-branch",
      chips: [
        { fact: "status", value: "success", tone: "success" },
        { fact: "failedJobs", count: 1, tone: "warning" },
        { fact: "stages", count: 5 },
      ],
    });
  });

  it("tones failed jobs as errors when one of them was not allowed to fail", () => {
    const output = JSON.stringify({
      ...ciGetFixture,
      status: "failed",
      jobs: ciGetFixture.jobs.map((job: { id: number }) =>
        job.id === failedJob.id ? { ...job, allow_failure: false } : job,
      ),
    });
    expect(succeeded(CI_GET_COMMAND, output)?.chips).toEqual([
      { fact: "status", value: "failed", tone: "error" },
      { fact: "failedJobs", count: 1, tone: "error" },
      { fact: "stages", count: 5 },
    ]);
  });

  it("leaves out the failed-jobs chip when no job failed", () => {
    const output = JSON.stringify({
      ...ciGetFixture,
      jobs: ciGetFixture.jobs.map((job: object) => ({ ...job, status: "success" })),
    });
    expect(succeeded(CI_GET_COMMAND, output)?.chips).toEqual([
      { fact: "status", value: "success", tone: "success" },
      { fact: "stages", count: 5 },
    ]);
  });

  it("counts two failed jobs", () => {
    const output = JSON.stringify({
      ...ciGetFixture,
      jobs: ciGetFixture.jobs.map((job: { stage: string }) =>
        job.stage === "test" || job.stage === "maintenance" ? { ...job, status: "failed" } : job,
      ),
    });
    expect(succeeded(CI_GET_COMMAND, output)?.chips[1]).toEqual({
      fact: "failedJobs",
      count: 2,
      tone: "error",
    });
  });

  it.each([
    ["a pipeline id", "glab ci get -p 1000 -F json", "#1000"],
    ["a long pipeline id flag", "glab ci get --pipeline-id=1000 -F json", "#1000"],
    ["a branch", "glab ci status --branch example-branch -F json", "example-branch"],
  ])("takes the subject from %s", (_case, command, subject) => {
    expect(
      summarizeCommandExecution({ command, output: undefined, exitCode: undefined, running: true })
        ?.subject,
    ).toBe(subject);
  });

  it("parses the captured pipeline with stages in run order", () => {
    const view = parseCommandView(CI_GET_COMMAND, ciGetOutput);
    expect(view).toMatchObject({
      view: "glab.ci.get",
      id: ciGetFixture.id,
      status: ciGetFixture.status,
      ref: ciGetFixture.ref,
      webUrl: ciGetFixture.web_url,
      durationSeconds: ciGetFixture.duration,
      finishedAt: ciGetFixture.finished_at,
    });
    expect(view?.view === "glab.ci.get" && view.stages.map((stage) => stage.name)).toEqual([
      ".pre",
      "build",
      "security",
      "test",
      "maintenance",
    ]);
    expect(view?.view === "glab.ci.get" && view.stages[4]?.jobs).toEqual([
      {
        id: failedJob.id,
        name: failedJob.name,
        status: "failed",
        allowFailure: true,
        durationSeconds: failedJob.duration,
        failureReason: failedJob.failure_reason,
        webUrl: failedJob.web_url,
      },
    ]);
  });

  it("parses ci status output from its pipeline and jobs", () => {
    const view = parseCommandView(CI_STATUS_COMMAND, ciStatusOutput);
    expect(view).toMatchObject({
      view: "glab.ci.status",
      id: ciStatusFixture.pipeline.id,
      status: ciStatusFixture.pipeline.status,
    });
    expect(view?.view === "glab.ci.status" && view.stages).toHaveLength(5);
  });

  it("does not read ci get output as ci status output", () => {
    expect(parseCommandView(CI_STATUS_COMMAND, ciGetOutput)).toBeUndefined();
  });
});
