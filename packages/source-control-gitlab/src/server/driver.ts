import {
  defineSourceControlDriver,
  type SourceControlMediaRequest,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { canonicalRepositoryPath } from "@t3tools/shared/git";

import { definition, gitLabUpload } from "../shared/definition.ts";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import * as GitLabIssueTracker from "./GitLabIssueTracker.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

const services = GitLabPullRequestCli.layer.pipe(Layer.provideMerge(GitLabCli.layer));

export const makeMedia = Effect.gen(function* () {
  const { git } = yield* SourceControlHost;
  const cli = yield* GitLabCli.GitLabCli;
  const httpClient = yield* HttpClient.HttpClient;
  // Only the change request's own project, on a host the checkout pushes to: an image in markdown
  // cannot choose where the CLI's login goes. Anything else the client loads directly.
  const accepted = Effect.fn("GitLab.acceptedUpload")(
    function* (request: Omit<SourceControlMediaRequest, "headers">) {
      const url = new URL(request.url);
      const upload = gitLabUpload(url);
      if (
        !request.cwd ||
        !upload ||
        request.repository === undefined ||
        canonicalRepositoryPath(upload.repository) !== canonicalRepositoryPath(request.repository)
      ) {
        return null;
      }
      const remotes = yield* Effect.flatten(git.remotes(request.cwd));
      return remotes.remotes.some((remote) => parseGitRemoteHost(remote.url)?.host === url.host)
        ? { cwd: request.cwd, host: url.host, upload }
        : null;
    },
    Effect.orElseSucceed(() => null),
  );
  const fetchMedia = Effect.fn("GitLab.fetchMedia")(
    function* (request: SourceControlMediaRequest) {
      const target = yield* accepted(request);
      if (target === null) return null;
      const { cwd, host, upload } = target;
      const chunks: Uint8Array[] = [];
      const fetched = yield* cli
        .execute({
          cwd,
          host,
          args: [
            "api",
            "--hostname",
            host,
            `projects/${encodeURIComponent(upload.repository)}/uploads/${upload.secret}/${upload.fileName}`,
          ],
          maxOutputBytes: 10 * 1024 * 1024,
          onStdoutChunk: (chunk) => chunks.push(chunk),
        })
        .pipe(Effect.option);
      const bytes = Buffer.concat(chunks);
      const mime = fetched._tag === "Some" ? imageMimeTypeFromBytes(bytes) : null;
      if (mime) {
        return HttpClientResponse.fromWeb(
          HttpClientRequest.get(request.url),
          new Response(bytes, { headers: { "content-type": mime } }),
        );
      }
      // No glab login for the host, or a GitLab before 17.4 without the uploads API: a public
      // project still serves the upload as the browser would load it, from the same host.
      return yield* httpClient.execute(
        HttpClientRequest.get(request.url).pipe(HttpClientRequest.setHeaders(request.headers)),
      );
    },
    Effect.orElseSucceed(() => null),
  );
  return {
    fetchMedia,
    acceptsMedia: (request: Omit<SourceControlMediaRequest, "headers">) =>
      accepted(request).pipe(Effect.map((target) => target !== null)),
  };
});

const makeInstance = Effect.all({
  sourceControl: GitLabSourceControlProvider.make,
  discovery: Effect.succeed(GitLabSourceControlProvider.discovery),
  pullRequests: GitLabPullRequestProvider.make,
  issues: GitLabIssueTracker.make,
  media: makeMedia,
}).pipe(Effect.map(({ media, ...instance }) => ({ ...instance, ...media })));

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
