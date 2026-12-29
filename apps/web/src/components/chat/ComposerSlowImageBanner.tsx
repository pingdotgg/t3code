import { mSource, msg } from "gt-react";
import { CloudDownloadIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Shown once an image has been read for so long that its source is probably not on disk yet. */
export function slowComposerImageBannerItem(
  input: { readonly name: string; readonly onRemove: () => void },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "slow-composer-image",
    variant: "warning",
    icon: <CloudDownloadIcon />,
    title: resolve(msg`'${{ name: input.name }}' is still being read`),
    description: resolve(
      msg("It may still be downloading from cloud storage. Remove it to send without it."),
    ),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        onPointerDown={(event) => event.preventDefault()}
        onClick={input.onRemove}
      >
        {resolve(msg({ context: "button, removes an attachment from the message" })`Remove`)}
      </Button>
    ),
  };
}
