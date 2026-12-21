// oxlint-disable effecttsgo/node-builtin-import -- Stands in for az writing the attachment.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsMediaFetch from "./azureDevOpsMediaFetch.ts";

const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>((input) =>
  Effect.sync(() => {
    NodeFS.writeFileSync(input.args[input.args.indexOf("--out-file") + 1]!, "PNG bytes");
    return {
      exitCode: ChildProcessSpawner.ExitCode(0),
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }),
);

const support = Layer.mergeAll(
  TestSourceControlHost.layer({ process: { run } }),
  NodeServices.layer,
  Layer.succeed(HostProcess.Platform, "linux"),
);
const layer = Layer.mergeAll(AzureDevOpsCli.layer.pipe(Layer.provide(support)), support);

it.effect("downloads a pull request attachment with az and serves its bytes", () =>
  Effect.gen(function* () {
    const fetchMedia = yield* AzureDevOpsMediaFetch.make;
    const response = yield* fetchMedia({
      url: "https://dev.azure.com/acme/My%20Project/_apis/git/repositories/web/pullRequests/17/attachments/shot%201.png",
      headers: {},
    });
    expect(response?.status).toBe(200);
    expect(yield* response!.text).toBe("PNG bytes");
    expect(run.mock.calls[0]![0].args).toEqual(
      expect.arrayContaining([
        "--organization",
        "https://dev.azure.com/acme",
        "project=My Project",
        "repositoryId=web",
        "pullRequestId=17",
        "fileName=shot 1.png",
      ]),
    );
    // Azure DevOps Server on another host never gets the credential az holds for Services.
    expect(
      yield* fetchMedia({
        url: "https://tfs.example.com/acme/web/_apis/git/repositories/web/pullRequests/17/attachments/shot.png",
        headers: {},
      }),
    ).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
