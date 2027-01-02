import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ShipWheelIcon } from "lucide-react";
import { useState } from "react";
import { useAssetUrlState, useShownImageAssetUrlState } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";

export function CaptainAvatar(props: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly className: string;
}) {
  const resource = { _tag: "attachment", attachmentId: props.attachmentId } as const;
  const asset = useAssetUrlState(props.environmentId, resource);
  const shown = useShownImageAssetUrlState(props.environmentId, resource, asset);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <span
      aria-hidden
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden rounded-md bg-muted text-icon-muted",
        props.className,
      )}
    >
      {shown._tag === "Success" && shown.url !== failedUrl ? (
        <img
          src={shown.url}
          alt=""
          draggable={false}
          decoding="async"
          className="absolute inset-0 size-full object-cover"
          onError={() => setFailedUrl(shown.url)}
        />
      ) : (
        <ShipWheelIcon className="size-3/5" />
      )}
    </span>
  );
}
