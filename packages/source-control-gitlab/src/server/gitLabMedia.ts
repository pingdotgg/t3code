import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import {
  parseGitRemoteHost,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import { definition, gitLabUpload } from "../shared/definition.ts";

import * as GitLabCli from "./GitLabCli.ts";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const SIGNED_IN_TTL = Duration.minutes(10);
const SIGNED_OUT_TTL = Duration.seconds(30);

class SignInLookup extends Data.Class<{ readonly cwd: string; readonly host: string }> {}

/**
 * How `glab` reaches the upload at `url` from a checkout with `remoteUrls`, or null when the
 * checkout names neither its host nor its project. `url` comes from markdown, so it never
 * chooses where the login goes. `unconfirmed` hosts are GitLab only if `glab` has a login there.
 */
export function gitLabUploadApiRequest(
  url: string,
  remoteUrls: ReadonlyArray<string>,
): { readonly path: string; readonly host: string; readonly unconfirmed?: true } | null {
  const parsed = URL.parse(url);
  const upload = parsed === null ? null : gitLabUpload(parsed);
  if (parsed === null || upload === null) return null;
  const path = `projects/${encodeURIComponent(upload.repository)}/uploads/${upload.secret}/${upload.fileName}`;
  const onGitLabHost = remoteUrls.some((remote) => {
    const baseUrl = recognizeRemoteWith(definition, remote)?.baseUrl;
    return baseUrl !== undefined && URL.parse(baseUrl)?.host === parsed.host;
  });
  if (onGitLabHost) return { path, host: parsed.host };
  // A project's web host can differ from the one its remote and `glab auth login` use, such as
  // an IP address, so the remote that names the project names the host. Any forge can have a
  // project of that path. GitLab project paths are not case-sensitive.
  const repository = upload.repository.toLowerCase();
  const host = remoteUrls
    .filter((remote) => parseGitRemoteRepository(remote)?.path === repository)
    .map((remote) => parseGitRemoteHost(remote)?.host)
    .find((remoteHost) => remoteHost !== undefined);
  return host === undefined ? null : { path, host, unconfirmed: true };
}

export const make = Effect.gen(function* () {
  const { git } = yield* SourceControlHost;
  const cli = yield* GitLabCli.GitLabCli;

  // The test T3 Code itself uses to tell that a remote on an unlabelled host is GitLab.
  const signedIn = yield* Cache.makeWith(
    ({ cwd, host }: SignInLookup) =>
      cli
        .execute({ cwd, host, args: ["auth", "status", "--hostname", host], timeoutMs: 5_000 })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
    {
      capacity: 64,
      timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value ? SIGNED_IN_TTL : SIGNED_OUT_TTL),
    },
  );

  const apiRequest = Effect.fnUntraced(
    function* (media: { readonly cwd: string; readonly url: string }) {
      const { remotes } = yield* Effect.flatten(git.remotes(media.cwd));
      const request = gitLabUploadApiRequest(
        media.url,
        remotes.map((remote) => remote.url),
      );
      if (
        request?.unconfirmed &&
        !(yield* Cache.get(signedIn, new SignInLookup({ cwd: media.cwd, host: request.host })))
      ) {
        return null;
      }
      return request;
    },
    Effect.orElseSucceed(() => null),
  );

  const fetchMedia = Effect.fn("GitLabMedia.fetchMedia")(
    function* (request: SourceControlMediaRequest) {
      const api =
        request.cwd === undefined ? null : yield* apiRequest({ ...request, cwd: request.cwd });
      if (request.cwd === undefined || api === null) return null;
      const chunks: Array<Uint8Array> = [];
      yield* cli.execute({
        cwd: request.cwd,
        host: api.host,
        args: ["api", api.path],
        maxOutputBytes: MAX_UPLOAD_BYTES,
        onStdoutChunk: (chunk) => chunks.push(chunk),
      });
      const bytes = Buffer.concat(chunks);
      // The API answers a missing upload with JSON, and an upload can be any file.
      const contentType = imageMimeTypeFromBytes(bytes);
      if (contentType === null) return null;
      return HttpClientResponse.fromWeb(
        HttpClientRequest.get(request.url),
        new Response(bytes, { headers: { "content-type": contentType } }),
      );
    },
    Effect.orElseSucceed(() => null),
  );

  return {
    fetchMedia,
    acceptsMedia: (media: { readonly cwd: string; readonly url: string }) =>
      apiRequest(media).pipe(Effect.map((api) => api !== null)),
  };
});
