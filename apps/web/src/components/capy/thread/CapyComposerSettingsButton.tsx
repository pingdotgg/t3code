import type { RuntimeMode } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { useRef } from "react";

import { focusRequestedPermission, useComposerMenuProps } from "../../chat/composerEventScope";
import {
  ComposerPermissionsSection,
  type RuntimeModeOption,
} from "../../chat/ComposerFooterControls";
import { useComposerMenuState } from "../../chat/useComposerMenuState";
import { Button } from "../../ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";

/**
 * The composer's settings button, beside Attach. It holds the run's permissions, which the
 * model picker's footer also offers; the button fills when they differ from the user's
 * default, so a changed mode is still visible at rest.
 */
export function CapyComposerSettingsButton(props: {
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  matchesDefault: boolean;
  hidden: boolean;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const label = props.runtimeModeOptions.find((option) => option.mode === props.runtimeMode)?.label;
  const ariaLabel = label
    ? gt`Composer settings, permissions: ${{ mode: label }}`
    : gt`Composer settings`;
  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => focusRequestedPermission(isOpen, triggerRef.current)}
    >
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button
                ref={triggerRef}
                type="button"
                variant={props.matchesDefault ? "ghost" : "secondary"}
                size="icon-sm"
                aria-label={ariaLabel}
              />
            }
          />
        }
        label={ariaLabel}
      >
        <SlidersHorizontalIcon />
      </SharedTooltipTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <ComposerPermissionsSection
          runtimeMode={props.runtimeMode}
          runtimeModeOptions={props.runtimeModeOptions}
          onRuntimeModeChange={props.onRuntimeModeChange}
        />
      </MenuPopup>
    </Menu>
  );
}
