import { prepareVideo, type VideoSource, type VideoWorkspace } from "./agentVideo";
import * as Encoding from "effect/encoding/Base64";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Checkbox } from "../ui/checkbox";
import { busyJob, type Clip } from "./roomRender";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import type { ProjectLink } from "./projectLink";

type Video = VideoSource;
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

export function SharedVideo({
  link,
  video,
  videoWorkspace,
  onStaged,
}: {
  link: ProjectLink;
  video: Video;
  videoWorkspace: VideoWorkspace | undefined;
  onStaged: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [error, fail] = useState(false);
  const gt = useGT();
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("");
  const [duration, setDuration] = useState(0);
  const [format, setFormat] = useState<Clip["format"]>("16:9");
  const [mute, setMute] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sampling, setSampling] = useState(false);
  const { agent, outgoing } = useSyncExternalStore(link.render.subscribe, link.render.snapshot);
  const from = Number(start),
    to = Number(end);
  const valid =
    start !== "" && from >= 0 && to > from && to <= duration && to <= 86400 && to - from <= 3600;
  async function stage() {
    const iframe = frame.current;
    const player = iframe?.contentDocument?.querySelector("video");
    if (!videoWorkspace || !player || !iframe) return;
    setFailed(false);
    setSampling(true);
    try {
      const task = await prepareVideo(player, duration, videoWorkspace);
      if (!iframe.isConnected) return;
      link.render.watch(task, video);
      onStaged();
    } catch {
      setFailed(true);
    } finally {
      setSampling(false);
    }
  }
  function mark(set: (value: string) => void) {
    const player = frame.current?.contentDocument?.querySelector("video");
    if (player) set(player.currentTime.toFixed(3));
  }
  function request() {
    try {
      link.render.request(video.item.name, {
        id: video.item.id,
        size: video.size,
        modified: video.modified,
        start: from,
        end: to,
        format,
        mute,
      });
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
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
      player.onloadedmetadata = () => {
        if (closed || !Number.isFinite(player.duration)) return;
        const seconds = Math.floor(player.duration * 1000) / 1000;
        setDuration(seconds);
        setEnd(String(seconds));
      };
      player.style.objectFit = "cover";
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
          className={
            format === "16:9"
              ? "aspect-video w-full"
              : format === "1:1"
                ? "mx-auto block aspect-square w-full max-w-72"
                : "mx-auto block aspect-9/16 w-44"
          }
          ref={frame}
          title={video.item.name}
          allowFullScreen
        />
      )}
      {!error && duration > 0 && (
        <div className="space-y-2 pt-2 text-xs">
          {videoWorkspace && (
            <div className="space-y-1">
              <Button
                size="compact"
                disabled={sampling || busyJob(outgoing) || Boolean(agent)}
                onClick={() => void stage()}
              >
                {sampling ? gt`Sampling frames…` : gt`Edit with agent`}
              </Button>
              <p>{gt`Adds nine frames to your draft. Your agent can request one render in the next 10 minutes. The host approves it.`}</p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Button
                size="compact"
                variant="ghost"
                onClick={() => mark(setStart)}
              >{gt`Mark in`}</Button>
              <Input
                type="number"
                min={0}
                step={0.001}
                aria-label={gt`Start (seconds)`}
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </div>
            <div>
              <Button
                size="compact"
                variant="ghost"
                onClick={() => mark(setEnd)}
              >{gt`Mark out`}</Button>
              <Input
                type="number"
                min={0}
                step={0.001}
                aria-label={gt`End (seconds)`}
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {(["16:9", "9:16", "1:1"] as const).map((value) => (
              <Button
                key={value}
                size="compact"
                variant={format === value ? "secondary" : "ghost"}
                aria-pressed={format === value}
                onClick={() => setFormat(value)}
              >
                {value}
              </Button>
            ))}
            <label className="flex items-center gap-1">
              <Checkbox
                checked={mute}
                onCheckedChange={(value) => {
                  setMute(value === true);
                  const player = frame.current?.contentDocument?.querySelector("video");
                  if (player) player.muted = value === true;
                }}
              />
              {gt`Mute`}
            </label>
          </div>
          <p>{gt`Center crop · WebM · 1 hour max`}</p>
          <Button
            size="compact"
            disabled={!valid || sampling || Boolean(agent) || busyJob(outgoing)}
            onClick={request}
          >{gt`Request render`}</Button>
          {failed && <p role="alert">{gt`Please try again.`}</p>}
        </div>
      )}
    </div>
  );
}
