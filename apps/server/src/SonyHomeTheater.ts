import type { ServerSettingsError } from "@t3tools/contracts/settings";
import {
  isSonySpeakerAddress,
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
    readonly control: (
      input: SonyControlInput,
    ) => Effect.Effect<SonyAudioState, SonyControlError | ServerSettingsError>;
  }
>()("t3/SonyHomeTheater") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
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
          const { powerState, subwoofer, rear, volume, minVolume, maxVolume, muted } =
            await client.read({ includePlayback: false, signal });
          return {
            standby: powerState === "standby",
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
    if (action === "refresh") return state;
    if (state.standby) return yield* new SonyControlError({ reason: "unavailable" });
    if ((yield* settings.getSettings).sonySpeakerAddress !== address) {
      return yield* new SonyControlError({ reason: "configuration" });
    }
    const level = sonyLevels(state).find(({ up, down }) => action === up || action === down);
    if (!level && !((action === "mute" || action === "unmute") && state.muted !== null)) {
      return yield* new SonyControlError({ reason: "unavailable" });
    }
    yield* Effect.tryPromise({
      try: async (signal) => {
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
    return yield* read(true);
  });
  return SonyHomeTheater.of({ control });
});

export const layer = Layer.effect(SonyHomeTheater, make);
