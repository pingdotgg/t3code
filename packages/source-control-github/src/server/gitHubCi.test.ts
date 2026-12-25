import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubCi from "./gitHubCi.ts";

const apiLayer = (rest: GitHubRest.GitHubRest["Service"]["rest"]) =>
  Layer.succeed(GitHubRest.GitHubRest, {
    rest,
    credential: () => Effect.succeed({ token: Redacted.make("token"), fingerprint: "test" }),
    appCredential: () => Effect.succeedNone,
  });

const input = {
  cwd: "/w",
  host: "github.com",
  repository: "acme/app",
  branch: "main",
  sha: "abc123",
};
const run = (id: number, status: string, conclusion: string | null) => ({
  id,
  workflow_id: id,
  name: `Workflow ${id}`,
  event: "push",
  head_sha: input.sha,
  head_branch: "main",
  html_url: `https://github.com/acme/app/actions/runs/${id}`,
  status,
  conclusion,
  run_attempt: 2,
});

it.effect.each([
  { yaml: "on: workflow_dispatch", state: "not-expected" },
  { yaml: "on: push", state: "expected" },
  { yaml: "on:\n  push:\n    branches: [main]", state: "expected" },
  { yaml: "on:\n  push:\n    branches: [release]", state: "not-expected" },
  { yaml: "on:\n  push:\n    paths: ['src/**']", state: "unknown" },
  { yaml: "on: pull_request", state: "unknown" },
  { yaml: "on:\n  push:\n    branches: [release]\n  pull_request:", state: "unknown" },
  { yaml: "on: [", state: "unknown" },
])("introspects workflow triggers conservatively ($state: $yaml)", ({ yaml, state }) =>
  Effect.gen(function* () {
    const service = yield* GitHubCi.make.pipe(
      Effect.provide(
        apiLayer(({ path }) =>
          Effect.succeed({
            status: 200,
            headers: {},
            truncated: false,
            invalidUtf8: false,
            body: JSON.stringify(
              path.includes("ci.yml")
                ? { encoding: "base64", content: Buffer.from(yaml).toString("base64") }
                : [{ type: "file", path: ".github/workflows/ci.yml" }],
            ),
          }),
        ),
      ),
    );
    expect((yield* service.expectation!(input)).state).toBe(state);
  }),
);

it.effect(
  "tracks all workflow runs for a main push, waits for discovery, and rejects superseded heads",
  () =>
    Effect.gen(function* () {
      let head = input.sha;
      let runs: ReturnType<typeof run>[] = [];
      let building = true;
      const service = yield* GitHubCi.make.pipe(
        Effect.provide(
          apiLayer(({ path }) =>
            Effect.sync(() => {
              const body = path.includes("branches/")
                ? { commit: { sha: head } }
                : path.includes("/jobs?")
                  ? {
                      total_count: 1,
                      jobs: [
                        {
                          id: path.includes("/runs/1/") ? 11 : 22,
                          name: "build",
                          status: path.includes("/runs/1/")
                            ? "completed"
                            : building
                              ? "in_progress"
                              : "completed",
                          conclusion: path.includes("/runs/1/")
                            ? "success"
                            : building
                              ? null
                              : "failure",
                          html_url: null,
                        },
                      ],
                    }
                  : { total_count: runs.length, workflow_runs: runs };
              return {
                status: 200,
                headers: {},
                body: JSON.stringify(body),
                truncated: false,
                invalidUtf8: false,
              };
            }),
          ),
        ),
      );
      expect(yield* service.read(input)).toEqual({ current: true, pipeline: null });
      runs = [
        run(1, "completed", "success"),
        run(2, "in_progress", null),
        { ...run(3, "completed", "failure"), head_sha: "old" },
      ];
      expect(yield* service.read(input)).toMatchObject({
        current: true,
        pipeline: { sha: input.sha, status: "running", jobs: [{ id: "11" }, { id: "22" }] },
      });
      building = false;
      runs = [run(1, "completed", "success"), run(2, "completed", "failure")];
      expect(yield* service.read(input)).toMatchObject({
        pipeline: {
          status: "failed",
          jobs: [{ name: "Workflow 1 / build" }, { name: "Workflow 2 / build" }],
        },
      });
      head = "newer";
      expect(yield* service.read(input)).toEqual({ current: false, pipeline: null });
    }),
);

it.effect(
  "does not lose failures past the first jobs page or repair a GitLab manual job on GitHub",
  () =>
    Effect.gen(function* () {
      const service = yield* GitHubCi.make.pipe(
        Effect.provide(
          apiLayer(({ path, method }) =>
            Effect.sync(() => {
              if (method === "POST") throw new Error("Manual jobs must not send a GitHub mutation");
              const body = path.includes("branches/")
                ? { commit: { sha: input.sha } }
                : path.includes("/jobs?")
                  ? {
                      total_count: 101,
                      jobs: path.endsWith("page=1")
                        ? Array.from({ length: 100 }, (_, id) => ({
                            id,
                            name: `build ${id}`,
                            status: "completed",
                            conclusion: "success",
                            html_url: null,
                          }))
                        : [
                            {
                              id: 101,
                              name: "late failure",
                              status: "completed",
                              conclusion: "failure",
                              html_url: null,
                            },
                          ],
                    }
                  : { total_count: 1, workflow_runs: [run(1, "completed", "failure")] };
              return {
                status: 200,
                headers: {},
                body: JSON.stringify(body),
                truncated: false,
                invalidUtf8: false,
              };
            }),
          ),
        ),
      );
      const result = yield* service.read(input);
      expect(result.pipeline?.jobs).toHaveLength(101);
      expect(result.pipeline?.jobs.at(-1)).toMatchObject({ status: "failed" });
      expect(
        (yield* service.run({ ...input, jobId: "101", action: "play-job" }).pipe(Effect.flip))
          .message,
      ).toContain("manual jobs");
    }),
);
