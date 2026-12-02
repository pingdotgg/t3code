import { createContext, use, useId, type ComponentProps } from "react";

const SideChatShortcutContext = createContext<string | undefined>(undefined);

export function SideChatShortcutScope({
  threadId = "",
  ...props
}: ComponentProps<"div"> & { threadId?: string }) {
  const owner = useId();
  return (
    <SideChatShortcutContext value={owner}>
      <div data-side-chat-pane={threadId} data-side-chat-shortcut-owner={owner} {...props} />
    </SideChatShortcutContext>
  );
}

export function useSideChatShortcutOwner() {
  return use(SideChatShortcutContext);
}

export function sideChatShortcutOwner(target: EventTarget | null): string | undefined {
  if (!(target instanceof Element)) return undefined;
  return target.closest<HTMLElement>("[data-side-chat-shortcut-owner]")?.dataset
    .sideChatShortcutOwner;
}
