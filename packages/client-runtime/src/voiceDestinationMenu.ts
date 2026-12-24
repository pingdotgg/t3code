import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { type M, msg } from "gt-i18n";

/** The menu id of this phone itself. */
export const THIS_DEVICE = "";

export interface VoiceDestinationEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly connected: boolean;
  /** What it can transcribe with for this client. */
  readonly local: boolean;
  readonly cloud: boolean;
}

export interface VoiceDestinationItem {
  readonly id: EnvironmentId | typeof THIS_DEVICE;
  readonly title: string;
  /** Null for this phone. */
  readonly machine: EnvironmentMachineKind | null;
  readonly subtitle: string;
  readonly selected: boolean;
  readonly disabled: boolean;
}

/** Where dictation is transcribed, as one row's value and the menu behind it. */
export function voiceDestinationMenu(
  input: {
    /** Where this phone can't transcribe, what it would need. */
    readonly deviceProblem: string | null;
    /** Whether this phone hasn't answered yet, so it can't be picked but isn't ruled out. */
    readonly deviceChecking: boolean;
    readonly selected: EnvironmentId | null;
    readonly environments: ReadonlyArray<VoiceDestinationEnvironment>;
  },
  resolve: M,
): { readonly value: string; readonly items: ReadonlyArray<VoiceDestinationItem> } {
  const { deviceProblem, deviceChecking, selected, environments } = input;
  const thisDevice = resolve(msg("This device"));
  const chosen = environments.find(({ environmentId }) => environmentId === selected);
  return {
    value:
      selected !== null
        ? (chosen?.label ?? resolve(msg("No longer paired")))
        : deviceProblem === null
          ? thisDevice
          : resolve(msg({ context: "a setting that still needs a choice" })`Choose`),
    items: [
      {
        id: THIS_DEVICE,
        title: thisDevice,
        machine: null,
        subtitle:
          deviceProblem ??
          (deviceChecking ? resolve(msg("Checking…")) : resolve(msg("Audio stays on this device"))),
        selected: selected === null && deviceProblem === null,
        disabled: deviceProblem !== null || deviceChecking,
      },
      ...environments.flatMap((environment) => {
        const { environmentId, label, machine, connected, local, cloud } = environment;
        // One that is offline can't be picked, so it only shows while it is the choice.
        if (!connected && environmentId !== selected) return [];
        return [
          {
            id: environmentId,
            title: label,
            machine,
            subtitle: !connected
              ? resolve(msg("Not connected"))
              : local
                ? resolve(msg("Local model"))
                : cloud
                  ? resolve(msg("Cloud provider"))
                  : resolve(msg("Transcription unavailable")),
            selected: environmentId === selected,
            disabled: !local && !cloud,
          },
        ];
      }),
    ],
  };
}
