import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  TERMINAL_PALETTES,
  terminalOutputSpans,
  type TerminalSpan,
  type TerminalSpanStyle,
} from "@t3tools/shared/terminalOutput";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { T, Var, useGT, useMessages } from "gt-react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../ui/anchoredCopyToast";
import { useViewportSize } from "../../hooks/useViewportSize";
import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import { useTheme } from "../../hooks/useTheme";
import { serverEnvironment } from "../../state/server";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import type { TurnItemSource } from "./timelineRowContext";
import { isPressMove } from "~/lib/pressPointer";

const FOLLOW_SLACK_PX = 8;

function sameTerminalSpanStyle(a: TerminalSpanStyle | null, b: TerminalSpanStyle | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.color === b.color &&
    a.backgroundColor === b.backgroundColor &&
    a.fontWeight === b.fontWeight &&
    a.opacity === b.opacity &&
    a.fontStyle === b.fontStyle &&
    a.textDecorationLine === b.textDecorationLine
  );
}

function createTerminalSpanNode(doc: Document, span: TerminalSpan): Node {
  if (span.style === null) return doc.createTextNode(span.text);
  const element = doc.createElement("span");
  const { style } = span;
  if (style.color !== undefined) element.style.color = style.color;
  if (style.backgroundColor !== undefined) element.style.backgroundColor = style.backgroundColor;
  if (style.fontWeight !== undefined) element.style.fontWeight = style.fontWeight;
  if (style.opacity !== undefined) element.style.opacity = String(style.opacity);
  if (style.fontStyle !== undefined) element.style.fontStyle = style.fontStyle;
  if (style.textDecorationLine !== undefined) {
    element.style.textDecorationLine = style.textDecorationLine;
  }
  element.textContent = span.text;
  return element;
}

/**
 * Patches `container` in place so unchanged leading spans keep their DOM nodes
 * (preserving browser text selection while output streams) without mounting
 * thousands of React span fibers or replacing `innerHTML`.
 */
function patchTerminalOutputNodes(
  container: HTMLElement,
  previous: ReadonlyArray<TerminalSpan>,
  next: ReadonlyArray<TerminalSpan>,
): void {
  const doc = container.ownerDocument;
  const canDiff = container.childNodes.length === previous.length;
  let common = 0;
  if (canDiff) {
    const limit = Math.min(previous.length, next.length);
    while (
      common < limit &&
      previous[common]!.text === next[common]!.text &&
      sameTerminalSpanStyle(previous[common]!.style, next[common]!.style)
    ) {
      common += 1;
    }
    if (
      common < previous.length &&
      common < next.length &&
      sameTerminalSpanStyle(previous[common]!.style, next[common]!.style) &&
      next[common]!.text.startsWith(previous[common]!.text)
    ) {
      const existing = container.childNodes[common];
      const textNode = previous[common]!.style === null ? existing : (existing?.firstChild ?? null);
      if (textNode && textNode.nodeType === 3) {
        (textNode as Text).appendData(next[common]!.text.slice(previous[common]!.text.length));
        common += 1;
      }
    }
  }
  while (container.childNodes.length > common) {
    container.lastChild!.remove();
  }
  if (common >= next.length) return;
  if (next.length - common === 1) {
    container.appendChild(createTerminalSpanNode(doc, next[common]!));
    return;
  }
  const fragment = doc.createDocumentFragment();
  for (let i = common; i < next.length; i += 1) {
    fragment.appendChild(createTerminalSpanNode(doc, next[i]!));
  }
  container.appendChild(fragment);
}

const commandOutputStreamingAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .commandOutputStreaming === true,
  ).pipe(Atom.withLabel(`web-command-output-streaming:${environmentId}`)),
);

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return useAtomValue(commandOutputStreamingAtomFamily(environmentId));
}

/**
 * Output of one expanded command row: streams while the command runs, then
 * shows its final output. Mount it only when `useCommandOutputStreaming` holds
 * or a `source` serves the output.
 * It subscribes only while mounted, so collapsed rows and other threads receive nothing.
 */
