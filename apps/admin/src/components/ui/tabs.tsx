import { Tabs } from "@base-ui/react/tabs";
import type { ReactNode } from "react";

export function TabList({ children }: { readonly children: ReactNode }) {
  return <Tabs.List className="mb-3 flex gap-5 border-b border-border">{children}</Tabs.List>;
}

export function Tab({ value, children }: { readonly value: string; readonly children: ReactNode }) {
  return (
    <Tabs.Tab
      value={value}
      className="h-9 cursor-pointer border-b-2 border-transparent px-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-active:border-foreground data-active:font-medium data-active:text-foreground"
    >
      {children}
    </Tabs.Tab>
  );
}
