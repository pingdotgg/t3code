import type { WhatsNewEntry, WhatsNewHighlight, WhatsNewMedia } from "@t3tools/shared/whatsNew";
import { T, useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { closeWhatsNewDialog, type WhatsNewDialogRequest } from "~/whatsNew";

import { Button } from "./ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

/** Plays only while on screen in a visible page; reduced motion shows the poster and a play control. */
function WhatsNewVideo({ media }: { media: WhatsNewMedia }) {
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const videoRef = useRef<HTMLVideoElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the video element from IntersectionObserver and page visibility
  useEffect(() => {
    const video = videoRef.current;
    if (!video || reduceMotion) return;
    let onScreen = false;
    const sync = () => {
      if (onScreen && document.visibilityState === "visible") {
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry?.isIntersecting ?? false;
      sync();
    });
    observer.observe(video);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
      video.pause();
    };
  }, [reduceMotion]);
  return (
    <video
      ref={videoRef}
      src={media.src}
      poster={media.poster}
      aria-label={media.alt}
      width={media.width}
      height={media.height}
      muted
      playsInline
      loop
      preload="none"
      controls={reduceMotion}
      className="h-auto w-full rounded-lg border bg-muted"
    />
  );
}

function Highlight({ highlight }: { highlight: WhatsNewHighlight }) {
  const { media } = highlight;
  return (
    <li className="space-y-2">
      <div>
        <p className="font-medium text-sm">
          {highlight.link ? (
            <a
              href={highlight.link}
              target="_blank"
              rel="noreferrer noopener"
              className="underline-offset-4 hover:underline"
            >
              {highlight.title}
            </a>
          ) : (
            highlight.title
          )}
        </p>
        <p className="text-muted-foreground text-sm">{highlight.body}</p>
      </div>
      {media?.kind === "video" ? <WhatsNewVideo media={media} /> : null}
      {media?.kind === "image" ? (
        <img
          src={media.src}
          alt={media.alt}
          width={media.width}
          height={media.height}
          loading="lazy"
          decoding="async"
          className="h-auto w-full rounded-lg border bg-muted"
        />
      ) : null}
    </li>
  );
}

function Highlights({ entry }: { entry: WhatsNewEntry }) {
  if (entry.highlights.length === 0) return null;
  return (
    <ul className="space-y-4">
      {entry.highlights.map((highlight) => (
        <Highlight key={highlight.title} highlight={highlight} />
      ))}
    </ul>
  );
}

export function WhatsNewDialog({ request }: { request: WhatsNewDialogRequest }) {
  const gt = useGT();
  const [latest, ...older] = request.entries;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persist only after the lazy dialog has mounted
  useEffect(() => {
    if (latest) request.onPresented();
  }, [latest, request]);
  if (!latest) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeWhatsNewDialog();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{gt`What's new in ${{ version: latest.version }}`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {latest.banner ? (
            <img
              src={latest.banner.src}
              alt={latest.banner.alt}
              width={latest.banner.width}
              height={latest.banner.height}
              decoding="async"
              className="h-auto w-full rounded-lg border bg-muted"
            />
          ) : null}
          <div className="space-y-1">
            <p className="font-semibold text-base">{latest.headline}</p>
            <DialogDescription>{latest.note}</DialogDescription>
          </div>
          <Highlights entry={latest} />
          {older.map((entry) => (
            <section key={entry.version} className="space-y-3 border-t pt-4">
              <div>
                <p className="font-medium text-muted-foreground text-xs">{entry.version}</p>
                <p className="font-semibold text-base">{entry.headline}</p>
                <p className="text-muted-foreground text-sm">{entry.note}</p>
              </div>
              <Highlights entry={entry} />
            </section>
          ))}
          {request.truncated ? (
            <p className="text-muted-foreground text-sm">
              <T>Earlier releases are on the releases page.</T>
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            render={<a href={request.releasesUrl} target="_blank" rel="noreferrer noopener" />}
          >
            <T>See all releases</T>
          </Button>
          <DialogAction onClick={closeWhatsNewDialog}>
            <T>Got it</T>
          </DialogAction>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
