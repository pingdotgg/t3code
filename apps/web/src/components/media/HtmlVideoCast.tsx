import { castBlob, openCastSource } from "@t3tools/client-runtime/video-cast";
import type { DesktopVideoCast } from "@t3tools/contracts/ipc";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";

import { DesktopCast, prepareCastMovie, type CastPlayer } from "./VideoCastButton";

interface VideoBox {
  id: number;
  visible: boolean;
  top: number;
  right: number;
}

function isBox(box: unknown): box is VideoBox {
  return (
    typeof box === "object" &&
    box !== null &&
    "id" in box &&
    Number.isSafeInteger(box.id) &&
    "visible" in box &&
    typeof box.visible === "boolean" &&
    "top" in box &&
    Number.isFinite(box.top) &&
    "right" in box &&
    Number.isFinite(box.right)
  );
}

// Only a video inside the document's own signed resource grant may use T3's
// range reader. All other sources have to provide bytes from inside the sandbox.
export function documentVideoUrl(documentSrc: string, candidate: string, refreshedSrc: string) {
  const page = URL.parse(documentSrc);
  const video = URL.parse(candidate);
  if (
    !page ||
    !video ||
    !/^https?:$/.test(page.protocol) ||
    video.origin !== page.origin ||
    video.username ||
    video.password ||
    video.search
  )
    return null;
  const grant = /^(.+?\/api\/assets\/|\/api\/assets\/)([^/]+)\/([^/]+)$/.exec(page.pathname);
  if (!grant) return null;
  const prefix = `${grant[1]}${grant[2]}/`;
  if (!video.pathname.startsWith(prefix)) return null;
  const path = video.pathname.slice(prefix.length);
  if (!/\.(mp4|m4v|webm|ogv|mov|mkv|ts)$/i.test(path) || /%(?:2f|5c|25|00|2e)/i.test(path))
    return null;
  const fresh = URL.parse(refreshedSrc);
  if (
    fresh &&
    fresh.origin === page.origin &&
    !fresh.username &&
    !fresh.password &&
    fresh.pathname.startsWith(grant[1] ?? "") &&
    fresh.pathname.endsWith(`/${grant[3]}`)
  ) {
    const next = fresh.pathname.slice(0, fresh.pathname.lastIndexOf("/") + 1);
    if (!next.slice(grant[1]?.length, -1).includes("/")) video.pathname = next + path;
  }
  video.hash = "";
  return video.href;
}

function request(page: MessagePort, id: number, type: "select" | "blob", signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<unknown>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const cancel = () => {
      port1.postMessage("cancel");
      port1.close();
      reject(new Error("Video closed"));
    };
    signal.addEventListener("abort", cancel, { once: true });
    port1.onmessage = (event: MessageEvent<unknown>) => {
      signal.removeEventListener("abort", cancel);
      port1.close();
      resolve(event.data);
    };
    page.postMessage({ type, id }, [port2]);
  });
}

function framePlayer(
  page: MessagePort,
  id: number,
  documentSrc: string,
  latestSrc: RefObject<string>,
): CastPlayer {
  return {
    async open(signal, progress) {
      const selected = await request(page, id, "select", signal);
      if (
        !selected ||
        typeof selected !== "object" ||
        !("url" in selected) ||
        typeof selected.url !== "string" ||
        !("time" in selected) ||
        typeof selected.time !== "number" ||
        !Number.isFinite(selected.time) ||
        selected.time < 0
      )
        throw new Error("Video unavailable");
      const { time, url } = selected;
      const readBlob = async () => {
        const blob = await request(page, id, "blob", signal);
        if (!(blob instanceof Blob)) throw new Error("Video unavailable");
        return blob;
      };
      const signed = documentVideoUrl(documentSrc, url, latestSrc.current);
      const movie = signed
        ? await openCastSource(
            {
              fetch: (input, init) =>
                fetch(input, { ...init, credentials: "omit", redirect: "error" }),
            },
            {
              name: signed,
              url: async () => documentVideoUrl(documentSrc, url, latestSrc.current) ?? signed,
              blob: readBlob,
            },
            signal,
          )
        : castBlob(await readBlob(), url);
      return prepareCastMovie({ ...movie, time }, signal, progress);
    },
    pauseLocal(stop) {
      const onPlay = (event: MessageEvent) => {
        if (event.data?.type === "local-play" && event.data.id === id) stop();
      };
      page.addEventListener("message", onPlay);
      page.postMessage({ type: "pause", id }, []);
      return (time) => {
        page.removeEventListener("message", onPlay);
        page.postMessage({ type: "restore", id, time }, []);
      };
    },
  };
}

