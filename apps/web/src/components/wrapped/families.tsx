import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import { familyLogo } from "@t3tools/client-runtime/state/wrapped-families";
import type { CSSProperties } from "react";

/** A family's logo in the colour and size of the text around it. */
export function Logo({
  family,
  style,
}: {
  readonly family: WrappedFamily;
  readonly style?: CSSProperties;
}) {
  const logo = familyLogo(family);
  if (!logo) return null;
  return (
    <svg
      viewBox={`${logo.x} ${logo.y} ${logo.w} ${logo.h}`}
      aria-hidden="true"
      fill="currentColor"
      style={{ width: "1em", height: "1em", flex: "none", ...style }}
    >
      {logo.paths.map(({ d, fillRule }) => (
        <path key={d} d={d} fillRule={fillRule} />
      ))}
    </svg>
  );
}
