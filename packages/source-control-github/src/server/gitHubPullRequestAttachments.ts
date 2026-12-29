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

function attach(body: string, file: PullRequestAttachment, url: string, replace: boolean) {
  const reference = `](${file.path})`;
  if (replace && body.includes(reference)) return body.replaceAll(reference, () => `](${url})`);
  const alt = file.name.replace(/[[\]\\\r\n]/g, " ");
  const markdown = file.mimeType.startsWith("image/") ? `![${alt}](${url})` : url;
  return body.length === 0 ? markdown : `${body}\n\n${markdown}`;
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
  const read = yield* api.rest({
    host,
    operation: "readAttachmentTarget",
    path: input.number === undefined ? path : `${path}/pulls/${input.number}`,
  });
  const invalid = (cause: unknown) =>
    new AttachmentError({
      message: "GitHub returned an unreadable attachment target or URL.",
      cause,
    });
  const target =
    input.number === undefined
      ? { repo: yield* decodeRepository(read.body).pipe(Effect.mapError(invalid)), body: null }
      : yield* decodePull(read.body).pipe(
          Effect.map((pr) => ({ repo: pr.base.repo, body: pr.body })),
          Effect.mapError(invalid),
        );
  let body = input.body ?? target.body ?? "";
  for (const file of input.attachments) {
    const query = new URLSearchParams({
      name: file.name,
      content_type: file.mimeType,
      repository_id: String(target.repo.id),
    });
    const answer = yield* api
      .rest({
        host,
        operation: "uploadPullRequestAttachment",
        method: "POST",
        path: `user-attachments/assets?${query}`,
        upload: file.bytes,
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
    body = attach(body, file, url, input.body !== undefined);
  }
  return body;
});
