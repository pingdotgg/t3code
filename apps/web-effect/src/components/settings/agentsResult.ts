import * as Command from "effect/ui/Command";

import {
  settingsAgentsErrorText,
  type SettingsAgentsError,
} from "../../services/SettingsAgentsApi.ts";

/**
 * Maps an Agents write to the message its page reports it with: `null` on success, else the
 * failure's text. The Command keeps its typed error; only the page turns it into copy.
 */
export const agentsResult = <M>(toMessage: (error: string | null) => M) =>
  Command.match({
    onSuccess: () => toMessage(null),
    onFailure: (error: SettingsAgentsError) => toMessage(settingsAgentsErrorText(error)),
  });