export function CommandOutputPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly resizable?: "compact" | "full";
  readonly source?: TurnItemSource["commandOutput"] | undefined;
}) {
  const input = { threadId: props.threadId, itemId: props.itemId };
  const { data, error } = useEnvironmentQuery<CommandOutputView, unknown>(
    props.source
      ? props.source(input)
      : orchestrationEnvironment.v2.commandOutput({ environmentId: props.environmentId, input }),
  );
  const [height, setHeight] = useState<number>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const renderedRef = useRef<{
    container: HTMLSpanElement | null;
    spans: ReadonlyArray<TerminalSpan>;
  }>({ container: null, spans: [] });
  const followRef = useRef(true);
  const text = data?.output.text ?? "";
  const { resolvedTheme } = useTheme();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- patches terminal span DOM nodes in place to preserve text selection and avoid reconciling thousands of React span fibers
  useLayoutEffect(() => {
    const container = contentRef.current;
    if (!container) return;
    const spans: ReadonlyArray<TerminalSpan> =
      text.length === 0
        ? []
        : text.includes("\u001b")
          ? terminalOutputSpans(text, TERMINAL_PALETTES[resolvedTheme])
          : [{ text, style: null }];
    const previous = renderedRef.current.container === container ? renderedRef.current.spans : [];
    patchTerminalOutputNodes(container, previous, spans);
    renderedRef.current = { container, spans };
  }, [text, resolvedTheme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the output scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  });

  if (text.length === 0 && data?.savedOutputPath === undefined) {
    if (error) {
      return (
        <div className="text-destructive">
          <T>
            Couldn&apos;t load output: <Var>{error}</Var>
          </T>
        </div>
      );
    }
    if (data === null) {
      return (
        <div className="text-muted-foreground italic">
          <T>Loading output…</T>
        </div>
      );
    }
    return data.running ? null : (
      <div className="text-muted-foreground italic">
        <T>No output.</T>
      </div>
    );
  }
  return (
    <>
      <div
        ref={scrollRef}
        aria-keyshortcuts="Space Shift+Space"
        onScroll={(event) => {
          const element = event.currentTarget;
          followRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
        }}
        className={cn(
          "overflow-auto text-muted-foreground",
          props.resizable === "compact" ? "max-h-16 whitespace-pre" : "max-h-80",
          height !== undefined && "max-h-[60dvh]",
        )}
        style={{ height }}
      >
        {data?.output.truncated ? (
          <div className="italic">
            <T>Earlier output not shown</T>
          </div>
        ) : null}
        <span ref={contentRef} />
      </div>
      {data?.savedOutputPath !== undefined ? (
        <CommandOutputNotice path={data.savedOutputPath} />
      ) : null}
      {props.resizable ? <OutputResizeHandle output={scrollRef} onResize={setHeight} /> : null}
    </>
  );
}

export function CommandOutputNotice({ path }: { path: string | null }) {
  const gt = useGT();
  const m = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  return (
    <div className="flex flex-wrap items-center gap-x-2 pt-1 font-sans text-muted-foreground whitespace-normal">
      {gt`Output truncated`}
      {path ? (
        <SharedTooltipTrigger
          label={
            <bdi dir="ltr" className="font-mono wrap-anywhere">
              {path}
            </bdi>
          }
          render={
            <InlineButton ref={ref} touchTarget="padded" onClick={() => copyToClipboard(path)} />
          }
        >
          {isCopied ? gt`Copied` : gt`Copy log path`}
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}

const MIN_OUTPUT_HEIGHT = 16;
const MAX_OUTPUT_HEIGHT = 640;

function OutputResizeHandle({
  output,
  onResize,
}: {
  output: RefObject<HTMLDivElement | null>;
  onResize: (height: number | undefined) => void;
}) {
  const gt = useGT();
  const drag = useRef<{ pointerId: number; pointerType: string; offset: number } | null>(null);
  const [height, setHeight] = useState(MIN_OUTPUT_HEIGHT);
  const [minHeight, setMinHeight] = useState(MIN_OUTPUT_HEIGHT);
  const viewport = useViewportSize();
  const maxHeight = Math.min(MAX_OUTPUT_HEIGHT, Math.floor(viewport.height * 0.6));
  const resize = (next: number) => onResize(Math.max(minHeight, Math.min(maxHeight, next)));
  const label = gt`Resize command output`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track the actual panel size, including any horizontal scrollbar, for keyboard resizing
  useLayoutEffect(() => {
    const log = output.current;
    if (!log) return;
    const measure = () => {
      setHeight(log.offsetHeight);
      setMinHeight(MIN_OUTPUT_HEIGHT + log.offsetHeight - log.clientHeight);
    };
    measure();
    return observeResize(log, measure);
  }, [output]);

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={minHeight}
      aria-valuemax={Math.max(height, maxHeight)}
      aria-valuenow={height}
      tabIndex={0}
      className="group -mx-3 -mb-1.5 flex h-3 cursor-row-resize touch-none items-center justify-center outline-none select-none any-pointer-coarse:h-5"
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current || !output.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          offset: event.clientY - output.current.offsetHeight,
        };
      }}
      onPointerMove={(event) => {
        if (drag.current && isPressMove(drag.current, event))
          resize(event.clientY - drag.current.offset);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId === event.pointerId) drag.current = null;
      }}
      onDoubleClick={() => onResize(undefined)}
      onKeyDown={(event) => {
        switch (event.key) {
          case "ArrowUp":
            resize(height - 16);
            break;
          case "ArrowDown":
            resize(height + 16);
            break;
          case "Home":
            resize(minHeight);
            break;
          case "End":
            resize(maxHeight);
            break;
          case "Enter":
            onResize(undefined);
            break;
          default:
            return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <span
        aria-hidden
        className="h-0.5 w-8 rounded-full bg-muted-foreground/35 group-hover:bg-muted-foreground group-focus-visible:bg-primary group-active:bg-primary"
      />
    </div>
  );
}
