import { SERVER_SETTINGS_DEFAULTS_DIGEST } from "@t3tools/contracts/settings";
import { type ServerUpsertKeybindingResult } from "@t3tools/contracts/server";
import {
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";

/** A settings write's reply leaves out defaults; decoding fills them back in, as apps/web asks. */
export const sparseSettingsReply = {
  sparseResult: true,
  settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
} as const;

/** A keybinding write's reply carries only the rules that differ from the defaults. */
export const keybindingOverridesReply = {
  overridesOnly: true,
  keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
} as const;

/** The keybindings a write's reply leaves in effect, with an overrides-only reply over the defaults. */
export const keybindingsOfReply = (result: ServerUpsertKeybindingResult) =>
  result.overridesOnly === true
    ? mergeWithDefaultKeybindings(result.keybindings)
    : result.keybindings;
