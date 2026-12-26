import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { DesktopGrokBotBridge } from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";

import { Button } from "../../../../apps/web/src/components/ui/button.tsx";

type Status = "starting" | "streaming" | "needs-restart" | "not-installed" | "error";

const MODIFIERS = (event: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}) =>
  (event.altKey ? 1 : 0) |
  (event.ctrlKey ? 2 : 0) |
  (event.metaKey ? 4 : 0) |
  (event.shiftKey ? 8 : 0);
const BUTTONS = ["left", "middle", "right"] as const;
const SPECIAL_KEYS = new Set([
  "Enter",
  "Backspace",
  "Delete",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
// macOS editing shortcuts need the editor command; a bare key event does nothing there.
const META_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  x: "cut",
  z: "undo",
};

/** The user's Grok Bot Mac app, streamed in and driven from this tab. */
export function GrokBotNative(props: {
  readonly bridge: DesktopGrokBotBridge;
  readonly onNotInstalled: () => void;
}) {
  const { bridge, onNotInstalled } = props;
  const gt = useGT();
  const boxRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const typingRef = useRef<HTMLTextAreaElement>(null);
  // The page size the latest frame shows, in CSS pixels: input is mapped onto it.
  const pageSize = useRef({ width: 1, height: 1 });
  const [status, setStatus] = useState<Status>("starting");
  const [message, setMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<{ restart: boolean; n: number }>({ restart: false, n: 0 });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- streams the Grok Bot app while this tab is shown, sized to it
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const owner = `${Date.now()}-${Math.random()}`;
    const offFrame = bridge.onFrame((frame) => {
      pageSize.current = { width: frame.width, height: frame.height };
      if (imageRef.current) imageRef.current.src = `data:image/jpeg;base64,${frame.data}`;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let restart = attempt.restart;
    const begin = () => {
      const width = Math.round(box.clientWidth);
      const height = Math.round(box.clientHeight);
      if (width < 80 || height < 80) return;
      void bridge
        .start({ width, height, scale: window.devicePixelRatio || 1, restart, owner })
        .then((result) => {
          restart = false;
          setStatus(result.status);
          setMessage(result.message ?? null);
          if (result.status === "not-installed") onNotInstalled();
        });
    };
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(begin, 150);
    });
    observer.observe(box);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      offFrame();
      void bridge.stop(owner);
    };
  }, [attempt, bridge, onNotInstalled]);

  // The frame is fitted inside the image box and pinned to its top, so map onto the drawn frame.
  const point = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const page = pageSize.current;
    const fit = Math.min(rect.width / page.width, rect.height / page.height);
    const left = (rect.width - page.width * fit) / 2;
    return {
      x: Math.max(0, (event.clientX - rect.left - left) / fit),
      y: Math.max(0, (event.clientY - rect.top) / fit),
    };
  };
  const mouse = (type: string, event: MouseEvent<HTMLElement>) =>
    void bridge.input("Input.dispatchMouseEvent", {
      type,
      ...point(event),
      button:
        type === "mouseMoved" && event.buttons === 0 ? "none" : (BUTTONS[event.button] ?? "left"),
      buttons: event.buttons,
      clickCount: type === "mouseMoved" ? 0 : Math.max(1, event.detail),
      modifiers: MODIFIERS(event),
    });

  // Letters go in as text (so emoji, accents and IME work); keys that edit or move go as presses.
  const press = (type: "keyDown" | "keyUp", event: KeyboardEvent<HTMLTextAreaElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    const special = SPECIAL_KEYS.has(event.key) || event.metaKey || event.ctrlKey;
    if (!special || (event.metaKey && event.key === "v")) return;
    event.preventDefault();
    const text = event.key === "Enter" && !event.shiftKey ? "\r" : undefined;
    const command = event.metaKey ? META_COMMANDS[event.key.toLowerCase()] : undefined;
    void bridge.input("Input.dispatchKeyEvent", {
      type: type === "keyDown" && !text ? "rawKeyDown" : type,
      key: event.key,
      code: event.code,
      windowsVirtualKeyCode: event.keyCode,
      modifiers: MODIFIERS(event),
      ...(type === "keyDown" && text ? { text, unmodifiedText: text } : {}),
      ...(type === "keyDown" && command ? { commands: [command] } : {}),
    });
  };
  const flushText = (field: HTMLTextAreaElement) => {
    if (!field.value) return;
    void bridge.input("Input.insertText", { text: field.value });
    field.value = "";
  };

  return (
    <div
      ref={boxRef}
      className="relative min-h-0 flex-1 overflow-hidden bg-background"
      onMouseDown={(event) => {
        if (status !== "streaming") return;
        event.preventDefault();
        typingRef.current?.focus();
        mouse("mousePressed", event);
      }}
      onMouseUp={(event) => mouse("mouseReleased", event)}
      onMouseMove={(event) => mouse("mouseMoved", event)}
      onContextMenu={(event) => event.preventDefault()}
      onWheel={(event) =>
        void bridge.input("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          ...point(event),
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers: MODIFIERS(event),
        })
      }
    >
      <img
        ref={imageRef}
        alt=""
        draggable={false}
        className="pointer-events-none absolute inset-0 size-full select-none object-contain object-top"
      />
      {/* Holds the keyboard for the app; Cue's own type-anywhere focus skips editable fields. */}
      <textarea
        ref={typingRef}
        aria-label={gt`Type to Grok Bot`}
        autoComplete="off"
        spellCheck={false}
        className="pointer-events-none absolute top-0 left-0 size-px resize-none opacity-0"
        onKeyDown={(event) => press("keyDown", event)}
        onKeyUp={(event) => press("keyUp", event)}
        onInput={(event) => {
          if (!(event.nativeEvent as InputEvent).isComposing) flushText(event.currentTarget);
        }}
        onCompositionEnd={(event) => flushText(event.currentTarget)}
        onPaste={(event) => {
          event.preventDefault();
          const text = event.clipboardData.getData("text/plain");
          if (text) void bridge.input("Input.insertText", { text });
        }}
      />
      {status === "streaming" ? null : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background p-8 text-center">
          <p className="max-w-xs text-sm text-muted-foreground">
            {status === "starting"
              ? gt`Opening Grok Bot…`
              : status === "needs-restart"
                ? gt`Grok Bot is open on its own. Restart it so it can show here.`
                : (message ?? gt`Grok Bot couldn't open here.`)}
          </p>
          {status === "needs-restart" || status === "error" ? (
            <Button
              size="sm"
              onClick={() => {
                setStatus("starting");
                setAttempt((current) => ({
                  restart: status === "needs-restart",
                  n: current.n + 1,
                }));
              }}
            >
              {status === "needs-restart" ? gt`Restart Grok Bot` : gt`Try again`}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}
