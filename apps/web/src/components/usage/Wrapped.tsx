import { useAtomValue } from "@effect/atom-react";
import {
  wrappedBannerArt,
  wrappedSlides,
  wrappedStatus,
  wrappedPosition,
} from "@t3tools/client-runtime/state/wrappedSlides";
import { msg, useMessages, useLocale } from "gt-react";
import { useState, useRef } from "react";
import { wrappedAtom } from "../../state/usage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Button } from "../ui/button";

const bannerArt = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(wrappedBannerArt());
export function Wrapped({ timeZone }: { timeZone: string }) {
  const m = useMessages();
  const [state, setState] = useState<"initial" | "open" | "closed">("initial");
  if (state === "open") return <Story timeZone={timeZone} close={() => setState("closed")} />;
  return (
    <button
      type="button"
      className="mb-4 flex w-full cursor-pointer items-center justify-between overflow-hidden rounded-xl bg-foreground ps-5 text-start text-xl font-black tracking-tight text-background hover:opacity-90 focus-visible:outline-2"
      autoFocus={state === "closed"}
      onClick={() => setState("open")}
    >
      <span>{m(msg("T3 Wrapped 2026"))}</span>
      <img src={bannerArt} className="h-16 w-2/5 max-w-48 object-cover object-left" alt="" />
    </button>
  );
}
function focusStory(section: HTMLElement | null) {
  section?.focus({ preventScroll: true });
}

function Story({ timeZone, close }: { timeZone: string; close: () => void }) {
  const m = useMessages();
  const locale = useLocale();
  const narrow = useMediaQuery("max-sm");
  const { summaries, pending, expected, retry } = useAtomValue(wrappedAtom(timeZone));
  const pages = pending ? [] : wrappedSlides(summaries, timeZone, locale, m);
  const [position, setPosition] = useState<string>();
  const touch = useRef<number | null>(null);
  const { index, page, next: nextId, previous } = wrappedPosition(pages, position);
  const status = wrappedStatus(summaries.length, expected, pending, !page, m);
  const next = () => setPosition(nextId);
  const back = () => setPosition(previous);
  return (
    <section
      ref={focusStory}
      tabIndex={-1}
      className="mb-5 flex flex-col items-center gap-3"
      aria-label={m(msg("T3 Wrapped 2026"))}
      onKeyDownCapture={(event) => {
        if (event.key === "ArrowLeft") back();
        else if (event.key === "ArrowRight") next();
        else if (event.key === "Escape") close();
        else return;
        event.stopPropagation();
        event.preventDefault();
      }}
    >
      {status && (
        <p role="status" className="text-sm text-muted-foreground">
          {status}
        </p>
      )}
      {page && (
        <button
          type="button"
          className="flex w-full cursor-pointer justify-center touch-pan-y"
          onClick={next}
          onTouchStart={(event) => {
            touch.current = event.touches[0]?.clientX ?? null;
          }}
          onTouchEnd={(event) => {
            const delta = (event.changedTouches[0]?.clientX ?? 0) - (touch.current ?? 0);
            if (touch.current !== null && Math.abs(delta) > 48) {
              event.preventDefault();
              if (delta < 0) next();
              else back();
            }
            touch.current = null;
          }}
        >
          <img
            draggable={false}
            className="max-h-[60dvh] w-full rounded-xl object-contain"
            alt={page.description}
            src={
              "data:image/svg+xml;charset=utf-8," +
              encodeURIComponent(narrow ? page.mobile : page.desktop)
            }
          />
        </button>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {page && (
          <>
            <Button variant="outline" disabled={index === 0} onClick={back}>
              {m(msg("Previous"))}
            </Button>
            <span aria-live="polite" className="text-sm tabular-nums">
              {index + 1} / {pages.length}
            </span>
            <Button onClick={next}>
              {index === pages.length - 1 ? m(msg("Replay")) : m(msg("Next"))}
            </Button>
          </>
        )}
        {retry && !pending && <Button onClick={retry}>{m(msg("Retry"))}</Button>}
        <Button variant="ghost" onClick={close}>
          {m(msg("Close"))}
        </Button>
      </div>
    </section>
  );
}
