import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isSonySpeakerAddress,
  sonyLevels,
  type SonyAction,
  type SonyAudioState,
  type SonyDevices,
  type SonySetupInput,
} from "@t3tools/contracts/sonyHomeTheater";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { atomCommandFailureMessage, runAtomCommand } from "./state/runtime.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";

type Server = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  "controlSony" | "setupSony" | "settingsValueAtom"
>;
interface PanelState {
  address: string | null;
  audio: SonyAudioState | null;
  error: string | null;
  busy: boolean;
  devices: SonyDevices | null;
}

const idle = { devices: null, address: null, audio: null, error: null, busy: false };
export const sonyPanelAtom = Atom.family((_id: EnvironmentId | null) =>
  Atom.make<PanelState>(idle),
);

const playbackLabels = {
  previous: msg("Previous track"),
  play: msg("Play"),
  pause: msg("Pause"),
  next: msg("Next track"),
};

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
  const state = current.address === address ? current : idle;
  const { audio, error, busy, devices } = state;
  const configured = () =>
    registry.get(server.settingsValueAtom(environmentId))?.sonySpeakerAddress;
  const allowed = () => registry.get(server.controlSony.permissionAtom(environmentId));
  const canSetup = () => registry.get(server.setupSony.permissionAtom(environmentId));

  function begin() {
    if (registry.get(atom) !== current || busy || configured() !== address || !allowed()) return;
    const pending = { ...state, address, error: null, busy: true };
    registry.set(atom, pending);
    return pending;
  }

  async function control(action: SonyAction, target: string, pending: PanelState) {
    const result = await runAtomCommand(
      registry,
      server.controlSony,
      { environmentId, input: { expectedAddress: target, action } },
      { reportFailure: false },
    );
    if (registry.get(atom) !== pending) return;
    const base = { ...pending, address: target, busy: false };
    registry.set(
      atom,
      !allowed()
        ? idle
        : result._tag === "Success"
          ? { ...base, audio: result.value }
          : { ...base, audio: null, error: atomCommandFailureMessage(result, m) },
    );
  }

  function run(action: SonyAction | null) {
    if (!action || !address) return;
    const pending = begin();
    if (pending) return control(action, address, pending);
  }

  async function setup(input: SonySetupInput, onConfigured?: () => void) {
    if (!canSetup()) return;
    const pending = begin();
    if (!pending) return;
    const result = await runAtomCommand(
      registry,
      server.setupSony,
      { environmentId, input },
      { reportFailure: false },
    );
    if (registry.get(atom) !== pending) return;
    if (!canSetup() || !allowed()) {
      registry.set(atom, idle);
      return;
    }
    if (result._tag !== "Success") {
      registry.set(atom, { ...state, address, error: atomCommandFailureMessage(result, m) });
      return;
    }
    if (input.action === "discover") {
      registry.set(
        atom,
        configured() === address ? { ...state, address, devices: result.value, error: null } : idle,
      );
      return;
    }
    const next = input.address;
    // The settings subscription may publish before or after the write acknowledgement.
    if (configured() !== address && configured() !== next) {
      registry.set(atom, idle);
      return;
    }
    onConfigured?.();
    if (next) {
      const refreshing = { ...idle, address: next, busy: true };
      registry.set(atom, refreshing);
      await control("refresh", next, refreshing);
    } else {
      registry.set(atom, idle);
    }
  }

  function configure(value: string | null, onConfigured?: () => void) {
    const next = value?.trim() ?? null;
    if (next !== null && !isSonySpeakerAddress(next)) return;
    return setup({ action: "configure", expectedAddress: address, address: next }, onConfigured);
  }
  const playback = (audio?.playback ?? []).map((action) => ({
    action,
    label: m(playbackLabels[action]),
  }));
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
    status: audio?.standby ? m(msg("Standby")) : (audio?.track ?? null),
    playback,
    find: m(msg("Find speakers")),
    empty: devices?.length === 0 ? m(msg("No speakers found")) : null,
    devices: devices ?? [],
    discover: () => setup({ action: "discover", expectedAddress: address }),
    levels,
    mute,
    error,
    busy,
    configure,
    run,
  };
}
