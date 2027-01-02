import * as Option from "effect/Option";
import { useCallback, useContext } from "react";
import type { MarkdownImageSourceResolver } from "../../native/SelectableMarkdownText.types";
import { refreshAssetUrl } from "../../state/assets";
import { useEnvironmentConnection } from "../../state/presentation";
import { usePreparedConnection } from "../../state/session";
import { PullRequestMediaContext } from "./PullRequestMedia";
import { resolvePullRequestImageUri } from "./pullRequestMediaSource";

/**
 * For images the native renderer draws itself, such as one wrapped in a link. The resolver changes
 * with the connection, which is what makes `useRetryingImageSource` retry failed images.
 */
export function usePullRequestImageSource(
  resolveUrl: (href: string) => string,
): MarkdownImageSourceResolver {
  const context = useContext(PullRequestMediaContext);
  const environmentId = context?.environmentId ?? null;
  const connection = usePreparedConnection(environmentId);
  const phase = useEnvironmentConnection(environmentId).connection?.phase;
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  return useCallback(
    async (image) => {
      const connected =
        httpBaseUrl !== null &&
        phase !== "offline" &&
        phase !== "error" &&
        phase !== "unsupported" &&
        phase !== "reconnecting";
      const url = resolveUrl(image.href);
      return { uri: await resolvePullRequestImageUri(url, context, connected, refreshAssetUrl) };
    },
    [context, httpBaseUrl, phase, resolveUrl],
  );
}
