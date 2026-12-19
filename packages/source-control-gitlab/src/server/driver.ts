import {
  defineSourceControlDriver,
  type SourceControlMediaRequest,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";

import { definition, gitLabUpload } from "../shared/definition.ts";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import * as GitLabIssueTracker from "./GitLabIssueTracker.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

const services = GitLabPullRequestCli.layer.pipe(Layer.provideMerge(GitLabCli.layer));

const makeFetchMedia = Effect.gen(function* () {
  const { git } = yield* SourceControlHost;
  const cli = yield* GitLabCli.GitLabCli;
  return Effect.fn("GitLab.fetchMedia")(
    function* (request: SourceControlMediaRequest) {
      const url = new URL(request.url);
      const upload = gitLabUpload(url);
      if (!request.cwd || !upload || upload.repository !== request.repository) return null;
      // An image in markdown cannot choose the host for an authenticated CLI request.
      const remotes = yield* Effect.flatten(git.remotes(request.cwd));
      if (!remotes.remotes.some((remote) => parseGitRemoteHost(remote.url)?.host === url.host)) {
        return null;
      }
      const chunks: Uint8Array[] = [];
      yield* cli.execute({
        cwd: request.cwd,
        host: url.host,
        args: [
          "api",
          "--hostname",
          url.host,
          `projects/${encodeURIComponent(upload.repository)}/uploads/${upload.secret}/${upload.fileName}`,
        ],
        maxOutputBytes: 10 * 1024 * 1024,
        onStdoutChunk: (chunk) => chunks.push(chunk),
      });
      const bytes = Buffer.concat(chunks);
      const mime = imageMimeTypeFromBytes(bytes);
      if (!mime) return null;
      return HttpClientResponse.fromWeb(
        HttpClientRequest.get(request.url),
        new Response(bytes, { headers: { "content-type": mime } }),
      );
    },
    Effect.orElseSucceed(() => null),
  );
});

const makeInstance = Effect.all({
  sourceControl: GitLabSourceControlProvider.make,
  discovery: Effect.succeed(GitLabSourceControlProvider.discovery),
  pullRequests: GitLabPullRequestProvider.make,
  issues: GitLabIssueTracker.make,
  fetchMedia: makeFetchMedia,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
