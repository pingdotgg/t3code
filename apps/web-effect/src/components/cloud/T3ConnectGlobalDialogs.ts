import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { ConnectOnboardingDialog } from "./ConnectOnboardingDialog.ts";
import { RelayClientInstallDialog } from "./RelayClientInstallDialog.ts";

/**
 * The app-wide T3 Connect dialogs apps/web mounts at its root: the relay client install prompt
 * linking raises, and the setup wizard after a fresh sign-in. Nothing when the build has no
 * T3 Connect.
 */
export const T3ConnectGlobalDialogs = Html.component({
  name: "T3ConnectGlobalDialogs",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    hasCloudPublicConfig()
      ? h.div
          .class("contents")
          .children(
            RelayClientInstallDialog(h, { props: {} }),
            ConnectOnboardingDialog(h, { props: {} }),
          )
      : h.div.class("hidden"),
});
