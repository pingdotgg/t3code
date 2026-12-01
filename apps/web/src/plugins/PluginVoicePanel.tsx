import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import captureWorkletUrl from "./pluginVoiceCapture.js?url&no-inline";
import { connectVoiceSession, type VoiceSessionState } from "./pluginVoiceSession";

export function PluginVoicePanel() {
  const gt = useGT();
  const tokenInput = useRef<HTMLInputElement>(null);
  const session = useRef<AbortController | null>(null);
  const [state, setState] = useState<VoiceSessionState>("closed");
  const active = state === "connecting" || state === "listening";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release device audio and socket when the panel closes
  useEffect(
    () => () => {
      const current = session.current;
      session.current = null;
      current?.abort();
    },
    [],
  );

  async function start(token: string) {
    if (session.current) return;
    const current = new AbortController();
    session.current = current;
    setState("connecting");
    try {
      const context = new AudioContext({ sampleRate: 24_000 });
      const abort = () => {
        void context.close();
      };
      current.signal.addEventListener("abort", abort, { once: true });
      await context.resume();
      if (current.signal.aborted) return;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true },
      });
      const stopMicrophone = () => stream.getTracks().forEach((track) => track.stop());
      if (current.signal.aborted) {
        stopMicrophone();
        return;
      }
      current.signal.addEventListener("abort", stopMicrophone, { once: true });
      await context.audioWorklet.addModule(captureWorkletUrl);
      if (current.signal.aborted) return;

      const sources = new Set<AudioBufferSourceNode>();
      let outputAt = 0;
      const connection = connectVoiceSession(token, {
        state(next) {
          if (session.current !== current) return;
          setState(next);
          if (next === "closed" || next === "error") {
            session.current = null;
            current.abort();
          }
        },
        audio(buffer) {
          const bytes = new DataView(buffer);
          const audio = context.createBuffer(1, bytes.byteLength / 2, 24_000);
          const channel = audio.getChannelData(0);
          for (let i = 0; i < channel.length; i++) {
            channel[i] = bytes.getInt16(i * 2, true) / 32768;
          }
          if (outputAt > context.currentTime + 5) return;
          const source = context.createBufferSource();
          source.buffer = audio;
          source.connect(context.destination);
          source.addEventListener("ended", () => sources.delete(source), { once: true });
          sources.add(source);
          outputAt = Math.max(context.currentTime, outputAt);
          source.start(outputAt);
          outputAt += audio.duration;
        },
        interrupt() {
          for (const source of sources) source.stop();
          sources.clear();
          outputAt = 0;
        },
      });
      current.signal.addEventListener("abort", connection.close, { once: true });

      const capture = new AudioWorkletNode(context, "plugin-voice-capture", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      const microphone = context.createMediaStreamSource(stream);
      microphone.connect(capture);
      capture.connect(context.destination);
      capture.port.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) connection.sendAudio(event.data);
      };
      current.signal.addEventListener("abort", () => capture.port.close(), { once: true });
    } catch {
      if (session.current !== current) return;
      session.current = null;
      current.abort();
      setState("error");
    }
  }

  return (
    <section className="min-h-0 flex-1 overflow-auto p-4 text-body">
      <p className="text-muted-foreground">
        <T>
          Starting a session sends microphone audio from this device to xAI. Leave this panel or
          select Stop to end the session.
        </T>
      </p>
      <form
        className="mt-3 flex flex-col items-start gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const input = tokenInput.current;
          if (!input || active) return;
          const token = input.value.trim();
          input.value = "";
          void start(token);
        }}
      >
        <label className="w-full">
          <span className="mb-1 block">
            <T>Ephemeral xAI token</T>
          </span>
          <Input
            ref={tokenInput}
            type="password"
            autoComplete="off"
            maxLength={2048}
            pattern={"[A-Za-z0-9._~\\-]+"}
            placeholder={gt("Paste an ephemeral token")}
            required
            disabled={active}
          />
        </label>
        {active ? (
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              const current = session.current;
              session.current = null;
              current?.abort();
              setState("closed");
            }}
          >
            <T>Stop voice session</T>
          </Button>
        ) : (
          <Button type="submit">
            <T>Start voice session</T>
          </Button>
        )}
      </form>
      {state === "connecting" && (
        <p className="mt-3" role="status">
          <T>Connecting…</T>
        </p>
      )}
      {state === "listening" && (
        <p className="mt-3" role="status">
          <T>Microphone is live.</T>
        </p>
      )}
      {state === "error" && (
        <p className="mt-3 text-destructive" role="alert">
          <T>Voice session failed. Check microphone access and try a new ephemeral token.</T>
        </p>
      )}
    </section>
  );
}
