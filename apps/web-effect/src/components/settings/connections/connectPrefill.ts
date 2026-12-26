import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/ui/Command";
import * as Router from "effect/ui/Router";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AppRoute } from "../../../routes.ts";

/** A machine to pair with: Add environment opens in "Connect to {label}" mode for it. */
export const ConnectPrefill = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Where the machine answers, when known; prefills Host. */
  host: Schema.NullOr(Schema.String),
});
export type ConnectPrefill = typeof ConnectPrefill.Type;

/**
 * The Environments page with Add environment open in "Connect to {label}" mode, as apps/web's
 * addEnvironmentPrefillAtom then `/settings/connections`. For a view that cannot pair in one step,
 * such as a linked thread on a machine this app has not added.
 */
export const connectEnvironmentHref = (prefill: ConnectPrefill): string =>
  AppRoute.print(connectEnvironmentRoute(prefill));

/** The route `connectEnvironmentHref` prints, for a view that navigates there. */
export const connectEnvironmentRoute = (prefill: ConnectPrefill) =>
  AppRoute.SettingsSection({
    params: { section: "connections" },
    search: {
      connect: prefill.environmentId,
      label: prefill.label,
      ...(prefill.host === null ? {} : { host: prefill.host }),
    },
  });

/** The prefill a route carries, or null. */
export const connectPrefillOf = (route: AppRoute): ConnectPrefill | null =>
  route._tag === "SettingsSection" &&
  route.params.section === "connections" &&
  route.search.connect !== undefined &&
  route.search.connect !== ""
    ? {
        environmentId: EnvironmentId.make(route.search.connect),
        label: route.search.label ?? route.search.connect,
        host: route.search.host ?? null,
      }
    : null;

/** The prefill in the current URL, read once as the Environments page opens. */
export class ReadConnectPrefill extends Command.Service<ReadConnectPrefill>()(
  "settings/connections/ReadConnectPrefill",
  {
    success: Schema.NullOr(
      Schema.Struct({ prefill: ConnectPrefill, project: Schema.NullOr(Schema.String) }),
    ),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const router = yield* Router.Router;
      return () =>
        Router.currentRoute(AppRoute).pipe(
          Effect.map((route) => {
            const prefill = connectPrefillOf(route);
            return prefill === null || route._tag !== "SettingsSection"
              ? null
              : { prefill, project: route.search.project ?? null };
          }),
          Effect.provideService(Router.Router, router),
        );
    }),
  );
}

/** Drops the prefill from the URL once read, so going back or reloading does not reopen it. */
export const clearConnectPrefill = (project: string | null) =>
  Router.replace(
    AppRoute,
    AppRoute.SettingsSection({
      params: { section: "connections" },
      search: project === null ? {} : { project },
    }),
  ).pipe(Command.asNoop);
