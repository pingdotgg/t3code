import { createContext, use, type ReactNode, type ComponentProps } from "react";
import { RenderFindContext, UnmountedRenderFind } from "./HtmlRenderFind";
import { useThreadFind } from "./useThreadFind";
import { ThreadFindBar } from "./ThreadFindBar";
import { ChatCanvas } from "./ChatCanvas";

type Find = ReturnType<typeof useThreadFind>;
export const ThreadFindTimelineContext = createContext<Find["timelineProps"] | null>(null);
const ThreadFindBarContext = createContext<Find["barProps"] | null>(null);

export function ThreadFindCanvas({
  findOptions,
  ...canvasProps
}: ComponentProps<typeof ChatCanvas> & {
  findOptions: Parameters<typeof useThreadFind>[0];
}) {
  return (
    <ThreadFindProvider {...findOptions}>
      <ChatCanvas {...canvasProps} />
    </ThreadFindProvider>
  );
}

/** Owns search updates below the chat view so cycling does not rerender the composer and panels. */
function ThreadFindProvider({
  children,
  ...options
}: Parameters<typeof useThreadFind>[0] & { children: ReactNode }) {
  const find = useThreadFind(options);
  const environmentId = options.thread?.environmentId;
  const record = find.renderFind?.record;
  return (
    <ThreadFindBarContext value={find.barProps}>
      <RenderFindContext value={find.renderFind}>
        <ThreadFindTimelineContext value={find.timelineProps}>{children}</ThreadFindTimelineContext>
        {environmentId &&
          record &&
          find.pendingRenders?.map((attachmentId) => (
            <UnmountedRenderFind
              key={attachmentId}
              environmentId={environmentId}
              attachmentId={attachmentId}
              record={record}
            />
          ))}
      </RenderFindContext>
    </ThreadFindBarContext>
  );
}

export function ThreadFind({
  onClose,
  stepRef,
}: Pick<ComponentProps<typeof ThreadFindBar>, "onClose" | "stepRef">) {
  const bar = use(ThreadFindBarContext);
  if (!bar) return null;
  return (
    <ThreadFindBar
      {...bar}
      stepRef={stepRef}
      onClose={() => {
        bar.onClose();
        onClose();
      }}
    />
  );
}
