import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Console from "effect/Console";
import * as Command from "effect/cli/Command";
import type { UiPluginSelection } from "@t3tools/plugin-api/ui-release";
import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";
import { draftActionRelease } from "@t3tools/plugin-draft-action/release";

export const packagedComposerSelection = (): UiPluginSelection => ({
  format: 1,
  selectedReplacement: "t3/composer-layout/compact",
  plugins: [
    { enabled: true, release: composerLayoutRelease() },
    { enabled: true, release: draftActionRelease() },
  ],
});

const command = Command.make("composer-plugin-smoke-selection", {}, () =>
  Console.log(JSON.stringify(packagedComposerSelection())),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
