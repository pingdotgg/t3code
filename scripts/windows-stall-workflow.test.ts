// @effect-diagnostics nodeBuiltinImport:off - Reads the workflow files as plain text, like GitHub does.
import * as NodeFS from "node:fs";

import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

// Unnamed keys are kept, so an exact comparison also sees an added `if:`, `with:` or `env:`.
const withRest = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]);
const Permissions = Schema.Record(Schema.String, Schema.String);
const decodeWorkflow = Schema.decodeUnknownSync(
  fromYaml(
    withRest({
      permissions: Schema.optional(Permissions),
      jobs: Schema.Record(
        Schema.String,
        withRest({
          name: Schema.optional(Schema.String),
          "runs-on": Schema.optional(Schema.String),
          permissions: Schema.optional(Permissions),
          strategy: Schema.optional(
            withRest({
              matrix: Schema.Record(
                Schema.String,
                Schema.Array(Schema.Union([Schema.String, Schema.Number])),
              ),
            }),
          ),
          steps: Schema.optional(
            Schema.Array(
              withRest({
                name: Schema.optional(Schema.String),
                uses: Schema.optional(Schema.String),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
);

const workflows = {
  "changed files": decodeWorkflow(
    NodeFS.readFileSync(
      new URL("../.github/workflows/windows-check-fork.yml", import.meta.url),
      "utf8",
    ),
  ),
  "full suite": decodeWorkflow(
    NodeFS.readFileSync(
      new URL("../.github/workflows/windows-suite-fork.yml", import.meta.url),
      "utf8",
    ),
  ),
};

const windowsJobs = Object.entries(workflows).flatMap(([workflow, { jobs, ...workflowLevel }]) =>
  Object.values(jobs)
    .filter((job) => job["runs-on"]?.startsWith("windows"))
    .map((job) => ({
      ...job,
      workflow,
      workflowLevel,
      permissions: job.permissions ?? workflowLevel.permissions,
    })),
);

// The sampler finds its own job in the run's job list by this name, so it must be the name GitHub shows.
const jobNames = ({ name = "", strategy }: (typeof windowsJobs)[number]) => {
  const [key, values] = Object.entries(strategy?.matrix ?? {})[0] ?? [];
  return values
    ? values.map((value) => name.replace(`\${{ matrix.${key} }}`, String(value)))
    : [name];
};
const shards = (name: (shard: number) => string) =>
  Array.from({ length: 8 }, (_, index) => name(index + 1));

describe("Windows stall diagnostics", () => {
  it("sample every Windows test job of the changed-files and full-suite runs", () => {
    expect(windowsJobs.flatMap(jobNames)).toEqual([
      "Windows checks",
      ...shards((shard) => `Windows ${shard}/8`),
      ...shards((shard) => `Server ${shard}`),
      "Web",
      "Other packages",
    ]);
  });

  describe.each(windowsJobs)("$workflow job $name", (job) => {
    const steps = job.steps ?? [];
    const start = steps.filter((step) => step.name === "Start Windows stall sampler");
    const publish = steps.filter((step) => step.name === "Publish Windows stall diagnostics");

    it("starts the sampler under its own job name right after checkout, before any install or test", () => {
      expect(start).toHaveLength(1);
      const checkout = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkout).toBe(0);
      expect(steps.indexOf(start[0]!)).toBe(checkout + 1);
      expect(start[0]).toEqual({
        name: "Start Windows stall sampler",
        "continue-on-error": true,
        shell: "pwsh",
        env: {
          WINDOWS_DIAGNOSTICS_TOKEN: "${{ github.token }}",
          WINDOWS_DIAGNOSTICS_JOB: job.name,
        },
        run: "./.github/scripts/windows-stall-sampler.ps1 -Mode Start",
      });
    });

    it("gives the token only to the step that reads the job start", () => {
      expect(job.permissions).toEqual({ actions: "read", contents: "read" });
      const elsewhere = JSON.stringify({
        ...job,
        steps: steps.map((step) => (step === start[0] ? { ...step, env: undefined } : step)),
      });
      // Expressions ignore case and accept the bracket form, as in `secrets['GITHUB_TOKEN']`.
      expect(elsewhere).not.toMatch(/github\s*(\.|\[\s*')\s*token|secrets\s*[.[]/i);
    });

    it("publishes the bounded diagnostics once, last, whatever the tests did", () => {
      expect(publish).toHaveLength(1);
      expect(steps.at(-1)).toBe(publish[0]);
      expect(publish[0]).toEqual({
        name: "Publish Windows stall diagnostics",
        if: "always()",
        "continue-on-error": true,
        "timeout-minutes": 2,
        shell: "pwsh",
        run: [
          "node .github/scripts/windows-stall-report.cjs",
          "./.github/scripts/windows-stall-sampler.ps1 -Mode Diagnostics",
          "",
        ].join("\n"),
      });
    });
  });
});
