// shadcn/ui Base UI Confirmation (https://ui.shadcn.com/docs/ai-elements/base/confirmation). See shadcn.LICENSE.
import { ShieldQuestionIcon, TerminalIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { Item, ItemMedia } from "./item";
import { SecuritySurface } from "./SecuritySurface";

export function Confirmation({
  command,
  children,
  ...props
}: ComponentProps<"div"> & { command: boolean }) {
  const Icon = command ? TerminalIcon : ShieldQuestionIcon;
  return (
    <Item
      variant="outline"
      size="sm"
      render={<SecuritySurface data-confirmation="" unstyled {...props} />}
    >
      <ItemMedia variant="icon">
        <Icon aria-hidden />
      </ItemMedia>
      {children}
    </Item>
  );
}
