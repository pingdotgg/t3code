import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Query from "effect/ui/Query";

import { watchedValue } from "../lib/watchedValue.ts";

// apps/web FontFamilyPicker's font enumeration: the installed families, once the browser grants
// local-fonts access. Asking prompts, so it waits for a press on a font field; a desktop app or a
// browser that already granted it lists them at once.

export const InstalledFonts = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unknown") }),
  Schema.Struct({ status: Schema.Literal("granted"), families: Schema.Array(Schema.String) }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
]);
export type InstalledFonts = typeof InstalledFonts.Type;

type LocalFontsWindow = Window & {
  readonly queryLocalFonts?: () => Promise<ReadonlyArray<{ readonly family: string }>>;
};

const localFonts = (): LocalFontsWindow | null =>
  typeof window !== "undefined" &&
  typeof (window as LocalFontsWindow).queryLocalFonts === "function"
    ? window
    : null;

// The DOM typings do not list "local-fonts" yet; browsers without it reject the query.
const isPermissionName = (name: string): name is PermissionName => name.length > 0;

const FontEnumeration = Context.Reference("settings/FontEnumeration", {
  defaultValue: () =>
    watchedValue<InstalledFonts>(
      localFonts() === null ? { status: "unavailable" } : { status: "unknown" },
    ),
});

const discover = Effect.gen(function* () {
  const state = yield* FontEnumeration;
  const host = localFonts();
  if (host === null || state.get().status !== "unknown") return;
  const query = host.queryLocalFonts;
  if (query === undefined) return;
  // A refused prompt rejects; it lists nothing, as a denial that returns no fonts does.
  const fonts = yield* Effect.tryPromise({
    try: () => query.call(host),
    catch: () => "refused",
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<{ readonly family: string }> => []));
  const families = [...new Set(fonts.map((font) => font.family))]
    // Dot-prefixed macOS UI faces often refuse to render in web content.
    .filter((family) => !family.startsWith("."))
    .toSorted((left, right) => left.localeCompare(right));
  // Denied access can return an empty list instead of throwing.
  state.set(families.length === 0 ? { status: "unavailable" } : { status: "granted", families });
});

/** Asks for the installed families; run it from a press, which the permission prompt needs. */
export class DiscoverInstalledFonts extends Command.Service<DiscoverInstalledFonts>()(
  "settings/DiscoverInstalledFonts",
  { args: {}, success: Schema.Void },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => discover));
}

/** The installed families as the browser grants them; lists them at once where already granted. */
export class LiveInstalledFonts extends Query.StreamService<LiveInstalledFonts>()(
  "settings/LiveInstalledFonts",
  { args: {}, success: InstalledFonts },
) {
  static readonly layer = this.toLayer(
    Effect.map(FontEnumeration, (state) => () => {
      const probe = Effect.gen(function* () {
        const permissions = typeof navigator === "undefined" ? undefined : navigator.permissions;
        if (state.get().status !== "unknown" || typeof permissions?.query !== "function") return;
        const name = "local-fonts";
        if (!isPermissionName(name)) return;
        const status = yield* Effect.tryPromise({
          try: () => permissions.query({ name }),
          catch: () => "unsupported",
        }).pipe(Effect.option);
        if (status._tag === "Some" && status.value.state === "granted") yield* discover;
      }).pipe(Effect.provideService(FontEnumeration, state));
      return Stream.merge(state.changes, Stream.fromEffect(probe).pipe(Stream.drain));
    }),
  );
}
