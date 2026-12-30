import * as Schema from "effect/Schema";

// The environment may only contact a private LAN address on Sony's default port.
export const SonySpeakerAddress = Schema.String.check(
  Schema.makeFilter((value) => {
    const parts = value.split(".");
    if (
      parts.length !== 4 ||
      parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)
    )
      return false;
    const [first, second] = parts.map(Number);
    return (
      first === 10 ||
      (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }),
);
export const isSonySpeakerAddress = Schema.is(SonySpeakerAddress);

export const SonyDevices = Schema.Array(
  Schema.Struct({
    address: SonySpeakerAddress,
    name: Schema.NonEmptyString.check(Schema.isMaxLength(64)),
  }),
).check(Schema.isMaxLength(16));
export type SonyDevices = typeof SonyDevices.Type;
export const SonySetupInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("discover"),
    expectedAddress: Schema.NullOr(SonySpeakerAddress),
  }),
  Schema.Struct({
    action: Schema.Literal("configure"),
    expectedAddress: Schema.NullOr(SonySpeakerAddress),
    address: Schema.NullOr(SonySpeakerAddress),
  }),
]);
export type SonySetupInput = typeof SonySetupInput.Type;

const playbackActions = ["previous", "play", "pause", "next"] as const;
export const SonyPlaybackAction = Schema.Literals(playbackActions);
export const isSonyPlaybackAction = Schema.is(SonyPlaybackAction);
export const SonyAction = Schema.Literals([
  ...playbackActions,
  "refresh",
  "subwooferDown",
  "subwooferUp",
  "rearDown",
  "rearUp",
  "volumeDown",
  "volumeUp",
  "mute",
  "unmute",
]);
export type SonyAction = typeof SonyAction.Type;
export const SonyControlInput = Schema.Struct({
  expectedAddress: SonySpeakerAddress,
  action: SonyAction,
});
export type SonyControlInput = typeof SonyControlInput.Type;

const Level = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 12 }));
const Volume = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
export const SonyAudioState = Schema.Struct({
  standby: Schema.Boolean,
  track: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(160)))),
  playback: Schema.optionalKey(Schema.Array(SonyPlaybackAction).check(Schema.isMaxLength(4))),
  subwoofer: Schema.NullOr(Level),
  rear: Schema.NullOr(Level),
  volume: Schema.NullOr(Volume),
  minVolume: Volume,
  maxVolume: Volume,
  muted: Schema.NullOr(Schema.Boolean),
});
export type SonyAudioState = typeof SonyAudioState.Type;

export class SonyControlError extends Schema.TaggedError<SonyControlError>()("SonyControlError", {
  reason: Schema.Literals(["configuration", "unavailable", "connection", "rejected"]),
}) {
  override get message() {
    switch (this.reason) {
      case "configuration":
        return "Sony home theater control is disabled or the speaker address changed.";
      case "unavailable":
        return "This control is unavailable on the current input or at its limit.";
      case "connection":
        return "Could not read the Sony speaker. Check the address and network control settings.";
      case "rejected":
        return "Could not confirm the change. Refresh the speaker before trying again.";
    }
  }
}

export function sonyLevels(state: SonyAudioState) {
  if (state.standby) return [];
  const ranges = [
    ["subwoofer", state.subwoofer, 0, 12],
    ["rear", state.rear, 0, 12],
    ["volume", state.volume, state.minVolume, state.maxVolume],
  ] as const;
  return ranges.flatMap(([channel, value, min, max]) =>
    value === null || value < min || value > max
      ? []
      : [
          {
            channel,
            value,
            down: value > min ? (`${channel}Down` as const) : null,
            up: value < max ? (`${channel}Up` as const) : null,
          },
        ],
  );
}
