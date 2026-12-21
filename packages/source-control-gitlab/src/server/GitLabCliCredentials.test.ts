import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitLabCliCredentials from "./GitLabCliCredentials.ts";

/**
 * A scripted glab: `config get <key> --host <host>` reads `config`, falling back to its `""` entry
 * as glab does to top-level keys, `api` refreshes, and `auth status` prints `status`.
 */
function harness(config: Record<string, Record<string, string>>, refreshed?: string, status = "") {
  const runs: Array<SourceControlHost.SourceControlProcessInput> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
    Effect.sync(() => {
      runs.push(input);
      const host = input.args[3] === "--host" ? input.args[4]! : "";
      if (input.args[0] === "auth")
        return TestSourceControlHost.processOutput("", { stderr: status });
      if (input.args[0] === "api") {
        if (refreshed !== undefined) config[input.args[2]!]!.token = refreshed;
        return TestSourceControlHost.processOutput("{}");
      }
      const key = input.args[2]!;
      return TestSourceControlHost.processOutput(
        `${config[host]?.[key] ?? config[""]?.[key] ?? ""}\n`,
      );
    });
  const layer = GitLabCliCredentials.layer.pipe(
    Layer.provide(TestSourceControlHost.layer({ process: { run } })),
  );
  return { layer, runs };
}

const token = (host: string) =>
  GitLabCliCredentials.GitLabCliCredentials.pipe(
    Effect.flatMap((credentials) => credentials.get(host)),
    Effect.map(Option.map(Redacted.value)),
  );

describe("GitLabCliCredentials", () => {
  it.effect("reads only the token glab stores for the host", () => {
    const { layer, runs } = harness({ "gitlab.example.com": { token: "stored" } });
    return Effect.gen(function* () {
      expect(yield* token("GitLab.Example.com")).toEqual(Option.some("stored"));
      expect(runs.map((input) => input.args)).toEqual([
        ["config", "get", "token", "--host", "gitlab.example.com"],
        ["config", "get", "token"],
        ["config", "get", "is_oauth2", "--host", "gitlab.example.com"],
        ["config", "get", "token", "--host", "gitlab.example.com"],
      ]);
      // glab would otherwise answer every host with an ambient token.
      for (const input of runs) {
        expect(input.env).toMatchObject({ GITLAB_TOKEN: "", OAUTH_TOKEN: "", CI_JOB_TOKEN: "" });
      }
      // Cached: a second read asks glab nothing.
      yield* token("gitlab.example.com");
      expect(runs).toHaveLength(4);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the login whose api_host is the host, and nothing for other hosts", () => {
    const { layer } = harness(
      { "gitlab-ssh.example.com": { token: "aliased" } },
      undefined,
      "gitlab-ssh.example.com\n  ✓ REST API Endpoint: https://gitlab.example.com/api/v4/\n",
    );
    return Effect.gen(function* () {
      expect(yield* token("gitlab.example.com")).toEqual(Option.some("aliased"));
      expect(yield* token("attacker.example")).toEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("gives a top-level token only to hosts glab is signed in to", () => {
    const { layer } = harness(
      { "": { token: "global" } },
      undefined,
      "gitlab.example.com\n  ✓ REST API Endpoint: https://gitlab.example.com/api/v4/\n",
    );
    return Effect.gen(function* () {
      expect(yield* token("attacker.example")).toEqual(Option.none());
      expect(yield* token("gitlab.example.com")).toEqual(Option.some("global"));
    }).pipe(Effect.provide(layer));
  });

  it.effect("refreshes an OAuth login through an API call before reading it", () => {
    const { layer, runs } = harness(
      { "gitlab.com": { token: "expired", is_oauth2: "true" } },
      "refreshed",
    );
    return Effect.gen(function* () {
      expect(yield* token("gitlab.com")).toEqual(Option.some("refreshed"));
      expect(runs.map((input) => input.args)).toContainEqual([
        "api",
        "--hostname",
        "gitlab.com",
        "user",
      ]);
    }).pipe(Effect.provide(layer));
  });
});
