import {
  AssetAttachmentNotFoundError,
  AuthKinChatScope,
  type AssetResource,
  type AuthSessionId,
} from "@t3tools/contracts";
import type { KinOrgId } from "@t3tools/contracts";
import type { KinVisualBrand } from "@t3tools/shared/kinVisual";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { normalizeAttachmentRelativePath } from "../../attachmentPaths.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { copyReadable } from "../files/visibility.ts";
import { logoFile } from "../gendocs/brand.ts";
import { KinServer } from "../KinServer.ts";
import { readProfile } from "../work/companyProfile.ts";
import { commentFileReadable } from "../work/recordComments.ts";
import { KIN_ATTACHMENT_ID_PREFIX } from "./KinAttachmentStore.ts";
import { KinChatService } from "./KinChatService.ts";
import { KinIdentity } from "./KinIdentity.ts";
import { KinVisualHosts } from "./KinVisualHosts.ts";

type AttachmentResource = Extract<AssetResource, { readonly _tag: "attachment" }>;

const possiblePhotoPreview = /^kin-chat-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-jpg$/;

const billPhotoSource = Effect.fn("Kin.billPhotoSource")(function* (
  sql: SqlClient.SqlClient,
  orgIds: ReadonlyArray<KinOrgId>,
  attachmentId: string,
) {
  const [photo] = yield* sql<{ id: string }>`
    SELECT attachment_id AS id FROM kin_bill_reads
    WHERE org_id IN ${sql.in(orgIds)} AND preview_id = ${attachmentId} LIMIT 1`;
  return photo?.id;
});

/**
 * Who may be handed a URL for a stored attachment. A file on a Kin message goes only to people
 * in that message's chat, whatever else their session may do; a session that holds nothing but
 * chat access gets no other file. A refusal reads as a missing file, so an id tells nothing.
 */
export const authorizeAttachmentRead = Effect.fn("Kin.authorizeAttachmentRead")(function* (
  session: AuthenticatedSession,
  resource: AttachmentResource,
  kin: Option.Option<Context.Context<KinIdentity | KinChatService>>,
) {
  const refused = new AssetAttachmentNotFoundError({ resource });
  // The file is found by the normalised id, on disks that ignore case: check the same name.
  // Stored ids are ASCII, so anything else is refused before a disk can fold it into one.
  const attachmentId = normalizeAttachmentRelativePath(resource.attachmentId)?.toLowerCase();
  if (attachmentId === undefined || !/^[\x21-\x7e]+$/.test(attachmentId)) return yield* refused;
  if (!attachmentId.startsWith(KIN_ATTACHMENT_ID_PREFIX)) {
    return session.scopes.every((scope) => scope === AuthKinChatScope) ? yield* refused : undefined;
  }
  if (Option.isNone(kin)) return yield* refused;
  const sql = Context.getOption(kin.value, SqlClient.SqlClient);
  const readable = yield* Context.get(kin.value, KinIdentity)
    .resolve(session)
    .pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (people) {
          const source =
            Option.isSome(sql) && people.length > 0 && possiblePhotoPreview.test(attachmentId)
              ? yield* billPhotoSource(
                  sql.value,
                  people.map(({ orgId }) => orgId),
                  attachmentId,
                )
              : undefined;
          const fileId = source ?? attachmentId;
          return yield* Context.get(kin.value, KinChatService)
            .attachmentReadable(people, fileId)
            .pipe(
              // A file on a task's comment is read by whoever sees the task.
              Effect.filterOrElse(
                (onMessage) => onMessage || Option.isNone(sql),
                () =>
                  Option.isNone(sql)
                    ? Effect.succeed(false)
                    : commentFileReadable(people, fileId).pipe(
                        Effect.provideService(SqlClient.SqlClient, sql.value),
                      ),
              ),
              // A file in Files opens for whoever may open it there, by its restore copy.
              Effect.filterOrElse(
                (readable) => readable || Option.isNone(sql),
                () =>
                  Option.isNone(sql)
                    ? Effect.succeed(false)
                    : Effect.forEach(people, (person) =>
                        copyReadable(person.orgId, person.personId, fileId),
                      ).pipe(
                        Effect.map((each) => each.some(Boolean)),
                        Effect.provideService(SqlClient.SqlClient, sql.value),
                      ),
              ),
            );
        }),
      ),
      // A failed lookup is refused like a stranger: reading is denied by default.
      Effect.orElseSucceed(() => false),
    );
  if (!readable) return yield* refused;
});

