import { Tabs } from "@base-ui/react/tabs";
import type { ReactNode } from "react";

import { SEGMENTED_ITEM, SEGMENTED_LIST } from "./segmented";

export function TabList({ children }: { readonly children: ReactNode }) {
  return (
    // Scrolls on a phone, where the names do not fit beside each other.
    <Tabs.List className={`${SEGMENTED_LIST} mb-3 max-w-full overflow-x-auto`}>
      {children}
    </Tabs.List>
  );
}

export function Tab({ value, children }: { readonly value: string; readonly children: ReactNode }) {
  return (
    <Tabs.Tab
      value={value}
      className={`${SEGMENTED_ITEM} shrink-0 px-2.5 text-xs whitespace-nowrap data-active:bg-background data-active:text-foreground data-active:shadow-xs/10 dark:data-active:bg-input/72`}
    >
      {children}
    </Tabs.Tab>
  );
}
