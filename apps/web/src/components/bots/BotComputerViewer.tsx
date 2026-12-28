import type { BotComputerScreenHello } from "@t3tools/contracts/botComputers";
import { T } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Spinner } from "../ui/spinner";
import { parseScreenHello } from "./botComputer.logic";

/** Not a TruSphere close code: the socket's first frame was not the contract's hello. */
export const SCREEN_UNSUPPORTED = -1;

/**
 * Opens the socket, waits for TruSphere's hello, then hands the socket to noVNC. Returns the
 * cleanup; `end` fires at most once, and never after cleanup.
 */
function openScreen(
  container: HTMLElement,
  url: string,
  controlling: boolean,
  on: {
    readonly hello: (hello: BotComputerScreenHello) => void;
    readonly end: (code: number) => void;
  },
): () => void {
  let disposed = false;
  let socket: WebSocket | null = null;
  let rfb: { disconnect(): void } | null = null;
  const end = (code: number) => {
    if (disposed) return;
    disposed = true;
    on.end(code);
  };

  // Load noVNC before opening the socket so the session attaches in the same tick as the
  // hello and no VNC bytes arrive without a reader.
  void import("@novnc/novnc").then(
    ({ default: RFB }) => {
      if (disposed) return;
      const ws = new WebSocket(url);
      socket = ws;
      ws.binaryType = "arraybuffer";
      ws.addEventListener("close", (event) => end(event.code));
      ws.addEventListener(
        "message",
        (event) => {
          const parsed = parseScreenHello(event.data);
          if (parsed === null) {
            end(SCREEN_UNSUPPORTED);
            ws.close();
            return;
          }
          on.hello(parsed);
          const session = new RFB(container, ws, { shared: true });
          session.viewOnly = !controlling || parsed.viewOnly;
          session.scaleViewport = true;
          session.focusOnClick = !session.viewOnly;
          rfb = session;
        },
        { once: true },
      );
    },
    () => end(SCREEN_UNSUPPORTED),
  );

  return () => {
    disposed = true;
    rfb?.disconnect();
    socket?.close(1000);
  };
}

/**
 * One noVNC stream. It exists only while the user has chosen to watch: mounting opens the
 * socket, unmounting closes it. Input is sent only in control mode, and only when TruSphere's
 * hello agrees the stream is not view-only.
 */
export function BotComputerViewer({
  url,
  controlling,
  onHello,
  onEnd,
}: {
  readonly url: string;
  readonly controlling: boolean;
  readonly onHello: (hello: BotComputerScreenHello) => void;
  readonly onEnd: (code: number) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [hello, setHello] = useState<BotComputerScreenHello | null>(null);
  const announceHello = useEffectEvent(onHello);
  const announceEnd = useEffectEvent(onEnd);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the screen WebSocket and noVNC session for this URL
  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    return openScreen(container, url, controlling, {
      hello: (parsed) => {
        setHello(parsed);
        announceHello(parsed);
      },
      end: announceEnd,
    });
  }, [url, controlling]);

  return (
    <div
      data-bot-computer-viewer=""
      className="relative aspect-video w-full overflow-hidden rounded-lg border bg-black"
    >
      <div ref={containerRef} className="size-full" />
      {hello === null ? (
        <div className="absolute inset-0 flex items-center justify-center gap-2 text-sm text-white/80">
          <Spinner size="sm" />
          <T>Connecting to the screen…</T>
        </div>
      ) : hello.blanked ? (
        <div className="absolute inset-0 flex items-center justify-center bg-black p-6 text-center text-sm text-white/80">
          <T>Someone is in private setup. The screen is hidden until they finish.</T>
        </div>
      ) : null}
    </div>
  );
}
