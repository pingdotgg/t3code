import type { ReactNode } from "react";

/** Settings shows only on the highlighted row; the pin keeps the far-right column when present. */
export function ProjectRowActions(props: {
  readonly settings?: ReactNode;
  readonly pin?: ReactNode;
  /** Reserve the far-right pin column on non-pinnable rows when sibling rows in the list can be pinned. */
  readonly reservePinSlot?: boolean;
}) {
  const pinSlot =
    props.pin ?? (props.reservePinSlot ? <span className="size-7 sm:size-6" /> : null);
  if (!props.settings && !pinSlot) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center pointer-coarse:gap-1">
      {props.settings ? (
        <span className="flex pointer-fine:invisible pointer-fine:in-data-highlighted:visible">
          {props.settings}
        </span>
      ) : null}
      {pinSlot}
    </span>
  );
}
