import { PositiveInt, SourceControlRepositoryError } from "@t3tools/contracts";
import { mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { definition } from "../shared/definition.ts";
import * as GitHubRest from "./GitHubRest.ts";
import type { GitHubApiError } from "./GitHubRequestPolicy.ts";

const decodeRepository = decodeJsonResult(
  Schema.Struct({
    id: PositiveInt,
    full_name: Schema.String,
    permissions: Schema.optional(Schema.Struct({ push: Schema.Boolean })),
  }),
);
const decodeAttachment = decodeJsonResult(
  Schema.Struct({
    url: Schema.String.check(
      Schema.isPattern(/^https:\/\/github\.com\/user-attachments\/assets\/[\w-]+$/u),
    ),
  }),
);

const failure = (detail: string, cause?: unknown) =>
  new SourceControlRepositoryError({
    provider: definition.kind,
    operation: "uploadMedia",
    detail,
    cause,
  });

const writeAccess =
  "Uploading attachments requires a GitHub account with write access to the repository.";

function apiFailure(cause: GitHubApiError) {
  switch (cause._tag) {
    case "GitHubApiNotFoundError":
      return failure(
        cause.operation === "getRepository"
          ? "GitHub could not find the repository. Check its name and the selected account."
          : "GitHub refused the attachment. Check that this credential supports uploads and has write access.",
        cause,
      );
    case "GitHubApiResponseError":
      return failure(`GitHub rejected the request (HTTP ${cause.status}).`, cause);
    case "GitHubApiRateLimitError":
    case "SourceControlRateLimitPausedError":
      return failure("GitHub's rate limit was reached. Try again later.", cause);
    case "GitHubApiRequestError":
      return failure("Could not reach GitHub. Check the server's connection and retry.", cause);
    case "GitHubHostDisabledError":
      return failure("GitHub.com is disabled in Settings → Source control & issues.", cause);
    default:
      return failure(
        "Could not authenticate with GitHub. Check the server's GitHub sign-in.",
        cause,
      );
  }
}

// Keep the same file across the repository lookup and any auth retry, restarting at byte zero.
const attachmentBytes = (file: FileSystem.File, size: bigint) =>
  Stream.unfold(
    0n,
    Effect.fnUntraced(function* (position: bigint) {
      if (position >= size) return;
      const chunk = yield* file.readAlloc(Math.min(64 * 1024, Number(size - position)), {
        position,
      });
      if (Option.isNone(chunk)) return yield* failure("The attachment changed during upload.");
      return [chunk.value, position + BigInt(chunk.value.byteLength)] as const;
    }),
  );

export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const fileSystem = yield* FileSystem.FileSystem;

  return Effect.fn("GitHubDriver.uploadMedia")(function* (input: {
    readonly repository: string;
    readonly path: string;
  }) {
    const { repository, path } = input;
    if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/u.test(repository)) {
      return yield* failure("Use a GitHub repository in owner/name form.");
    }
    const name = path.split(/[\\/]/u).at(-1) ?? "";
    const extension = /\.(?:png|jpe?g|gif|webp|svg|mp4|mov|webm)$/iu.exec(name)?.[0];
    const contentType = extension && mediaMimeTypeFromExtension(extension);
    if (!contentType) {
      return yield* failure("Choose a PNG, JPEG, GIF, WebP, SVG, MP4, MOV or WebM file.");
    }
    const unreadable = (cause: unknown) =>
      failure("Could not read the local attachment. Check the file path.", cause);
    const info = yield* fileSystem.lstat(path).pipe(Effect.mapError(unreadable));
    if (info.type !== "File" || info.size === 0n) {
      return yield* failure("Choose a non-empty regular file.");
    }
    const video = contentType.startsWith("video/");
    const limit = video ? 100 : 10;
    if (Number(info.size) > limit * 1024 * 1024) {
      return yield* failure(`The file exceeds GitHub's ${limit} MiB limit.`);
    }
    const file = yield* fileSystem.open(path).pipe(Effect.mapError(unreadable));
    const opened = yield* file.stat.pipe(Effect.mapError(unreadable));
    if (
      opened.dev !== info.dev ||
      Option.getOrNull(opened.ino) !== Option.getOrNull(info.ino) ||
      opened.size !== info.size
    ) {
      return yield* failure("The attachment changed. Check the file and retry.");
    }

    const host = "github.com";
    return yield* api.withRepositoryAccount(
      { host, repository },
      Effect.gen(function* () {
        const response = yield* api
          .rest({
            host,
            operation: "getRepository",
            path: `repos/${repository}`,
            allowReserve: true,
          })
          .pipe(Effect.mapError(apiFailure));
        const repo = decodeRepository(response.body);
        if (
          Result.isFailure(repo) ||
          repo.success.full_name.toLowerCase() !== repository.toLowerCase()
        ) {
          return yield* failure(
            "GitHub did not return the requested repository. Check its current owner and name.",
            Result.isFailure(repo) ? repo.failure : undefined,
          );
        }
        if (!repo.success.permissions?.push) return yield* failure(writeAccess);
        const uploaded = yield* api
          .uploadAttachment({
            repositoryId: repo.success.id,
            name,
            contentType,
            contentLength: Number(info.size),
            bytes: attachmentBytes(file, info.size),
          })
          .pipe(Effect.mapError(apiFailure));
        const asset = decodeAttachment(uploaded.body);
        if (Result.isFailure(asset)) {
          return yield* failure(
            "GitHub accepted the file but did not return a valid attachment URL.",
            asset.failure,
          );
        }
        const { url } = asset.success;
        return { url, markdown: video ? url : `![Image](${url})` };
      }),
    );
  }, Effect.scoped);
});
