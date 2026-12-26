import { useState, type ComponentProps, type CSSProperties } from "react";

import { CloseOnBack } from "./open-popups";

const PLACEMENT_KEYS = ["position", "top", "right", "bottom", "left", "transform"] as const;

type Placement = Pick<CSSProperties, (typeof PLACEMENT_KEYS)[number]>;

function ClosingPositioner({
  open,
  style,
  children,
  ...props
}: ComponentProps<"div"> & { open: boolean }) {
  const [openPlacement, setOpenPlacement] = useState<Placement>({});
  if (open && style && PLACEMENT_KEYS.some((key) => style[key] !== openPlacement[key])) {
    const { position, top, right, bottom, left, transform } = style;
    setOpenPlacement({ position, top, right, bottom, left, transform });
  }
  return (
    <div {...props} style={open ? style : { ...style, ...openPlacement }}>
      <CloseOnBack open={open} />
      {children}
    </div>
  );
}

export function renderClosingPositioner(props: ComponentProps<"div">, state: { open: boolean }) {
  return <ClosingPositioner {...props} open={state.open} />;
}
