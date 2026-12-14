import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { gitHubMediaUrl } from "../shared/gitHubMedia.ts";
import type { GitHubApiError } from "./GitHubRequestPolicy.ts";
import type * as GitHubRest from "./GitHubRest.ts";

const decodeRepository = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int.check(Schema.isGreaterThan(0)),
      permissions: Schema.Struct({ push: Schema.Boolean }),
    }),
  ),
);
const decodeAsset = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String.check(Schema.isMaxLength(256)) })),
);

function attachmentUrl(response: GitHubRest.GitHubRestResponse) {
  const asset = decodeAsset(response.body);
  if (response.truncated || response.invalidUtf8 || Option.isNone(asset)) return null;
  const { url } = asset.value;
  const target = URL.parse(url);
  return target !== null &&
    url.startsWith("https://github.com/user-attachments/assets/") &&
    gitHubMediaUrl(target)?.fetchUrl === url
    ? url
    : null;
}

const writeAccess = "Use a GitHub.com credential with write access to the target repository.";

function requestHint(error: GitHubApiError) {
  switch (error._tag) {
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return "GitHub rate limited the request. Wait and try again.";
    case "GitHubApiRequestError":
      return "Check the server's connection to GitHub.com and retry.";
    case "GitHubApiResponseError":
      if (error.status >= 300 && error.status < 400) {
        return "GitHub redirected the request. Check the current repository name and retry.";
      }
      if (error.status === 422) return "Check the image format and size, then retry.";
      if (error.status === 403) return writeAccess;
      return `GitHub returned HTTP ${error.status}. Check the target repository and retry.`;
    default:
      return writeAccess;
  }
}

export class GitHubImageUploadError extends Schema.TaggedError<GitHubImageUploadError>()(
  "GitHubImageUploadError",
  {
    hint: Schema.String,
    uploaded: Schema.optionalKey(Schema.Array(Schema.String)),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (!this.uploaded) return `Could not verify the GitHub upload target. ${this.hint}`;
    const completed = this.uploaded.length ? ` Already uploaded: ${this.uploaded.join(" ")}` : "";
    return `Could not upload image ${this.uploaded.length + 1}. ${this.hint}${completed}`;
  }
}

export const uploadPullRequestImages = Effect.fn("GitHubRest.uploadPullRequestImages")(function* (
  api: GitHubRest.GitHubRest["Service"],
  repository: string,
  images: readonly {
    readonly name: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
  }[],
): Effect.fn.Return<readonly string[], GitHubImageUploadError> {
  if (images.length === 0) return [];
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/u.test(repository)) {
    return yield* new GitHubImageUploadError({ hint: "Specify a GitHub.com owner/repository." });
  }
  const response = yield* api
    .rest({
      host: "github.com",
      operation: "getRepository",
      path: `repos/${repository}`,
      redirect: "manual",
    })
    .pipe(
      Effect.mapError((cause) => new GitHubImageUploadError({ hint: requestHint(cause), cause })),
    );
  const target = decodeRepository(response.body);
  if (
    response.truncated ||
    response.invalidUtf8 ||
    Option.isNone(target) ||
    !target.value.permissions.push
  ) {
    return yield* new GitHubImageUploadError({ hint: writeAccess });
  }

  const uploaded: string[] = [];
  for (const { name, contentType, bytes } of images) {
    const answer = yield* api
      .rest({
        host: "github.com",
        operation: "uploadUserAttachment",
        method: "POST",
        path: "user-attachments/assets",
        upload: { name, contentType, repositoryId: target.value.id },
        body: bytes,
        timeout: "2 minutes",
      })
      .pipe(
        Effect.mapError(
          (cause) => new GitHubImageUploadError({ hint: requestHint(cause), uploaded, cause }),
        ),
      );
    const url = attachmentUrl(answer);
    if (url === null) {
      return yield* new GitHubImageUploadError({
        hint: "GitHub returned no valid attachment URL. Check the upload before retrying.",
        uploaded,
      });
    }
    uploaded.push(url);
  }
  return uploaded;
});
