import { useEffect, useRef } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import {
  DRAFT_UNDO_MS,
  threadUndoLabel,
  useThreadUndoNotice,
} from "../../hooks/showThreadUndoNotice";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { Button } from "../ui/button";

export function DraftBulkUndo({ owner }: { owner: string }) {
  const notice = useThreadUndoNotice((state) =>
    state.notice?.inlineKey === owner ? state.notice : null,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const m = useMessages();
  const fill = useRef<HTMLSpanElement>(null);
  const clock = notice?.countdown;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sync the browser animation and input pauses with the shared undo deadline.
  useEffect(() => {
    const layer = fill.current;
    const button = layer?.closest("button");
    if (!button || !layer || !clock) return;
    const animation = layer.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], {
      duration: DRAFT_UNDO_MS,
      fill: "forwards",
    });
    let hover = false;
    const sync = () => {
      const paused = hover || document.activeElement === button || !document.hasFocus();
      if (paused) {
        clock.pause();
        animation.pause();
      } else {
        clock.resume();
        animation.play();
      }
      animation.currentTime = DRAFT_UNDO_MS - clock.left();
    };
    const move = () => {
      if (!hover) {
        hover = true;
        sync();
      }
    };
    const leave = () => {
      hover = false;
      sync();
    };
    const controller = new AbortController();
    const options = { signal: controller.signal };
    button.addEventListener("pointermove", move, options);
    button.addEventListener("pointerleave", leave, options);
    for (const target of [button, window]) {
      target.addEventListener("focus", sync, options);
      target.addEventListener("blur", sync, options);
    }
    sync();
    return () => {
      controller.abort();
      animation.cancel();
      clock.resume();
    };
  }, [clock]);
  if (!notice) return null;
  return (
    <Button size="xs" variant="outline" className="isolate overflow-hidden" onClick={notice.undo}>
      <span
        ref={fill}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 origin-left bg-primary/15 motion-reduce:invisible"
      />
      <span className="relative">{threadUndoLabel(keybindings, m)}</span>
    </Button>
  );
}
