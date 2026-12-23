import { remixLook, type RunwayEffects } from "./runwayCasting";
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { useOwnerWindow } from "../../lib/ownerWindow";

export const runwayName = "Model Picker";

export function RunwayStage(props: {
  open: boolean;
  trigger: RefObject<HTMLButtonElement | null>;
  provider: string;
  name: string;
  slug: string;
  slot: number;
  effects: RunwayEffects | undefined;
  onKey: (key: string) => void;
}) {
  const view = useOwnerWindow();
  const [warm, setWarm] = useState(false);
  const [ready, setReady] = useState<MessagePort | null>(null);
  const port = useRef<MessagePort | null>(null);
  const { trigger, open, provider, name, slug, slot } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only warm WebGL for a visible composer, after the host window has painted
  useEffect(() => {
    const button = trigger.current;
    if (!button) return;
    let idle: number | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (idle !== undefined) view.cancelIdleCallback(idle);
      if (!entry?.isIntersecting) {
        setWarm(false);
        return;
      }
      if (!view.requestIdleCallback) {
        setWarm(true);
        return;
      }
      idle = view.requestIdleCallback(() => setWarm(true), { timeout: 1800 });
    });
    observer.observe(button);
    return () => {
      port.current?.close();
      observer.disconnect();
      if (idle !== undefined) view.cancelIdleCallback(idle);
    };
  }, [trigger, view]);
  const handleKey = useEffectEvent((key: string) => {
    if (open) props.onKey(key);
  });
  const loaded = open || warm;
  const { effort, fast, ultra, cyber, full } = props.effects ?? {};
  const remix = remixLook(slug, slot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pause the sandbox render loop when the dialog closes and sync the active catalog entry
  useEffect(() => {
    if (loaded && ready) {
      const entry = {
        provider,
        name,
        slug,
        slot,
        remix,
        effects: { effort, fast, ultra, cyber, full },
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a transferred MessagePort only accepts a transfer list, not a window origin
      ready.postMessage(open ? entry : null);
    }
  }, [loaded, ready, open, provider, name, slug, slot, remix, effort, fast, ultra, cyber, full]);
  return (
    <div
      className="relative col-start-1 row-start-1  min-h-0 overflow-hidden bg-black"
      aria-busy={!ready}
      data-runway-stage=""
    >
      {loaded && (
        <iframe
          className="absolute inset-0 size-full border-0"
          title={runwayName}
          sandbox="allow-scripts"
          src="/model-runway.html#stage"
          onLoad={(event) => {
            const channel = new MessageChannel();
            port.current?.close();
            port.current = channel.port1;
            setReady(null);
            channel.port1.onmessage = ({ data }) => {
              if (data === "ready") {
                setReady(channel.port1);
              } else if (typeof data === "string") handleKey(data);
            };
            event.currentTarget.contentWindow?.postMessage(
              {
                type: "runway:connect",
                entry: { name, slug, provider, slot, remix, effects: props.effects },
              },
              "*",
              [channel.port2],
            );
          }}
        />
      )}
      {!ready && (
        <div className="absolute inset-0 grid place-items-center bg-black text-white">
          <div className="flex flex-col items-center gap-4">
            <img
              src="/model-runway.png"
              alt=""
              className="size-16 rounded-2xl motion-safe:animate-pulse"
            />
            <span className="font-mono text-xs tracking-widest uppercase">{runwayName}</span>
          </div>
        </div>
      )}
    </div>
  );
}
