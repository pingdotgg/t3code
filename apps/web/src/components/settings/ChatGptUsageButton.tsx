import { T } from "gt-react";
import type { ComponentProps } from "react";
import { ExternalLinkIcon } from "lucide-react";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/chatGptSharing";
import { openExternalLink } from "../../lib/openExternalLink";
import { Button } from "../ui/button";

export function ChatGptUsageButton(props: Omit<ComponentProps<typeof Button>, "onClick">) {
  return (
    <Button
      variant="ghost-muted"
      size="sm"
      {...props}
      onClick={() => openExternalLink(CHATGPT_USAGE_URL)}
    >
      <T>Manage usage</T>
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}
