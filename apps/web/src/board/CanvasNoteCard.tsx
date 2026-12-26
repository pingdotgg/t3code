import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { PlusIcon, PencilIcon, Undo2Icon } from "lucide-react";
import {
  createContext,
  useContext,
  type ReactNode,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import ChatMarkdown from "~/components/ChatMarkdown";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import {
  CANVAS_LAYOUT,
  agentNoteKey,
  type CanvasSize,
} from "@t3tools/client-runtime/preview/canvas-rows";
import { useThreadViewStore } from "./threadViewStore";

/** Reply text in a note reads at chat size × this, as notes do in relate-canvas. */
const NOTE_TEXT_ZOOM = 2;
const NOTE_PADDING = { x: 24, y: 20 };

/** Keep the draft in the field. Only a committed edit belongs to the thread's local layout. */
function CanvasTextField(props: {
  readonly text: string;
  readonly label: string;
  readonly multiline?: boolean;
  readonly onFinish: (value: string | null) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const cancelled = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus the mounted editor without scrolling the canvas and select the title for renaming
  useLayoutEffect(() => {
    const input = field.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    if (!props.multiline) input.select();
  }, [props.multiline]);
  return (
    <Textarea
      unstyled
      ref={field}
      aria-label={props.label}
      defaultValue={props.text}
      className="block cursor-text select-text"
      style={{
        display: "block",
        resize: "none",
        padding: 0,
        minHeight: "1lh",
        maxHeight: "none",
        font: "inherit",
        letterSpacing: "inherit",
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        const cancel = event.key === "Escape";
        if (
          cancel ||
          (event.key === "Enter" && (!props.multiline || event.metaKey || event.ctrlKey))
        ) {
          event.preventDefault();
          cancelled.current = cancel;
          const viewport = event.currentTarget.closest<HTMLElement>("[tabindex='0']");
          event.currentTarget.blur();
          viewport?.focus({ preventScroll: true });
        }
      }}
      onBlur={(event) => {
        const value = event.currentTarget.value;
        props.onFinish(cancelled.current || value === props.text ? null : value);
      }}
    />
  );
}

// Captured pages have session IDs. Their names must expire with those pages.
export const PreviewLabels = createContext<Map<string, string> | null>(null);

export function CanvasLabel(props: {
  readonly id: string;
  readonly threadRef: ScopedThreadRef;
  readonly text: string;
  readonly heading?: boolean;
  readonly readOnly?: boolean;
  readonly snapshot?: boolean;
}) {
  const gt = useGT();
  const labels = useContext(PreviewLabels);
  const [temporary, setTemporary] = useState(() => labels?.get(props.id));
  const saved = useThreadViewStore(
    (s) => s.notesByThreadKey[scopedThreadKey(props.threadRef)]?.[props.id],
  );
  const manual = props.snapshot ? temporary : saved;
  const edit = useThreadViewStore((s) => s.editNote);
  const [editing, setEditing] = useState(false);
  return (
    <div
      data-canvas-text=""
      dir="auto"
      className={cn(
        props.heading ? "font-medium break-words text-foreground" : "min-w-0 flex-1 pr-1",
        editing
          ? "min-w-24 rounded-xs bg-background ring-1 ring-ring"
          : props.heading
            ? "line-clamp-2 overflow-hidden"
            : "truncate",
      )}
      style={
        props.heading
          ? {
              fontSize: CANVAS_LAYOUT.titleFont,
              lineHeight: `${CANVAS_LAYOUT.titleHeight}px`,
              letterSpacing: "-0.02em",
            }
          : undefined
      }
      onDoubleClick={(event) => {
        event.stopPropagation();
        if (!props.readOnly) setEditing(true);
      }}
    >
      {editing ? (
        <CanvasTextField
          label={gt`Rename`}
          text={manual ?? props.text}
          onFinish={(value) => {
            if (value !== null) {
              const label = value.replace(/[\r\n]+/g, " ").trim();
              const next = !label || label === props.text ? null : label;
              if (props.snapshot) {
                if (next) labels?.set(props.id, next);
                else labels?.delete(props.id);
                setTemporary(next ?? undefined);
              } else edit(props.threadRef, props.id, next);
            }
            setEditing(false);
          }}
        />
      ) : (
        (manual ?? props.text)
      )}
    </div>
  );
}

/** A row keeps personal notes across turns. An edit to an agent answer only applies to that answer. */
export function CanvasNoteCard(props: {
  readonly noteId: string;
  readonly itemId: string;
  readonly text: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly onMeasure: (size: CanvasSize) => void;
}) {
  const gt = useGT();
  const key = scopedThreadKey(props.threadRef);
  const agentId = agentNoteKey(props.noteId, props.itemId);
  const personal = useThreadViewStore((s) => s.notesByThreadKey[key]?.[props.noteId]);
  const revision = useThreadViewStore((s) => s.notesByThreadKey[key]?.[agentId]);
  const editNote = useThreadViewStore((s) => s.editNote);
  const [writing, setWriting] = useState(false);
  const compact = !props.text && !personal && !writing;
  const report = useEffectEvent((element: HTMLDivElement) =>
    props.onMeasure({ w: element.offsetWidth, h: element.offsetHeight }),
  );
  const observe = useStableCallback((element: HTMLDivElement) => {
    report(element);
    return observeResize(element, () => report(element));
  });
  const hint = gt`Saved on this device. Use a comment to ask the agent for a change.`;
  return (
    <div
      ref={observe}
      className="absolute top-0 left-0 rounded-md bg-card text-foreground shadow-sm ring-1 ring-border focus-within:ring-ring"
      style={{
        width: compact ? 240 : CANVAS_LAYOUT.noteWidth,
        padding: `${NOTE_PADDING.y}px ${NOTE_PADDING.x}px`,
      }}
    >
      <div style={{ zoom: NOTE_TEXT_ZOOM }}>
        {props.text && (
          <CanvasNoteSection
            key={agentId}
            title={revision === undefined ? gt`Agent` : gt`Agent (edited)`}
            label={gt`Edit agent note`}
            text={revision ?? props.text}
            onSave={(value) => {
              if (value !== null)
                editNote(props.threadRef, agentId, value === props.text ? null : value);
            }}
            onRestore={
              revision === undefined ? undefined : () => editNote(props.threadRef, agentId, null)
            }
          >
            <ChatMarkdown
              text={revision ?? props.text}
              cwd={props.workspaceRoot ?? undefined}
              threadRef={props.threadRef}
            />
          </CanvasNoteSection>
        )}
        <div className={cn(props.text && "mt-3 border-t border-border pt-2")}>
          {personal || writing ? (
            <CanvasNoteSection
              title={gt`My note`}
              label={gt`Edit note`}
              text={personal ?? ""}
              startEditing={writing}
              onSave={(value) => {
                if (value !== null) editNote(props.threadRef, props.noteId, value);
                setWriting(false);
              }}
            >
              <div className="text-sm whitespace-pre-wrap break-words">{personal}</div>
            </CanvasNoteSection>
          ) : (
            <button
              type="button"
              className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              aria-description={hint}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => setWriting(true)}
            >
              <PlusIcon className="size-3.5" />
              <T>Add note</T>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function CanvasNoteSection(props: {
  readonly title: string;
  readonly label: string;
  readonly text: string;
  readonly startEditing?: boolean;
  readonly onSave: (value: string | null) => void;
  readonly onRestore?: (() => void) | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(props.startEditing ?? false);
  return (
    <div
      data-canvas-text=""
      onDoubleClick={(event) => {
        if (!(event.target as Element).closest("a,button")) setEditing(true);
      }}
    >
      <div
        className="mb-1 flex items-center gap-1 text-xs font-medium text-muted-foreground"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <span className="mr-auto">{props.title}</span>
        {!editing && props.onRestore && (
          <Button
            size="icon-xs"
            variant="ghost"
            title={gt`Restore agent note`}
            aria-label={gt`Restore agent note`}
            onClick={props.onRestore}
          >
            <Undo2Icon />
          </Button>
        )}
        {!editing && (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={props.label}
            title={props.label}
            onClick={() => setEditing(true)}
          >
            <PencilIcon />
          </Button>
        )}
      </div>
      <div dir="auto">
        {editing ? (
          <>
            <CanvasTextField
              label={props.label}
              text={props.text}
              multiline
              onFinish={(value) => {
                props.onSave(value);
                setEditing(false);
              }}
            />
            <div className="mt-2 text-xs text-muted-foreground">
              <T>Only on this device. Use a comment to message the agent.</T>
            </div>
          </>
        ) : (
          props.children
        )}
      </div>
    </div>
  );
}
