import {
  AssetAttachmentNotFoundError,
  type AssetResource,
  AssetWorkspaceAssetInspectionError,
} from "@t3tools/contracts";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sitePathOf } from "./artifactSite.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

type ArtifactResource = Extract<AssetResource, { readonly _tag: "moorage-artifact" }>;

/**
 * The address names an artifact and the content it had, never a path: the path is made from the
 * record when the address is opened, so it reaches that artifact's file or nothing. A website's
 * address ends in a path in the site, which reaches only the files kept with it.
 */
export const ArtifactAssetClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("moorage-artifact"),
  number: Schema.Number,
  pictureKey: Schema.optionalKey(Schema.String),
  site: Schema.optionalKey(Schema.Literal(true)),
  sha256: Schema.String,
  fileName: Schema.String,
  mimeType: Schema.optionalKey(Schema.String),
  download: Schema.optionalKey(Schema.Boolean),
  expiresAt: Schema.Number,
});
type ArtifactAssetClaims = typeof ArtifactAssetClaims.Type;

/**
 * The type a file is shown as, or null for one that is only downloaded. The name decides, as for
 * T3 Code's attachments; a type that came with the file counts only where it can't be a document.
 */
export function shownMimeType(file: {
  readonly name: string;
  readonly mimeType: string;
}): string | null {
  const ofName = hostPreviewMimeTypeFromExtension(/\.[^.]+$/.exec(file.name)?.[0] ?? "");
  if (ofName !== null) return ofName;
  const given = file.mimeType.split(";", 1)[0]!.trim().toLowerCase();
  return /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp)|(?:video|audio)\/[\w.+-]+)$/.test(given)
    ? given
    : null;
}

export const issueArtifactAsset = Effect.fn("ArtifactAssets.issue")(function* (
  resource: ArtifactResource,
  expiresAt: number,
) {
  const store = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);
  if (Option.isNone(store)) return yield* new AssetAttachmentNotFoundError({ resource });
  const inspectionFailed = (cause: unknown) =>
    new AssetWorkspaceAssetInspectionError({ resource, cause });
  const site =
    resource.pictureKey === undefined && resource.disposition !== "attachment"
      ? yield* store.value.siteOf(resource.number).pipe(Effect.mapError(inspectionFailed))
      : null;
  if (site !== null) {
    const claims: ArtifactAssetClaims = {
      version: 1,
      kind: "moorage-artifact",
      number: resource.number,
      site: true,
      sha256: site.sha256,
      fileName: site.entry,
      mimeType: "text/html",
      expiresAt,
    };
    return { claims, picturePath: null };
  }
  const file = yield* store.value
    .fileOf(resource.number, resource.pictureKey)
    .pipe(Effect.mapError(inspectionFailed));
  if (file === null) return yield* new AssetAttachmentNotFoundError({ resource });
  const mimeType = resource.disposition === "attachment" ? null : shownMimeType(file);
  const claims: ArtifactAssetClaims = {
    version: 1,
    kind: "moorage-artifact",
    number: resource.number,
    ...(resource.pictureKey === undefined ? {} : { pictureKey: resource.pictureKey }),
    sha256: file.sha256,
    fileName: file.name,
    ...(mimeType === null ? { download: true } : { mimeType }),
    expiresAt,
  };
  return { claims, picturePath: mimeType?.startsWith("image/") === true ? file.path : null };
});

const lookupFailed = (number: number) => (cause: unknown) =>
  Effect.logError("Failed to look up an artifact's file.", { number, cause }).pipe(Effect.as(null));

/** One file of a website, by the path that follows its address. */
const resolveSiteFile = Effect.fn("ArtifactAssets.resolveSiteFile")(function* (
  store: ArtifactStore.ArtifactStore["Service"],
  claims: ArtifactAssetClaims,
  addressPath: string,
) {
  const sitePath = sitePathOf(addressPath);
  if (sitePath === null) return null;
  const file = yield* store
    .siteFileOf(claims.number, sitePath)
    .pipe(Effect.catch(lookupFailed(claims.number)));
  if (file === null || file.siteSha256 !== claims.sha256) return null;
  return {
    kind: "file" as const,
    path: file.path,
    fileName: sitePath.split("/").at(-1)!,
    mimeType: file.mimeType,
  };
});

/** Null when the artifact is gone for good, or holds another picture than when it was signed. */
export const resolveArtifactAsset = Effect.fn("ArtifactAssets.resolve")(function* (
  claims: ArtifactAssetClaims,
  addressPath: string,
) {
  const store = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);
  if (Option.isNone(store)) return null;
  if (claims.site === true) return yield* resolveSiteFile(store.value, claims, addressPath);
  const file = yield* store.value
    .fileOf(claims.number, claims.pictureKey)
    .pipe(Effect.catch(lookupFailed(claims.number)));
  if (file === null || file.sha256 !== claims.sha256) return null;
  return {
    kind: "file" as const,
    path: file.path,
    fileName: claims.fileName,
    ...(claims.mimeType === undefined ? { download: true } : { mimeType: claims.mimeType }),
  };
});
