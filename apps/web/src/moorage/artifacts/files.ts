import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection } from "~/state/session";
import type { Artifact, ArtifactAt } from "./kinds";

export type ArtifactResource = Extract<AssetResource, { readonly _tag: "moorage-artifact" }>;

/** What an address is asked for with. The revision is in it, so a changed picture gets a new one. */
export const resourceOf = ({
  number,
  revision,
}: Pick<Artifact, "number" | "revision">): ArtifactResource => ({
  _tag: "moorage-artifact",
  number,
  revision,
});

/** An address that works now. Addresses run out, so one is asked for when it is needed. */
export async function freshUrl(
  environmentId: EnvironmentId,
  resource: ArtifactResource,
): Promise<string | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    assetEnvironment.createUrl({ environmentId, input: { resource } }),
    { reportFailure: false, reportDefect: false, refresh: true },
  );
  const connection = readPreparedConnection(environmentId);
  return connection && result._tag === "Success"
    ? resolveAssetUrl(connection.httpBaseUrl, result.value.relativeUrl)
    : null;
}

async function fetchFile(
  environmentId: EnvironmentId,
  resource: ArtifactResource,
  named: { readonly name: string; readonly mimeType: string },
): Promise<File | null> {
  const url = await freshUrl(environmentId, resource);
  const response = url === null ? null : await fetch(url);
  if (!response?.ok) return null;
  return new File([await response.blob()], named.name, { type: named.mimeType });
}

/** The bytes of an artifact's file; null when they can't be read. */
export const readFile = ({ environmentId, artifact }: ArtifactAt): Promise<File | null> =>
  artifact.file === null
    ? Promise.resolve(null)
    : fetchFile(
        environmentId,
        { ...resourceOf(artifact), disposition: "attachment" },
        artifact.file,
      ).catch(() => null);

/** One picture out of a note. */
export const readNotePicture = (
  { environmentId, artifact }: ArtifactAt,
  pictureKey: string,
  name: string,
): Promise<File | null> =>
  fetchFile(
    environmentId,
    { _tag: "moorage-artifact", number: artifact.number, pictureKey },
    { name, mimeType: "" },
  ).catch(() => null);
