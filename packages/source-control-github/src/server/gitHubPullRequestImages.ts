import { markdownImageDestinations } from "@t3tools/shared/markdownDestinations";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as GitHubRest from "./GitHubRest.ts";
import { readPullRequestImages } from "./gitHubImageFiles.ts";
import { uploadPullRequestImages } from "./gitHubImageUpload.ts";

export class GitHubAttachmentError extends Schema.TaggedError<GitHubAttachmentError>()(
  "GitHubAttachmentError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const attachmentError = (cause: Error) =>
  new GitHubAttachmentError({ message: cause.message, cause });

export const preparePullRequestImages = Effect.fn("GitHub.preparePullRequestImages")(function* (
  api: GitHubRest.GitHubRest["Service"],
  input: {
    readonly host: string;
    readonly repository: string;
    readonly attachments: readonly string[];
    readonly body?: string | undefined;
  },
) {
  if (input.host !== "github.com") {
    return yield* new GitHubAttachmentError({ message: "Image uploads require GitHub.com." });
  }
  const images = yield* readPullRequestImages(input.attachments).pipe(
    Effect.mapError(attachmentError),
  );
  const destinations = yield* Effect.try({
    try: () => markdownImageDestinations(input.body ?? ""),
    catch: (cause) =>
      new GitHubAttachmentError({
        message: "Cannot parse image links in the PR description.",
        cause,
      }),
  });
  const urls = yield* uploadPullRequestImages(api, input.repository, images).pipe(
    Effect.mapError(attachmentError),
  );
  const used = new Set<number>();
  let offset = 0;
  let body = "";
  const source = input.body ?? "";
  const byPath = new Map<string, number>();
  for (const [i, image] of images.entries()) {
    byPath.set(image.name, i);
    byPath.set("./" + image.name, i);
    const path = input.attachments[i]!;
    byPath.set(path, i);
    if (isWindowsDrivePath(path)) byPath.set(path.replaceAll("\\", "/"), i);
  }
  for (const { start, end, url } of destinations) {
    const index = byPath.get(safeDecodeURIComponent(url)) ?? byPath.get(url);
    if (index === undefined) continue;
    used.add(index);
    body += source.slice(offset, start) + urls[index];
    offset = end;
  }
  body += source.slice(offset);
  for (const [i, url] of urls.entries()) {
    if (!used.has(i)) body += (body ? "\n\n" : "") + "![Screenshot](" + url + ")";
  }
  return {
    body,
    writeFailed: (cause: { readonly message: string; readonly detail?: string }) =>
      new GitHubAttachmentError({
        message:
          "Could not confirm the PR write. Check the PR before retrying. Uploaded images: " +
          urls.join(" ") +
          " " +
          (cause.detail ?? cause.message),
        cause,
      }),
  };
});
