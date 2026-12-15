import { useAtomValue } from "@effect/atom-react";
import {
  wrappedBannerArt,
  wrappedFileName,
  wrappedShareImage,
  wrappedSlides,
  wrappedStatus,
  wrappedPosition,
} from "@t3tools/client-runtime/state/wrappedSlides";
import { T, msg, useMessages, useLocale } from "gt-react";
import { useState, useRef } from "react";
import * as Schema from "effect/Schema";
import {
  ShareIcon,
  CopyIcon,
  DownloadIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  RotateCcwIcon,
  XIcon,
  ArrowUpRightIcon,
} from "lucide-react";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "../ui/dialog";
import { wrappedAtom, wrappedInvitationAtom } from "../../state/usage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useNativeTitlebarHeight } from "../../lib/windowControlsOverlay";
import { useMediaActions } from "../media/MediaActions";
import { readMediaPng, downloadMedia } from "../media/mediaContent";
import { Button } from "../ui/button";

const bannerArt = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(wrappedBannerArt());
export function WrappedInvitation({ visible }: { visible: boolean }) {
  const m = useMessages();
  const selecting = useThreadSelectionStore((s) => s.selectedThreadKeys.size > 0);
  const eligible = useAtomValue(wrappedInvitationAtom);
  const [hidden, hide] = useLocalStorage("t3code:wrapped:2026:dismissed", false, Schema.Boolean);
  const [open, setOpen] = useState(false);
  if (!open && (selecting || !eligible || hidden || !visible)) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <div className="relative mx-2 my-1 flex shrink-0 items-center overflow-hidden rounded-xl bg-foreground text-background">
        <DialogTrigger className="group min-w-0 flex-1 cursor-pointer text-start">
          <span className="flex items-center gap-2 py-2 ps-2">
            <img
              src={bannerArt}
              alt=""
              className="h-9 w-12 shrink-0 object-cover object-left transition-transform group-hover:scale-110 motion-reduce:transition-none"
            />
            <span className="min-w-0 text-sm font-bold tracking-tight">
              {m(msg("T3 Wrapped 2026"))}
            </span>
            <ArrowUpRightIcon className="size-4 shrink-0 text-background" />
          </span>
        </DialogTrigger>
        <button
          type="button"
          aria-label={m(msg("Dismiss"))}
          onClick={() => hide(true)}
          className="mx-1 grid size-8 shrink-0 cursor-pointer place-items-center rounded-full text-background/70 hover:bg-background/10 hover:text-background"
        >
          <XIcon className="size-4" />
        </button>
      </div>
      <StoryPopup open={open} close={() => setOpen(false)} />
    </Dialog>
  );
}

export function Wrapped({ timeZone }: { timeZone: string }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger className="mb-4 w-full">
        <span className="flex w-full cursor-pointer items-center justify-between overflow-hidden rounded-xl bg-foreground ps-5 text-start text-xl font-black tracking-tight text-background hover:opacity-90">
          <span>{m(msg("T3 Wrapped 2026"))}</span>
          <img src={bannerArt} className="h-16 w-2/5 max-w-48 object-cover object-left" alt="" />
        </span>
      </DialogTrigger>
      <StoryPopup open={open} close={() => setOpen(false)} timeZone={timeZone} />
    </Dialog>
  );
}

