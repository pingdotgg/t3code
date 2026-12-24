import type { ScopedMobileSettingsTarget as SharedTarget } from "@t3tools/client-runtime/state/scoped-server-settings";

import type { SettingsTarget } from "./settings-environment-filter";

export {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "@t3tools/client-runtime/state/scoped-server-settings";

export type ScopedMobileSettingsTarget = SharedTarget<SettingsTarget>;
