import {
  type Artifact,
  type ArtifactError,
  type ArtifactId,
  ARTIFACT_SHARE_TTL_MS,
  type ArtifactShareLink,
  type ArtifactShareResult,
} from "@t3tools/contracts/artifacts";
import type { SharedArtifact } from "@t3tools/contracts/sharedArtifact";
import { SHARED_ARTIFACT_PAGE_PATH } from "@t3tools/contracts/sharedArtifactPaths";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import { base64UrlEncode, timingSafeEqualBase64Url } from "../../auth/utils.ts";
import { CloudManagedEndpointRuntime } from "../../cloud/ManagedEndpointRuntime.ts";
import { artifactError } from "./artifactError.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const SIGNING_SECRET_NAME = "artifact-share-signing-key";
const SHARE_ID_BYTES = 16;
/** A truncated HMAC keeps the link short. 128 bits is far beyond guessing. */
const SIGNATURE_BYTES = 16;

/** One answer for every reason, so a visitor cannot tell a wrong link from an ended one. */
export class SharedArtifactClosedError extends Schema.TaggedError<SharedArtifactClosedError>()(
  "SharedArtifactClosedError",
  {},
) {
  override get message(): string {
    return "This link does not work anymore. Ask the person who sent it for a new one.";
  }
}
const closed = new SharedArtifactClosedError();

export class ArtifactShares extends Context.Service<
  ArtifactShares,
  {
    /**
     * Makes the artifact's link, or points the one it has at the newest version. Either way it
     * works for another week.
     */
    readonly share: (id: ArtifactId) => Effect.Effect<ArtifactShareResult, ArtifactError>;
    /** The link as it is. Reading it changes nothing. */
    readonly link: (id: ArtifactId) => Effect.Effect<ArtifactShareLink, ArtifactError>;
    /** Ends the link for good: a later one has another address. */
    readonly unshare: (id: ArtifactId) => Effect.Effect<Artifact, ArtifactError>;
    /** What a visitor may see. Asked again for every request, so ending a link works at once. */
    readonly open: (
      credential: string,
    ) => Effect.Effect<
      { readonly shared: SharedArtifact; readonly path: string },
      SharedArtifactClosedError
    >;
  }
>()("t3/t4/artifacts/ArtifactShares") {}

const make = Effect.gen(function* () {
  const store = yield* ArtifactStore.ArtifactStore;
  const managedEndpoint = yield* CloudManagedEndpointRuntime;
  const random = yield* SecureRandom.SecureRandom;
  const signer = yield* PayloadSigner.make(SIGNING_SECRET_NAME);

  // A link is `<share id>.<signature>`. The signature is made from the id with a key that is not
  // in the database, so nothing stored opens an artifact, and dropping the row ends the link.
  const signature = (shareId: string) =>
    signer.sign(`artifact-share:${shareId}`).pipe(
      Effect.orDie,
      Effect.map((signed) =>
        base64UrlEncode(Buffer.from(signed, "base64url").subarray(0, SIGNATURE_BYTES)),
      ),
    );
  const linkTo = (host: string, shareId: string) =>
    signature(shareId).pipe(
      Effect.map((signed) => `https://${host}${SHARED_ARTIFACT_PAGE_PATH}#${shareId}.${signed}`),
    );

  /**
   * The address T3 Connect serves this machine on. Null while it does not, which also ends every
   * link when its owner, or an administrator, turns Connect off.
   */
  const publicHost = managedEndpoint.inspectConnector.pipe(
    Effect.map((facts) => facts?.hostname ?? null),
  );

  const share = Effect.fn("ArtifactShares.share")(function* (id: ArtifactId) {
    const host = yield* publicHost;
    if (host === null) {
      return yield* artifactError(
        "sharing_unavailable",
        "Share links need T3 Connect on this machine. Turn it on in Settings > Sharing & access, then try again.",
      );
    }
    // What the visitor sees must not change while the owner types on.
    const artifact = yield* store.endEdit(id);
    const current = yield* store.findShare({ artifactId: id });
    const now = yield* DateTime.now;
    const shareId =
      current?.shareId ??
      base64UrlEncode(yield* random.randomBytes(SHARE_ID_BYTES).pipe(Effect.orDie));
    yield* store.setShare(id, {
      shareId,
      host,
      title: artifact.title,
      version: artifact.latest.version,
      createdAt: current?.createdAt ?? DateTime.formatIso(now),
      expiresAt: DateTime.formatIso(DateTime.add(now, { milliseconds: ARTIFACT_SHARE_TTL_MS })),
    });
    return { url: yield* linkTo(host, shareId) };
  });

  /** Whether the link opens right now. */
  const isOpen = Effect.fn("ArtifactShares.isOpen")(function* (
    stored: ArtifactStore.StoredArtifactShare,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    return (
      now < Date.parse(stored.expiresAt) &&
      // Never the request's own Host header, which the visitor chooses.
      (yield* publicHost) === stored.host
    );
  });

  const link = Effect.fn("ArtifactShares.link")(function* (id: ArtifactId) {
    const stored = yield* store.findShare({ artifactId: id });
    return stored !== null && (yield* isOpen(stored))
      ? { url: yield* linkTo(stored.host, stored.shareId) }
      : { url: null };
  });

  const open = Effect.fn("ArtifactShares.open")(function* (credential: string) {
    const [shareId, signed, extra] = credential.split(".");
    if (!shareId || !signed || extra !== undefined) return yield* closed;
    if (!timingSafeEqualBase64Url(signed, yield* signature(shareId))) return yield* closed;
    return yield* Effect.gen(function* () {
      const stored = yield* store.findShare({ shareId });
      if (stored === null || !(yield* isOpen(stored))) return yield* closed;
      const { versions } = yield* store.get(stored.artifactId);
      const version = versions.find((candidate) => candidate.version === stored.version);
      if (version === undefined) return yield* closed;
      return {
        shared: {
          title: stored.title,
          fileName: version.fileName,
          mimeType: version.mimeType,
          sizeBytes: version.sizeBytes,
          expiresAt: stored.expiresAt,
        },
        path: yield* store.filePath(version),
      };
    }).pipe(Effect.mapError(() => closed));
  });

  const unshare = Effect.fn("ArtifactShares.unshare")(function* (id: ArtifactId) {
    return yield* store.setShare(id, null);
  });

  return ArtifactShares.of({ share, link, unshare, open });
});

export const layer = Layer.effect(ArtifactShares, make);
