import { useGT } from "gt-react";
import { PlayIcon } from "lucide-react";
import { memo } from "react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerBanner } from "./ComposerBanner";

export const ComposerContinueBadge = memo(function ComposerContinueBadge(props: {
  visible: boolean;
  disabled: boolean;
  busy?: boolean;
  kind?: "resume" | "continue";
  onResume: () => void;
}) {
  const gt = useGT();
  if (!props.visible) return null;
  const label = props.kind === "continue" ? gt`Continue where you left off` : gt`Resume thread`;

  return (
    <ComposerBanner.Root density="comfortable" width="content" data-composer-shoulder-tab>
      <SharedTooltipTrigger
        label={label}
        render={
          <ComposerBanner.Row
            render={<button type="button" disabled={props.disabled} />}
            data-composer-continue-badge="true"
            aria-label={label}
            aria-busy={props.busy || undefined}
            className="flex w-(--composer-banner-icon-column) items-center justify-center text-muted-foreground transition-colors duration-200 hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onResume}
          />
        }
      >
        <ComposerBanner.Icon className="text-current">
          <PlayIcon className="fill-current" />
        </ComposerBanner.Icon>
      </SharedTooltipTrigger>
    </ComposerBanner.Root>
  );
});
