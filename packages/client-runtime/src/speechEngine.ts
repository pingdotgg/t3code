import type { EnvironmentSpeechStatus, SpeechModelUnloadTimeout } from "@t3tools/contracts/speech";
import { type M, msg, type Msg } from "gt-i18n";

export const SPEECH_UNLOAD_LABELS: Record<SpeechModelUnloadTimeout, string | Msg> = {
  never: msg({ context: "unload the speech model" })`Never`,
  immediately: msg("Immediately"),
  min_2: msg("After 2 minutes"),
  min_5: msg("After 5 minutes"),
  min_10: msg("After 10 minutes"),
  min_15: msg("After 15 minutes"),
  hour_1: msg("After 1 hour"),
};
export const SPEECH_UNLOAD_TIMEOUTS = Object.keys(
  SPEECH_UNLOAD_LABELS,
) as SpeechModelUnloadTimeout[];

type Hardware = Pick<
  Extract<EnvironmentSpeechStatus, { supported: true }>,
  "acceleration" | "gpuDevices"
>;

/** What an environment can transcribe on, and the name of what it uses now. */
export function speechHardware({ acceleration, gpuDevices }: Hardware, resolve: M) {
  const choices = [
    { value: "auto", label: resolve(msg("Auto")) },
    { value: "cpu", label: resolve(msg("CPU")) },
    ...gpuDevices.map(({ id, name }) => ({ value: `gpu:${id}`, label: name })),
  ];
  return {
    choices,
    label:
      choices.find(({ value }) => value === acceleration)?.label ?? resolve(msg("Selected GPU")),
  };
}
