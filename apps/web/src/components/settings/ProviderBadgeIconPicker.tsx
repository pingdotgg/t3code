import {
  normalizeProviderBadgeIcon,
  providerInstanceInitials,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { PROVIDER_INSTANCE_BADGE_ICONS, type ProviderInstanceBadgeIcon } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { PROVIDER_INSTANCE_BADGE_ICON_COMPONENTS } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

const INITIALS = "initials";

/** Picks what the instance's logo badge shows: one of the allowed icons, or its initials. */
export function ProviderBadgeIconPicker(props: {
  readonly displayName: string;
  readonly value: string | undefined;
  readonly onCommit: (value: ProviderInstanceBadgeIcon | undefined) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const selected = normalizeProviderBadgeIcon(props.value);
  const SelectedIcon = selected ? PROVIDER_INSTANCE_BADGE_ICON_COMPONENTS[selected] : null;
  const initials = providerInstanceInitials(props.displayName);
  const labels: Record<ProviderInstanceBadgeIcon, string> = {
    user: gt`Person`,
    briefcase: gt`Briefcase`,
    shuffle: gt`Shuffle`,
    server: gt`Server`,
    key: gt`Key`,
    bot: gt`Bot`,
  };
  const initialsLabel = gt`Initials (${{ initials }})`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        label={gt`Choose the badge on ${{ provider: props.displayName }}'s logo`}
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt`Badge: ${{ badge: selected ? labels[selected] : initialsLabel }}`}
              >
                {SelectedIcon ? (
                  <SelectedIcon aria-hidden />
                ) : (
                  <span aria-hidden className="text-3xs font-semibold leading-none">
                    {initials}
                  </span>
                )}
              </Button>
            }
          />
        }
      />
      <PopoverPopup side="bottom" align="start" sideOffset={6} padding="none">
        <ToggleGroup
          variant="default"
          size="sm"
          className="m-1"
          aria-label={gt`Badge on ${{ provider: props.displayName }}'s logo`}
          value={[selected ?? INITIALS]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === undefined) return;
            props.onCommit(value === INITIALS ? undefined : normalizeProviderBadgeIcon(value));
            setOpen(false);
          }}
        >
          <SharedTooltipTrigger
            label={initialsLabel}
            render={<ToggleGroupItem value={INITIALS} aria-label={initialsLabel} />}
          >
            <span aria-hidden className="text-3xs font-semibold leading-none">
              {initials}
            </span>
          </SharedTooltipTrigger>
          {PROVIDER_INSTANCE_BADGE_ICONS.map((name) => {
            const Icon = PROVIDER_INSTANCE_BADGE_ICON_COMPONENTS[name];
            return (
              <SharedTooltipTrigger
                key={name}
                label={labels[name]}
                render={<ToggleGroupItem value={name} aria-label={labels[name]} />}
              >
                <Icon aria-hidden />
              </SharedTooltipTrigger>
            );
          })}
        </ToggleGroup>
      </PopoverPopup>
    </Popover>
  );
}
