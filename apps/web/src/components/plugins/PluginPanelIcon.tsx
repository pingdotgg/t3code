import { pluginAssetResource } from "@t3tools/client-runtime/plugins";
import type { EnvironmentId, PluginId, PluginRelativeIconPath } from "@t3tools/contracts";
import { PuzzleIcon, type LucideIcon } from "lucide-react";
import { useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { cn } from "~/lib/utils";
import type { Icon } from "../Icons";

export function PluginAssetIcon({
  environmentId,
  pluginId,
  relativePath,
  FallbackIcon,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
  readonly relativePath: PluginRelativeIconPath;
  readonly FallbackIcon: Icon | LucideIcon;
  readonly className?: string | undefined;
}) {
  const asset = useLongLivedAssetUrl(environmentId, pluginAssetResource(pluginId, relativePath));
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (asset._tag === "Success" && failedUrl !== asset.url) {
    return (
      <img
        src={asset.url}
        alt=""
        aria-hidden="true"
        onError={() => setFailedUrl(asset.url)}
        className={cn("shrink-0 object-contain rounded-xs", className)}
      />
    );
  }
  return <FallbackIcon aria-hidden="true" className={cn("shrink-0", className)} />;
}

export function PluginPanelIcon({
  environmentId,
  pluginId,
  iconRelativePath,
  className,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly pluginId: PluginId | null;
  readonly iconRelativePath?: PluginRelativeIconPath | undefined;
  readonly className?: string | undefined;
}) {
  if (environmentId !== null && pluginId !== null && iconRelativePath !== undefined) {
    return (
      <PluginAssetIcon
        environmentId={environmentId}
        pluginId={pluginId}
        relativePath={iconRelativePath}
        FallbackIcon={PuzzleIcon}
        className={className}
      />
    );
  }
  return <PuzzleIcon aria-hidden="true" className={cn("shrink-0", className)} />;
}
