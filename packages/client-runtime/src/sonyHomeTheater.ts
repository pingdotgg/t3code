import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isSonySpeakerAddress,
  sonyLevels,
  type SonyAction,
  type SonyAudioState,
} from "@t3tools/contracts/sonyHomeTheater";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { atomCommandFailureMessage, runAtomCommand } from "./state/runtime.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";

type Server = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  "controlSony" | "updateSettings"
>;
interface PanelState {
  address: string | null;
  audio: SonyAudioState | null;
  error: string | null;
  busy: boolean;
}

const idle = { address: null, audio: null, error: null, busy: false };
export const sonyPanelAtom = Atom.family((_id: EnvironmentId | null) =>
  Atom.make<PanelState>(idle),
);

const channels = {
  subwoofer: msg("Subwoofer"),
  rear: msg("Rear speakers"),
  volume: msg("Volume"),
};

export function sonyPanel(
  registry: AtomRegistry.AtomRegistry,
  server: Server,
  environmentId: EnvironmentId,
  address: string | null,
  current: PanelState,
  m: M,
) {
  const atom = sonyPanelAtom(environmentId);
  const { audio, error, busy } = current.address === address ? current : idle;
  const begin = () => {
    if (registry.get(atom).busy || !registry.get(server.controlSony.permissionAtom(environmentId)))
      return false;
    registry.set(atom, { address, audio, error: null, busy: true });
    return true;
  };
  async function configure(value: string | null) {
    const next = value?.trim() ?? null;
    if ((next !== null && !isSonySpeakerAddress(next)) || !begin()) return;
    const result = await runAtomCommand(
      registry,
      server.updateSettings,
      {
        environmentId,
        input: { patch: { sonySpeakerAddress: next } },
      },
      { reportFailure: false },
    );
    registry.set(
      atom,
      result._tag === "Success"
        ? idle
        : { address, audio, busy: false, error: atomCommandFailureMessage(result, m) },
    );
  }
  async function run(action: SonyAction | null) {
    if (!action || !address || !begin()) return;
    const result = await runAtomCommand(
      registry,
      server.controlSony,
      {
        environmentId,
        input: { expectedAddress: address, action },
      },
      { reportFailure: false },
    );
    registry.set(
      atom,
      result._tag === "Success"
        ? { address, audio: result.value, busy: false, error: null }
        : { address, audio: null, busy: false, error: atomCommandFailureMessage(result, m) },
    );
  }
  const levels = audio
    ? sonyLevels(audio).map(({ channel, ...level }) => ({
        ...level,
        channel,
        label: m(channels[channel]),
        decrease: m(msg`Decrease ${{ channel: m(channels[channel]) }}`),
        increase: m(msg`Increase ${{ channel: m(channels[channel]) }}`),
      }))
    : [];
  const mute =
    audio && !audio.standby && audio.muted !== null
      ? audio.muted
        ? ({ action: "unmute", label: m(msg("Unmute")) } as const)
        : ({ action: "mute", label: m(msg("Mute")) } as const)
      : null;
  return {
    title: m(msg("Sony home theater")),
    hint: m(
      msg(
        "Use the speaker’s private IPv4 address. This environment connects over unencrypted HTTP on port 10000. Only use a trusted network.",
      ),
    ),
    field: m(msg("Speaker IPv4 address")),
    invalid: m(msg("Enter a private IPv4 address, such as 192.168.1.50.")),
    enable: m(msg("Enable")),
    disable: m(msg("Disable")),
    refresh: m(msg("Refresh")),
    status: audio?.standby ? m(msg("Standby")) : null,
    levels,
    mute,
    error,
    busy,
    configure,
    run,
  };
}
