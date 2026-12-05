import {
  Collapsible as CollapsiblePrimitive,
  CollapsiblePanel as CollapsiblePanelPrimitive,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from "@ui-sdk/react/collapsible";

import { definedProps, type UiSdkProps } from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

function Collapsible(props: UiSdkProps<typeof CollapsiblePrimitive>) {
  return <CollapsiblePrimitive data-slot="collapsible" {...definedProps(props)} />;
}

function CollapsibleTrigger({
  className,
  ...props
}: UiSdkProps<typeof CollapsibleTriggerPrimitive>) {
  return (
    <CollapsibleTriggerPrimitive
      className={cn("cursor-pointer", className)}
      data-slot="collapsible-trigger"
      {...definedProps(props)}
    />
  );
}

function CollapsiblePanel({
  className,
  animate = true,
  ...props
}: UiSdkProps<typeof CollapsiblePanelPrimitive> & { animate?: boolean | undefined }) {
  return (
    <CollapsiblePanelPrimitive
      className={cn(
        "overflow-hidden",
        animate &&
          "h-(--collapsible-panel-height) transition-[height] duration-200 motion-reduce:transition-none data-ending-style:h-0 data-starting-style:h-0 data-open:data-ending-style:[height:var(--collapsible-panel-height)]",
        className,
      )}
      data-slot="collapsible-panel"
      {...definedProps(props)}
    />
  );
}

export {
  Collapsible,
  CollapsibleTrigger,
  CollapsiblePanel,
  CollapsiblePanel as CollapsibleContent,
};
