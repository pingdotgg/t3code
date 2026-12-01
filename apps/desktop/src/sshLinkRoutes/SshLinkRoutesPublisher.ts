import type { SshLinkRoutesState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { SSH_LINK_ROUTES_STATE_CHANNEL } from "./ipc.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const routes = yield* SshLinkRoutes.SshLinkRoutes;
    const windows = yield* ElectronWindow.ElectronWindow;

    const publish = Effect.fn("SshLinkRoutesPublisher.publish")(function* (
      state: SshLinkRoutesState,
    ) {
      const main = yield* windows.main;
      if (Option.isNone(main)) return;
      // A window torn down mid-send throws; one lost push must not end the stream.
      yield* Effect.sync(() =>
        main.value.webContents.send(SSH_LINK_ROUTES_STATE_CHANNEL, state),
      ).pipe(
        Effect.catchDefect((cause) =>
          Effect.logWarning("Failed to push SSH link route state to the main window", { cause }),
        ),
      );
    });

    yield* routes.changes.pipe(Stream.runForEach(publish), Effect.forkScoped);
  }),
);
