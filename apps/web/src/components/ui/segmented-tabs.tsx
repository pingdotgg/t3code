import { Tabs } from "@base-ui/react/tabs";

import { toggleVariants } from "./toggle";

export function SegmentedTabList(props: Omit<Tabs.List.Props, "className">) {
  return (
    <Tabs.List
      {...props}
      className="flex w-fit shrink-0 gap-0.5 rounded-lg bg-input/40 p-0.5 *:focus-visible:z-10 *:pointer-coarse:after:min-h-auto *:pointer-coarse:after:min-w-auto"
    />
  );
}

const segmentedTabClassName = toggleVariants({ size: "segmented", variant: "segmented" });

export function SegmentedTab(props: Omit<Tabs.Tab.Props, "className" | "render">) {
  return (
    <Tabs.Tab
      {...props}
      className={segmentedTabClassName}
      render={(buttonProps, state) => (
        <button {...buttonProps} data-pressed={state.active ? "" : undefined} />
      )}
    />
  );
}
