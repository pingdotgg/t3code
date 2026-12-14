import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import { definition, gitLabUpload } from "../shared/definition.ts";

import * as GitLabCli from "./GitLabCli.ts";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * How `glab` reaches the upload at `url` from a checkout with `remoteUrls`, or null when the
 * checkout names neither its host nor its project. `url` comes from markdown, so it never
 * chooses where the login goes.
 */
export function gitLabUploadApiRequest(
  url: string,
  remoteUrls: ReadonlyArray<string>,
): { readonly path: string; readonly host?: string } | null {
  const parsed = URL.parse(url);
  const upload = parsed === null ? null : gitLabUpload(parsed);
  if (parsed === null || upload === null) return null;
  const path = `projects/${encodeURIComponent(upload.repository)}/uploads/${upload.secret}/${upload.fileName}`;
  const onGitLabHost = remoteUrls.some((remote) => {
    const baseUrl = recognizeRemoteWith(definition, remote)?.baseUrl;
    return baseUrl !== undefined && URL.parse(baseUrl)?.host === parsed.host;
  });
  if (onGitLabHost) return { path, host: parsed.host };
  // A project's web host can differ from the one its remote and `glab auth login` use (an IP
  // address, an SSH alias). With no host given `glab` picks the checkout's, as it does for the
  // merge request itself. GitLab project paths are not case-sensitive.
  const repository = upload.repository.toLowerCase();
  return remoteUrls.some((remote) => parseGitRemoteRepository(remote)?.path === repository)
    ? { path }
    : null;
}

export const make = Effect.gen(function* () {
  const { git } = yield* SourceControlHost;
  const cli = yield* GitLabCli.GitLabCli;

  const apiRequest = (media: { readonly cwd: string; readonly url: string }) =>
    Effect.flatten(git.remotes(media.cwd)).pipe(
      Effect.map(({ remotes }) =>
        gitLabUploadApiRequest(
          media.url,
          remotes.map((remote) => remote.url),
        ),
      ),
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
        ...(api.host === undefined ? {} : { host: api.host }),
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
