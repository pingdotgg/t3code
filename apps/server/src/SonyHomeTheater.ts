import * as NodeDgram from "node:dgram";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  isSonySpeakerAddress,
  isSonyPlaybackAction,
  type SonyDevices,
  type SonySetupInput,
  sonyLevels,
  SonyControlError,
  type SonyAudioState,
  type SonyControlInput,
} from "@t3tools/contracts/sonyHomeTheater";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SonyHTClient } from "sony-ht-control";
import * as ServerSettings from "./serverSettings.ts";

export class SonyHomeTheater extends Context.Service<
  SonyHomeTheater,
  {
    readonly setup: (
      input: SonySetupInput,
    ) => Effect.Effect<SonyDevices | null, SonyControlError | ServerSettingsError>;
    readonly control: (
      input: SonyControlInput,
    ) => Effect.Effect<SonyAudioState, SonyControlError | ServerSettingsError>;
  }
>()("t3/SonyHomeTheater") {}

const service = "urn:schemas-sony-com:service:ScalarWebAPI:1";
const search = [
  "M-SEARCH * HTTP/1.1",
  "HOST: 239.255.255.250:1900",
  'MAN: "ssdp:discover"',
  "MX: 2",
  `ST: ${service}`,
  "",
  "",
].join("\r\n");

// SonyHTClient.discover identifies every sender over HTTP before returning. Validate
// the UDP peer first and never follow a device-supplied LOCATION or port.
const discover = Effect.fn("SonyHomeTheater.discover")(function* () {
  const devices = new Map<string, SonyDevices[number]>();
  const seen = new Set<string>();
  const connectionError = () => new SonyControlError({ reason: "connection" });
  const socket = yield* Effect.try({
    try: () => NodeDgram.createSocket("udp4"),
    catch: connectionError,
  });
  yield* Effect.callback<never, SonyControlError>((resume, signal) => {
    const fail = () => resume(Effect.fail(connectionError()));
    socket.once("error", fail);
    socket.on("message", (packet, { address }) => {
      if (signal.aborted || seen.size >= 16 || seen.has(address) || !isSonySpeakerAddress(address))
        return;
      const [header = ""] = packet.toString().split("\r\n\r\n", 1);
      const [status, ...headers] = header.split("\r\n");
      if (
        !status?.startsWith("HTTP/1.1 200 ") ||
        !headers.some(
          (line) =>
            /^st:/i.test(line) && line.slice(3).trim().toLowerCase() === service.toLowerCase(),
        )
      )
        return;
      seen.add(address);
      void new SonyHTClient(address, { timeoutMs: 1400 })
        .identify({ signal })
        .then(({ htId, displayName, model }) => {
          const name = (displayName || model).replace(/\s+/g, " ").trim().slice(0, 64);
          if (name && !devices.has(htId)) devices.set(htId, { address, name });
        })
        .catch(() => {}); // Other Sony devices can advertise the same service.
    });
    try {
      socket.send(search, 1900, "239.255.255.250");
    } catch {
      fail();
    }
  }).pipe(Effect.timeoutOption("3500 millis"), Effect.ensuring(Effect.sync(() => socket.close())));
  return [...devices.values()].sort((a, b) => a.name.localeCompare(b.name));
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const setup = Effect.fn("SonyHomeTheater.setup")(function* (input: SonySetupInput) {
    if (input.action === "configure") {
      const updated = yield* settings.updateSettings(
        { sonySpeakerAddress: input.address },
        (current) => current.sonySpeakerAddress === input.expectedAddress,
      );
      if (updated.sonySpeakerAddress !== input.address) {
        return yield* new SonyControlError({ reason: "configuration" });
      }
      return null;
    }
    if ((yield* settings.getSettings).sonySpeakerAddress !== input.expectedAddress) {
      return yield* new SonyControlError({ reason: "configuration" });
    }
    const devices = yield* discover();
    if ((yield* settings.getSettings).sonySpeakerAddress !== input.expectedAddress) {
      return yield* new SonyControlError({ reason: "configuration" });
    }
    return devices;
  });
  const control = Effect.fn("SonyHomeTheater.control")(function* ({
    expectedAddress,
    action,
  }: SonyControlInput) {
    const address = (yield* settings.getSettings).sonySpeakerAddress;
    if (!isSonySpeakerAddress(address) || address !== expectedAddress) {
      return yield* new SonyControlError({ reason: "configuration" });
    }
    const client = new SonyHTClient(address);
    const read = (afterWrite: boolean) =>
      Effect.tryPromise({
        try: async (signal): Promise<SonyAudioState> => {
          const { powerState, subwoofer, rear, volume, minVolume, maxVolume, muted, playback } =
            await client.read({
              signal,
              includePlayback: afterWrite || action === "refresh" || isSonyPlaybackAction(action),
            });
          const track = [playback?.title, playback?.artist].filter(Boolean).join(" · ");

          return {
            standby: powerState === "standby",
            track: track.slice(0, 160) || null,
            playback: playback?.actions.filter(isSonyPlaybackAction) ?? [],
            subwoofer,
            rear,
            volume,
            minVolume: Math.max(0, Math.min(100, Math.ceil(minVolume))),
            maxVolume: Math.min(100, Math.max(0, Math.floor(maxVolume))),
            muted,
          };
        },
        catch: () => new SonyControlError({ reason: afterWrite ? "rejected" : "connection" }),
      });
    const state = yield* read(false);
    if ((yield* settings.getSettings).sonySpeakerAddress !== address) {
      return yield* new SonyControlError({ reason: "configuration" });
    }
    if (action === "refresh") return state;
    if (state.standby) return yield* new SonyControlError({ reason: "unavailable" });
    const level = sonyLevels(state).find(({ up, down }) => action === up || action === down);
    const playback =
      isSonyPlaybackAction(action) && state.playback?.includes(action) ? action : null;
    if (
      !playback &&
      !level &&
      !((action === "mute" || action === "unmute") && state.muted !== null)
    ) {
      return yield* new SonyControlError({ reason: "unavailable" });
    }
    yield* Effect.tryPromise({
      try: async (signal) => {
        if (playback) {
          await client.playback(playback, { signal });
          return;
        }
        if (!level) {
          await client.setMute(action === "mute", { signal });
          return;
        }
        const next = level.value + (action === level.up ? 1 : -1);
        switch (level.channel) {
          case "subwoofer":
            await client.setSubwooferLevel(next, { signal });
            break;
          case "rear":
            await client.setRearLevel(next, { signal });
            break;
          case "volume":
            await client.setVolume(next, { signal });
            break;
        }
      },
      catch: () => new SonyControlError({ reason: "rejected" }),
    });
    if ((yield* settings.getSettings).sonySpeakerAddress !== address) {
      return yield* new SonyControlError({ reason: "configuration" });
    }
    return yield* read(true);
  });
  return SonyHomeTheater.of({ setup, control });
});

export const layer = Layer.effect(SonyHomeTheater, make);
