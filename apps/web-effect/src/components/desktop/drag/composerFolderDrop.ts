import * as Command from "effect/ui/Command";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { messagesFor } from "../../../i18n/messages.ts";
import { DesktopBridgeRef } from "../../../lib/desktop.ts";
import * as Environments from "../../../services/Environments.ts";
import { droppedPath, splitDroppedFolders } from "./folderDrop.ts";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const isLoopbackAddress = (address: string | null) => {
  if (address === null) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(address).hostname);
  } catch {
    return false;
  }
};

/**
 * apps/web's folderDropTarget: a folder path from this computer means something only to a server
 * running on it. The primary is this computer's unless the local environment is off; a saved
 * loopback connection shares its disk. A primary running in WSL takes a converted path.
 */
export const folderDropTarget = Effect.fn("ComposerFolderDrop.target")(function* (
  environments: Environments.Environments["Service"],
  environmentId: EnvironmentId,
  /**
   * False where a path would replace an upload that works: a saved loopback address can be a
   * forward to another machine, which does not share this disk.
   */
  trustSavedLoopback = true,
) {
  const primaryId = yield* environments.primaryId;
  const desktopBridge = yield* DesktopBridgeRef;
  const localEnabled = desktopBridge?.getLocalEnvironmentEnabled() !== false;
  if (localEnabled && environmentId === primaryId) {
    const runsInWsl =
      desktopBridge
        ?.getLocalEnvironmentBootstraps()
        .some(
          (bootstrap) =>
            bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID &&
            typeof bootstrap.runningDistro === "string",
        ) === true;
    return runsInWsl ? { wslBackendId: PRIMARY_LOCAL_ENVIRONMENT_ID } : ("local" as const);
  }
  if (desktopBridge === undefined) return "remote" as const;
  const entries = yield* Stream.runHead(environments.entries);
  const entry = Option.getOrElse(entries, () => []).find(
    (candidate) => candidate.environmentId === environmentId,
  );
  return trustSavedLoopback && entry !== undefined && isLoopbackAddress(entry.address)
    ? ("local" as const)
    : "remote";
});

/**
 * Splits a composer drop into files to attach and folder mentions, as apps/web's composer:
 * a folder goes into the prompt as `@path` when the server can read it.
 */
export class ResolveComposerDrop extends Command.Service<ResolveComposerDrop>()(
  "composer/ResolveComposerDrop",
  {
    args: {
      files: Schema.Array(Schema.instanceOf(File)),
      environmentId: EnvironmentId,
      locale: Schema.String,
    },
    success: Schema.Struct({
      files: Schema.Array(Schema.instanceOf(File)),
      mentions: Schema.Array(Schema.String),
      errors: Schema.Array(Schema.String),
    }),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Optional, so a composer without the environment registry still builds; drops stay remote.
      const environments = yield* Effect.serviceOption(Environments.Environments);
      return ({ files, environmentId, locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const split = yield* splitDroppedFolders(files);
          if (split.folders.length === 0) return { files: split.files, mentions: [], errors: [] };
          const target = Option.isNone(environments)
            ? ("remote" as const)
            : yield* folderDropTarget(environments.value, environmentId);
          if (target === "remote") {
            return {
              files: split.files,
              mentions: [],
              errors: [
                m(msg("Folders can only be referenced on a server running on this computer")),
              ],
            };
          }
          const mentions: Array<string> = [];
          const errors: Array<string> = [];
          for (const folder of split.folders) {
            const local = yield* droppedPath(folder);
            const bridge = yield* DesktopBridgeRef;
            const path =
              local === null || target === "local" || bridge === undefined
                ? local
                : yield* Effect.tryPromise({
                    try: () => bridge.toLocalBackendPath(target.wslBackendId, local),
                    catch: () => null,
                  }).pipe(Effect.orElseSucceed(() => null));
            if (path === null) {
              errors.push(
                `${m(msg`Couldn't get the path of "${{ name: folder.name }}"`)} ${m(
                  msg("Type the folder path with @ instead."),
                )}`,
              );
              continue;
            }
            mentions.push(serializeComposerFileLink(path));
          }
          return { files: split.files, mentions, errors };
        });
    }),
  );
}