function StoryPopup({
  open,
  close,
  timeZone,
}: {
  open: boolean;
  close: () => void;
  timeZone?: string;
}) {
  const m = useMessages();
  return (
    <DialogPopup variant="fullscreen" showCloseButton={false}>
      <DialogTitle className="sr-only">{m(msg("T3 Wrapped 2026"))}</DialogTitle>
      {open && (
        <Story
          timeZone={timeZone ?? (new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")}
          close={close}
        />
      )}
    </DialogPopup>
  );
}

function focusStory(section: HTMLElement | null) {
  section?.focus({ preventScroll: true });
}

function Story({ timeZone, close }: { timeZone: string; close: () => void }) {
  const m = useMessages();
  const locale = useLocale();
  const narrow = useMediaQuery("(orientation: portrait)");
  const titlebar = useNativeTitlebarHeight();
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
      className="flex h-full flex-col bg-background outline-none"
      style={{
        backgroundColor: page?.bg,
        color: page?.fg,
        paddingTop: `max(${titlebar}px,env(safe-area-inset-top))`,
        paddingBottom: "env(safe-area-inset-bottom)",
      }}
      aria-label={m(msg("T3 Wrapped 2026"))}
      onKeyDownCapture={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (event.key === "ArrowLeft") back();
        else if (event.key === "ArrowRight") next();
        else if (event.key === "Escape") close();
        else return;
        event.stopPropagation();
        event.preventDefault();
      }}
    >
      <div className="flex shrink-0 items-center gap-3 px-4">
        <div className="flex flex-1 gap-1" aria-hidden="true">
          {pages.map((slide, i) => (
            <span
              key={slide.id}
              className="h-1 flex-1 rounded-full bg-current"
              style={{ opacity: i <= index ? 1 : 0.22 }}
            />
          ))}
        </div>
        <button
          type="button"
          className="grid size-11 cursor-pointer place-items-center rounded-full hover:bg-current/10"
          aria-label={m(msg("Close"))}
          onClick={close}
        >
          <XIcon className="size-5" />
        </button>
      </div>
      {page && (
        <div
          className="relative min-h-0 flex-1 touch-pan-y"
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
            className="absolute inset-0 size-full object-contain"
            alt={page.description}
            src={
              "data:image/svg+xml;charset=utf-8," +
              encodeURIComponent(narrow ? page.mobile : page.desktop)
            }
          />
          <span className="sr-only" aria-live="polite">
            {page.description}
          </span>
          {index > 0 && (
            <button
              type="button"
              aria-label={m(msg("Previous"))}
              className="group absolute inset-y-0 left-0 flex w-1/3 cursor-pointer items-center ps-2"
              onClick={back}
            >
              <ChevronLeftIcon className="size-9 rounded-full bg-black/40 p-2 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
            </button>
          )}
          <button
            type="button"
            aria-label={index === pages.length - 1 ? m(msg("Replay")) : m(msg("Next"))}
            onClick={next}
            className={
              index
                ? "group absolute inset-y-0 right-0 flex w-2/3 cursor-pointer items-center justify-end pe-2"
                : "group absolute inset-0 flex cursor-pointer items-center justify-end pe-2"
            }
          >
            {index === pages.length - 1 ? (
              <RotateCcwIcon className="size-9 rounded-full bg-black/40 p-2 text-white" />
            ) : (
              <ChevronRightIcon className="size-9 rounded-full bg-black/40 p-2 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
            )}
          </button>
        </div>
      )}
      {page?.id === "Recap" && <ShareRecap portrait={page.mobile} />}
      {(status || retry) && (
        <div className="flex flex-wrap items-center justify-center gap-2 p-2">
          {status && (
            <p role="status" className="text-sm">
              {status}
            </p>
          )}
          {retry && !pending && <Button onClick={retry}>{m(msg("Retry"))}</Button>}
        </div>
      )}
    </section>
  );
}

async function savePng(src: string) {
  const url = URL.createObjectURL(await readMediaPng(src));
  try {
    await downloadMedia(url, wrappedFileName);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function ShareRecap({ portrait }: { portrait: string }) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const src = wrappedShareImage(portrait);
  const { copyImage } = useMediaActions({
    kind: "image",
    name: wrappedFileName,
    src,
    copyImageSrc: src,
  });
  async function run(action: "copy" | "save") {
    try {
      await (action === "copy" ? copyImage() : savePng(src));
      setOpen(false);
    } catch {
      setError(action === "copy" ? m(msg("Could not copy image")) : m(msg("Could not save image")));
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setError("");
        setOpen(value);
      }}
    >
      <div className="flex justify-center py-3">
        <DialogTrigger render={<Button size="lg" />}>
          <ShareIcon />
          <T>Share</T>
        </DialogTrigger>
      </div>
      <DialogPopup variant="media" bottomStickOnMobile={false} className="max-w-sm">
        <div className="flex flex-col items-center gap-4 rounded-2xl bg-popover p-5">
          <DialogTitle>
            <T>Share</T>
          </DialogTitle>
          <img className="max-h-[55dvh] rounded-lg" src={src} alt={m(msg("T3 Wrapped 2026"))} />
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="outline" onClick={() => void run("copy")}>
              <CopyIcon />
              {m(msg("Copy image"))}
            </Button>
            <Button onClick={() => void run("save")}>
              <DownloadIcon />
              {m(msg("Save image"))}
            </Button>
          </div>
          {error && <p role="alert">{error}</p>}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
