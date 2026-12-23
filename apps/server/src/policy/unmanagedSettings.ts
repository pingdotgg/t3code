import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";

/**
 * How a policy's `settings` shape the server's settings. Policy values are never written to
 * the user's settings file: defaults fill keys the file leaves out, and locks are laid over the
 * result on every read, so removing the policy brings the user's own settings back.
 */
export interface ManagedSettings {
  /** Fill policy defaults into a parsed settings file before it is decoded. */
  readonly withDefaults: (persisted: unknown) => unknown;
  /** Built-in defaults with the policy's defaults applied; the settings file omits values equal to these. */
  readonly defaults: ServerSettings;
  /**
   * Lay locked values over settings, including inside each project's overrides, and lower
   * default runtime modes above the policy's ceiling to it.
   */
  readonly applyLocks: (settings: ServerSettings) => ServerSettings;
  /**
   * Vet a write from `current` to `next`. It is refused when it tries to move a locked path off
   * its locked value, whether set in `patch` or changed by another route such as a legacy patch
   * key. An allowed write keeps the user's stored values at locked paths, so a client re-sending
   * the locked value does not overwrite what applies once the policy is gone.
   */
  readonly vetWrite: (
    current: ServerSettings,
    next: ServerSettings,
    patch: unknown,
  ) =>
    | { readonly _tag: "Allowed"; readonly settings: ServerSettings }
    | { readonly _tag: "Locked"; readonly path: string };
  readonly lockedPaths: ReadonlyArray<string>;
  /**
   * Put back into a stripped settings file the values `stored`, the file before this write, held
   * at or under paths the policy defaults: equal to the policy's default, they are still the
   * user's choice. A key `isAtomic` names comes back whole or not at all. Undefined without
   * policy defaults, so writers can skip reading the file.
   */
  readonly keepStored:
    | ((
        stripped: unknown,
        settings: ServerSettings,
        stored: unknown,
        isAtomic: (key: string) => boolean,
      ) => unknown)
    | undefined;
}

export const unmanagedSettings: ManagedSettings = {
  keepStored: undefined,
  withDefaults: (persisted) => persisted,
  defaults: DEFAULT_SERVER_SETTINGS,
  applyLocks: (settings) => settings,
  vetWrite: (_current, next) => ({ _tag: "Allowed", settings: next }),
  lockedPaths: [],
};