/** `authorizeAttachmentRead` against this host's Kin, for the transport that serves the URL. */
export const authorizeAttachmentReadOnHost = Effect.fn("Kin.authorizeAttachmentReadOnHost")(
  function* (session: AuthenticatedSession, resource: AttachmentResource) {
    const kin = yield* Effect.serviceOption(KinServer);
    yield* authorizeAttachmentRead(
      session,
      resource,
      Option.flatMap(kin, (server) => server.services),
    );
  },
);

/**
 * Whether a Kin file's URL may still be served: the session it was minted for is still in force
 * and its person is still an active member of the chat of a message that still holds the file.
 * Checked on every request, since the URL itself is the only credential image views send.
 */
export const authorizeAttachmentServe = Effect.fn("Kin.authorizeAttachmentServe")(function* (
  reader: AuthSessionId | undefined,
  attachmentId: string,
) {
  if (reader === undefined) return false;
  const sessions = yield* SessionStore.SessionStore;
  const session = yield* sessions.getActive(reader).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Kin could not read the reader's session.", cause),
    ),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(session)) return false;
  return yield* authorizeAttachmentReadOnHost(session.value, {
    _tag: "attachment",
    attachmentId,
  }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

export interface KinVisualSources {
  /** Outside hosts the org's owner allowed; the served policy lists exactly these. */
  readonly hosts: ReadonlyArray<string>;
  /** The chat's other files, which the page may show by id. */
  readonly files: ReadonlyArray<{
    readonly attachmentId: string;
    readonly mimeType: string | null;
  }>;
  /** The company's colours, font and logo, as its pictures have them. */
  readonly brand?: KinVisualBrand | undefined;
}

const NO_SOURCES: KinVisualSources = { hosts: [], files: [] };
/** A logo bigger than this is left out of a chat's page rather than inlined into every load. */
const INLINE_LOGO_BYTES = 512 * 1024;

/** The company's brand as a chat's page shows it, the logo inlined; none when it can't be read. */
const visualBrand = Effect.fn("Kin.visualBrand")(function* (orgId: KinOrgId) {
  const profile = yield* readProfile(orgId).pipe(Effect.option);
  if (Option.isNone(profile)) return undefined;
  const { brand, logo } = profile.value;
  const file =
    logo === null || logo.bytes > INLINE_LOGO_BYTES
      ? null
      : yield* logoFile(logo).pipe(Effect.orElseSucceed(() => null));
  return {
    primary: brand.primaryColor,
    secondary: brand.secondaryColor,
    font: brand.font,
    logo:
      logo === null || file === null
        ? null
        : `data:${logo.mimeType};base64,${Buffer.from(file.bytes).toString("base64")}`,
  } satisfies KinVisualBrand;
});

/**
 * What a chat's page may load besides itself. A failed lookup yields nothing, so the page is
 * then served with no outside host and no chat file.
 */
export const kinVisualSources = Effect.fn("Kin.visualSources")(function* (attachmentId: string) {
  const kin = yield* Effect.serviceOption(KinServer);
  const services = Option.flatMap(kin, (server) => server.services);
  if (Option.isNone(services)) return NO_SOURCES;
  return yield* Context.get(services.value, KinChatService)
    .visualSources(attachmentId.toLowerCase())
    .pipe(
      Effect.flatMap((sources) =>
        Option.isNone(sources)
          ? Effect.succeed(NO_SOURCES)
          : Effect.all({
              hosts: Context.get(services.value, KinVisualHosts).served(sources.value.orgId),
              // A brand that can't be read is no brand: the page keeps the theme's look.
              brand: Option.match(Context.getOption(services.value, SqlClient.SqlClient), {
                onNone: () => Effect.undefined,
                onSome: (sql) =>
                  visualBrand(sources.value.orgId).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                    Effect.catchCause(() => Effect.undefined),
                  ),
              }),
            }).pipe(Effect.map((found) => ({ ...found, files: sources.value.files }))),
      ),
      Effect.tapError((cause) =>
        Effect.logWarning("Kin could not read a visual's sources.", cause),
      ),
      Effect.orElseSucceed(() => NO_SOURCES),
    );
});
