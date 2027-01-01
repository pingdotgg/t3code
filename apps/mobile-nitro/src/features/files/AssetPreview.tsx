import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useShownAssetUrl } from "../../state/assets.ts";
import { OfflineFallback } from "../connection/OfflineFallback.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";

/**
 * apps/mobile's WorkspaceFilePreviewError: why a file has no URL to preview, in place of the
 * preview's own loading state. What is already on screen stays through a dropped connection.
 */
export function AssetPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly children: (url: string | null) => ReactNode;
}) {
  const { environmentId } = props;
  const m = useMessages();
  const { state, refused } = useShownAssetUrl(environmentId, props.resource);
  if (state._tag === "Success") return props.children(state.url);
  return (
    <OfflineFallback environmentId={environmentId} resource="preview">
      {refused ? (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("Preview unavailable"))}
          detail={m(
            msg("This file may be missing, unsupported, or unavailable on this environment."),
          )}
        />
      ) : (
        props.children(null)
      )}
    </OfflineFallback>
  );
}