function PageVideos({
  page,
  bridge,
  visible,
  documentSrc,
  latestSrc,
  reserveCorner,
}: {
  page: MessagePort;
  bridge: DesktopVideoCast;
  visible: boolean;
  documentSrc: string;
  latestSrc: RefObject<string>;
  reserveCorner: boolean;
}) {
  const [boxes, setBoxes] = useState<VideoBox[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to the live document's measured video rectangles
  useLayoutEffect(() => {
    const layout = (event: MessageEvent) => {
      const data = event.data;
      if (data?.type !== "layout" || !Array.isArray(data.boxes) || data.boxes.length > 128) return;
      const ids = new Set<number>();
      const next = data.boxes.filter(isBox).filter((box: VideoBox) => {
        if (ids.has(box.id)) return false;
        ids.add(box.id);
        return true;
      });
      setBoxes(next);
    };
    page.addEventListener("message", layout);
    page.start();
    return () => page.removeEventListener("message", layout);
  }, [page]);
  if (!visible || !boxes.length) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {boxes.map(({ id, top, right, visible: inView }) => (
        <DesktopCast
          key={id}
          bridge={bridge}
          player={framePlayer(page, id, documentSrc, latestSrc)}
          position={(active) => ({
            display: inView || active ? undefined : "none",
            top: inView ? Math.max(0, top) + 8 : 8,
            insetInlineEnd: "auto",
            right:
              Math.max(inView ? right : 0, reserveCorner && (!inView || top < 36) ? 34 : 0) + 8,
            zIndex: active ? 20 : 10,
          })}
        />
      ))}
    </div>
  );
}

export function HtmlVideoCast({
  frameRef,
  visible = true,
  src,
  reserveCorner = false,
}: {
  frameRef: RefObject<HTMLIFrameElement | null>;
  visible?: boolean;
  src: string;
  reserveCorner?: boolean;
}) {
  const bridge = window.desktopBridge?.videoCast;
  const latestSrc = useRef(src);
  const port = useRef<MessagePort | null>(null);
  const [channel, setChannel] = useState<{ page: MessagePort; documentSrc: string; key: number }>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close on removal, but keep the port when a pending revision becomes visible
  useLayoutEffect(() => () => port.current?.close(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- use the current grant when a long-running stream needs a new URL
  useLayoutEffect(() => {
    latestSrc.current = src;
  }, [src]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- install the port listener before the sandbox can announce its first layout
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const view = frame?.ownerDocument.defaultView;
    if (!bridge || !frame || !view) return;
    const connect = (event: MessageEvent) => {
      const page = event.ports[0];
      if (event.source !== frame.contentWindow || event.data !== "t3:html-video-page" || !page)
        return;
      const documentSrc = frame.src;
      port.current?.close();
      port.current = page;
      setChannel((prev) => ({ page, documentSrc, key: (prev?.key ?? 0) + 1 }));
    };
    view.addEventListener("message", connect);
    return () => view.removeEventListener("message", connect);
  }, [bridge, frameRef]);
  return bridge && channel ? (
    <PageVideos
      key={channel.key}
      page={channel.page}
      documentSrc={channel.documentSrc}
      bridge={bridge}
      visible={visible}
      latestSrc={latestSrc}
      reserveCorner={reserveCorner}
    />
  ) : null;
}
