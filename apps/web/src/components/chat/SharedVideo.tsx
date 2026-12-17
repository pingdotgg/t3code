import type { SharedProjectItem } from "@t3tools/contracts";
import * as Encoding from "effect/encoding/Base64";
import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import type { ProjectLink } from "./projectLink";

type Video = { item: SharedProjectItem; size: number; modified: number };
async function range(link: ProjectLink, video: Video, offset: number, length: number) {
  const output = new Uint8Array(length);
  const jobs = [];
  for (let start = 0; start < length; start += 32768) {
    jobs.push(
      link.request(video.item.id, offset + start).then((packet) => {
        if (
          packet.kind !== "data" ||
          packet.size !== video.size ||
          packet.modified !== video.modified
        )
          throw new Error("File changed");
        const bytes = Encoding.decode(packet.data);
        const count = Math.min(length - start, 32768);
        if (bytes._tag === "Failure" || bytes.success.length < count)
          throw new Error("Invalid data");
        output.set(bytes.success.subarray(0, count), start);
      }),
    );
  }
  await Promise.all(jobs);
  return output.buffer;
}

export function SharedVideo({ link, video }: { link: ProjectLink; video: Video }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [error, fail] = useState(false);
  const gt = useGT();
  const type = /\.webm$/i.test(video.item.name) ? "webm" : "mp4";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bridge range requests from the scoped player to the active peer.
  useEffect(() => {
    let closed = false;
    let queue = Promise.resolve();
    function receive(event: MessageEvent) {
      const port = event.ports[0];
      const { offset, length } = event.data ?? {};
      if (
        !port ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length <= 0 ||
        length > 262144 ||
        offset + length > video.size
      )
        return;
      queue = queue.then(async () => {
        try {
          if (closed) return;
          const bytes = await range(link, video, offset, length);
          if (!closed) port.postMessage(bytes, [bytes]);
        } catch {
          port.postMessage(null);
        } finally {
          port.close();
        }
      });
    }
    const iframe = frame.current;
    if (!iframe) return;
    async function setup() {
      const service = iframe?.contentWindow?.navigator.serviceWorker;
      const player = iframe?.contentDocument?.querySelector("video");
      if (!service || !player) throw new Error("Video unavailable");
      service.onmessage = (event) => {
        if (event.source === service.controller) receive(event);
      };
      await service.register("/room-video/stream.js");
      await service.ready;
      if (!service.controller)
        await new Promise<void>((resolve) =>
          service.addEventListener("controllerchange", () => resolve(), { once: true }),
        );
      if (closed) return;
      player.onerror = () => fail(true);
      player.src = "/room-video/media?size=" + video.size + "&type=" + type;
    }
    iframe.onload = () =>
      void setup().catch(() => {
        if (!closed) fail(true);
      });
    iframe.src = "/room-video/player.html";
    return () => {
      closed = true;
      iframe.onload = null;
    };
  }, [link, video, type]);
  return (
    <div>
      <p className="truncate">{video.item.name}</p>
      {error ? (
        <p role="alert">{gt`File unavailable. Refresh and try again.`}</p>
      ) : (
        <iframe
          sandbox="allow-same-origin"
          className="aspect-video w-full"
          ref={frame}
          title={video.item.name}
          allowFullScreen
        />
      )}
    </div>
  );
}
