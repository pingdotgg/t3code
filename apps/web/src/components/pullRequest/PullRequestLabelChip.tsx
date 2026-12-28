import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import type { PullRequestLabel } from "@t3tools/contracts/pullRequest";
import type { CSSProperties, ReactNode } from "react";

import { cn } from "~/lib/utils";
import { POP_DIRECTIONAL_ISOLATE, textDirection, textDirectionIsolate } from "~/textDirection";

import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { pullRequestLabelColor } from "./pullRequestList.logic";

export function PullRequestLabelChip({
  label,
  expandEmoji = false,
  size = "sm",
  className,
  focusable = false,
  children,
}: {
  expandEmoji?: boolean;
  label: Pick<PullRequestLabel, "name" | "color" | "description">;
  size?: "sm" | "default";
  className?: string;
  focusable?: boolean;
  children?: ReactNode;
}) {
  const color = pullRequestLabelColor(label.color);
  const name = expandEmoji ? expandGithubEmojiAliases(label.name) : label.name;
  const tooltip =
    name === label.name
      ? label.description
      : label.description
        ? [label.name, label.description]
            .map((text) => `${textDirectionIsolate(text)}${text}${POP_DIRECTIONAL_ISOLATE}`)
            .join(" · ")
        : label.name;
  const badge = (
    <Badge
      size={size}
      variant={color ? "label" : "secondary"}
      className={cn("min-w-0 max-w-40 shrink justify-start", className)}
      {...(focusable && tooltip ? { tabIndex: 0 } : {})}
      {...(color ? { style: { "--label": color } as CSSProperties } : {})}
    >
      <span className="truncate" dir={textDirection(name)}>
        {name}
      </span>
      {tooltip ? <span className="sr-only">: {tooltip}</span> : null}
      {children}
    </Badge>
  );
  if (!tooltip) return badge;
  return <SharedTooltipTrigger render={badge} label={tooltip} />;
}
