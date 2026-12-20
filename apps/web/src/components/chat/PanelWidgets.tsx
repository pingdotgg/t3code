import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type PanelWidget,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { injectHtmlRenderBootstrap, panelWidgetDataMessage } from "@t3tools/shared/htmlRender";
import { T, useGT } from "gt-react";
import { LayoutGridIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { HtmlRenderDocument, postToFrame } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";

/** Past this a page scrolls inside its own frame, so one widget cannot push the rest away. */
const MAX_PAGE_HEIGHT = 900;

/** Every widget of the thread's project, stacked in one right panel tab. */
export function PanelWidgets(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
}) {
  const { projectId } = props;
  const { environmentId } = props.threadRef;
  // The tab outlives a restart of the server without the feature flag.
  const turnedOff = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config !== null && config.environment.capabilities.panelWidgets !== true,
  );
  const query = useEnvironmentQuery(
    turnedOff ? null : serverEnvironment.panelWidgetsLive({ environmentId, input: { projectId } }),
  );
  if (turnedOff) {
    return (
      <p className="p-6 text-center text-xs text-muted-foreground">
        <T>Widgets are turned off on this server.</T>
      </p>
    );
  }
  const widgets = query.data?.widgets;
  if (widgets === undefined) {
    return query.error === null ? null : (
      <p role="alert" className="p-6 text-center text-xs text-muted-foreground">
        {query.error}
      </p>
    );
  }
  if (widgets.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <LayoutGridIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>No widgets yet</T>
        </p>
        <p className="text-xs text-muted-foreground">
          <T>Ask an agent to add one that follows a JSON file in this project.</T>
        </p>
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-3">
      {widgets.map((widget) => (
        <PanelWidgetView
          // Another project can have the same widget, and its page must not keep this one's data.
          key={`${environmentId}:${projectId}:${widget.id}`}
          widget={widget}
          threadRef={props.threadRef}
          projectId={projectId}
        />
      ))}
    </div>
  );
}

function PanelWidgetView(props: {
  readonly widget: PanelWidget;
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
}) {
  const { widget, threadRef, projectId } = props;
  const { environmentId } = threadRef;
  const gt = useGT();
  const canDelete = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const deleteWidget = useAtomCommand(serverEnvironment.deletePanelWidget);
  const data = useEnvironmentQuery(
    widget.refresh === undefined
      ? null
      : serverEnvironment.panelWidgetDataLive({
          environmentId,
          input: { projectId, id: widget.id },
        }),
  );
  return (
    <section aria-label={widget.title} className="flex flex-col gap-1.5">
      <div className="flex min-h-6 items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-xs font-medium">{widget.title}</h3>
        {canDelete ? (
          <Button
            aria-label={gt`Delete widget ${{ title: widget.title }}`}
            size="icon-xs"
            variant="ghost"
            onClick={async () => {
              const confirmed = await requestConfirmDialog(
                gt`Delete the widget "${{ title: widget.title }}"? It goes away for every thread of this project.`,
                { variant: "destructive" },
              );
              if (confirmed === true) {
                await deleteWidget({ environmentId, input: { projectId, id: widget.id } });
              }
            }}
          >
            <Trash2Icon />
          </Button>
        ) : null}
      </div>
      {data.error !== null || data.data?._tag === "waiting" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {data.error ?? (data.data?._tag === "waiting" ? data.data.problem : null)}
        </p>
      ) : null}
      <PanelWidgetPage
        html={widget.html}
        title={widget.title}
        json={data.data?._tag === "data" ? data.data.json : null}
        threadRef={threadRef}
      />
    </section>
  );
}

/** Posts new data into the running page, so it keeps its scroll position and script state. */
export function PanelWidgetPage(props: {
  readonly html: string;
  readonly title: string;
  readonly json: string | null;
  readonly threadRef: ScopedThreadRef;
}) {
  const { html, json } = props;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [height, setHeight] = useState(160);
  // Runs again when the HTML changes, which reloads the page; new data alone does not.
  const openPage = (_box: HTMLDivElement) => {
    const url = URL.createObjectURL(
      new Blob([injectHtmlRenderBootstrap(html)], { type: "text/html" }),
    );
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  };
  const postData = () => {
    if (json !== null) postToFrame(frameRef.current, panelWidgetDataMessage(JSON.parse(json)));
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts new file content to the sandboxed iframe's window
  useEffect(postData, [json]);
  return (
    <div ref={openPage} style={{ height: Math.min(height, MAX_PAGE_HEIGHT) }}>
      {src === null ? null : (
        <HtmlRenderDocument
          key={src}
          src={src}
          title={props.title}
          frameRef={frameRef}
          threadRef={props.threadRef}
          className="block size-full"
          containScroll
          onContentHeight={setHeight}
          onReady={postData}
        />
      )}
    </div>
  );
}
