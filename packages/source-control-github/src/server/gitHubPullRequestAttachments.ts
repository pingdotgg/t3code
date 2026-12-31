import {
  decodeMarkdownString,
  markdownLinkDestinations,
  safeDecodeURIComponent,
} from "@t3tools/shared/markdownLinks";
import type { PullRequestAttachment } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubRest from "./GitHubRest.ts";

export class AttachmentError extends Schema.TaggedError<AttachmentError>()(
  "GitHubAttachmentError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const Repository = Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)) });
const decodeRepository = Schema.decodeUnknownEffect(Schema.fromJsonString(Repository));
const decodePull = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      base: Schema.Struct({ repo: Repository }),
      body: Schema.NullOr(Schema.String),
    }),
  ),
);
const decodeAsset = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);

const pathKey = (path: string) => (path.startsWith("./") ? path.slice(2) : path);

function attach(
  body: string,
  uploads: ReadonlyArray<{ file: PullRequestAttachment; url: string }>,
  replace: boolean,
) {
  const byPath = new Map(uploads.map((upload) => [pathKey(upload.file.path), upload]));
  const referenced = new Set<PullRequestAttachment>();
  const edits: Array<{ start: number; end: number; text: string }> = [];
  if (replace) {
    for (const { href, hrefStart, start, image } of markdownLinkDestinations(body)) {
      const upload =
        byPath.get(pathKey(href)) ??
        byPath.get(pathKey(safeDecodeURIComponent(decodeMarkdownString(href))));
      if (!upload) continue;
      referenced.add(upload.file);
      if (image && upload.file.mimeType.startsWith("video/")) {
        edits.push({ start, end: start + 1, text: "" });
      }
      edits.push({ start: hrefStart, end: hrefStart + href.length, text: upload.url });
    }
  }
  let cursor = 0;
  let result = "";
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    result += body.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  result += body.slice(cursor);
  for (const { file, url } of uploads) {
    if (referenced.has(file)) continue;
    const alt = file.name.replace(/[[\]\\\r\n]/g, " ");
    const markdown = file.mimeType.startsWith("image/") ? `![${alt}](${url})` : url;
    result += result.length === 0 ? markdown : `\n\n${markdown}`;
  }
  return result;
}

// Upload against the base repository, which can differ from the checkout on a fork.
export const bodyWithAttachments = Effect.fn("GitHub.bodyWithAttachments")(function* (input: {
  readonly host: string;
  readonly repository: string;
  readonly number?: number;
  readonly body: string | undefined;
  readonly attachments: ReadonlyArray<PullRequestAttachment>;
}) {
  const { host, repository } = input;
  if (!GitHubCredentials.isGitHubDotCom(host)) {
    return yield* new AttachmentError({ message: "Attachments require GitHub Cloud." });
  }
  const api = yield* GitHubRest.GitHubRest;
  const path = `repos/${repository}`;
  const read = api.rest({
    host,
    operation: "readAttachmentTarget",
    path: input.number === undefined ? path : `${path}/pulls/${input.number}`,
  });
  const invalid = (cause: unknown) =>
    new AttachmentError({
      message: "GitHub returned an unreadable attachment target or URL.",
      cause,
    });
  const readPull = read.pipe(
    Effect.flatMap((response) => decodePull(response.body).pipe(Effect.mapError(invalid))),
  );
  const repo =
    input.number === undefined
      ? yield* decodeRepository((yield* read).body).pipe(Effect.mapError(invalid))
      : (yield* readPull).base.repo;
  const uploads = [];
  for (const file of input.attachments) {
    const query = new URLSearchParams({
      name: file.name,
      content_type: file.mimeType,
      repository_id: String(repo.id),
    });
    const answer = yield* api
      .rest({
        host,
        operation: "uploadPullRequestAttachment",
        method: "POST",
        path: `user-attachments/assets?${query}`,
        upload: file.bytes,
        timeout: "5 minutes",
      })
      .pipe(
        Effect.catchTags({
          GitHubApiNotFoundError: (cause) =>
            Effect.fail(
              new AttachmentError({
                message:
                  "GitHub refused the attachment. Uploading requires write access to the base repository.",
                cause,
              }),
            ),
        }),
      );
    const { url } = yield* decodeAsset(answer.body).pipe(Effect.mapError(invalid));
    if (!url.startsWith(`https://${host}/user-attachments/assets/`) || /[\s()<>]/.test(url)) {
      return yield* new AttachmentError({
        message: "GitHub returned an unexpected attachment URL.",
      });
    }
    uploads.push({ file, url });
  }
  // An attachment-only edit must include changes made while the files were uploading.
  if (input.body === undefined && input.number !== undefined) {
    const latest = yield* readPull;
    if (latest.base.repo.id !== repo.id) {
      return yield* new AttachmentError({ message: "The base repository changed during upload." });
    }
    return attach(latest.body ?? "", uploads, false);
  }
  return attach(input.body ?? "", uploads, true);
});
