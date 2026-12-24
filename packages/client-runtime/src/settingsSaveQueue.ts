import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";

const OWN_ECHO_LIMIT = 8;

/**
 * Some settings are saved whole, built from this client's copy, and that copy hears about a save
 * only when the server pushes it back. So saves to one environment run one at a time, each planned
 * as it starts from the newest settings this client holds: the previous save's response, unless an
 * independently changed copy has arrived.
 */
export function createSettingsSaveQueue(
  readSettings: (environmentId: EnvironmentId) => ServerSettings | null,
) {
  const queues = new Map<EnvironmentId, Promise<unknown>>();
  const responses = new Map<
    EnvironmentId,
    {
      readonly settings: ServerSettings;
      readonly copy: ServerSettings;
      readonly saved: readonly ServerSettings[];
    }
  >();
  return <Result extends { readonly _tag: string; readonly value?: ServerSettings }>(
    environmentId: EnvironmentId,
    /** Null settings are not loaded. */
    plan: (settings: ServerSettings | null) => ServerSettingsPatch,
    persist: (patch: ServerSettingsPatch) => Promise<Result>,
  ): Promise<Result> => {
    const save = (queues.get(environmentId) ?? Promise.resolve()).then(async () => {
      const copy = readSettings(environmentId);
      const response = responses.get(environmentId);
      // A copy equal to one of our earlier responses is a delayed echo, older than the latest.
      // Echoes arrive in order, so a seen echo and the responses before it cannot arrive again.
      const sinceEcho = (saved: readonly ServerSettings[], settings: ServerSettings) => {
        const index = saved.findIndex((entry) => Equal.equals(entry, settings));
        return index === -1 ? null : saved.slice(index + 1);
      };
      const echoed =
        copy === null || !response || response.copy === copy
          ? null
          : sinceEcho(response.saved, copy);
      const continues =
        copy !== null && response !== undefined && (response.copy === copy || echoed !== null);
      const settings = continues ? response.settings : copy;
      const result = await persist(plan(settings));
      const savedCopy = readSettings(environmentId);
      if (result._tag === "Success" && result.value !== undefined && savedCopy !== null) {
        // A changed copy may be a newer remote push or the delayed echo of our previous save.
        const history = [...(continues ? (echoed ?? response.saved) : []), result.value];
        const savedEcho = savedCopy === copy ? history : sinceEcho(history, savedCopy);
        if (savedEcho !== null || Equal.equals(savedCopy, settings)) {
          responses.set(environmentId, {
            settings: result.value,
            copy: savedCopy,
            saved: (savedEcho ?? history).slice(-OWN_ECHO_LIMIT),
          });
        } else {
          responses.delete(environmentId);
        }
      }
      return result;
    });
    queues.set(
      environmentId,
      save.catch(() => undefined),
    );
    return save;
  };
}
