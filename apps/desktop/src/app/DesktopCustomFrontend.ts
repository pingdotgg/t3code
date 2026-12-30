import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { openDevFrontend, type ProxySource } from "../electron/FrontendServer.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

type Selection = DesktopAppSettings.CustomFrontend;
type FrontendInput = { readonly server: string } | { readonly directory: string };
export type CustomFrontendSource = Required<ProxySource> | { readonly assetDirectory: string };

export class DesktopCustomFrontend extends Context.Service<
  DesktopCustomFrontend,
  {
    readonly current: () => CustomFrontendSource | undefined;
    /** The protocol brackets each request, so a reconnect knows whether the page is whole. */
    readonly request: () => (response: "document" | "failed") => Effect.Effect<void>;
    readonly start: Effect.Effect<void>;
    readonly choose: (
      input: FrontendInput,
      approve: (candidate: Selection) => Effect.Effect<boolean>,
    ) => Effect.Effect<string | undefined>;
    readonly restore: Effect.Effect<void>;
    readonly onChange: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/app/DesktopCustomFrontend") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* DesktopAppSettings.DesktopAppSettings;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const window = yield* DesktopWindow.DesktopWindow;
  const reload = window.runMainContentsCommand("forceReload");
  const watcher = yield* FiberHandle.make<void>();
  const switches = yield* Semaphore.make(1);
  const listeners = new Set<() => void>();
  let current: CustomFrontendSource | undefined;
  // Requests can outlive a reconnect, so each event takes the next number: a failure
  // counts only for the open document, and at once if the watch is already back.
  let clock = 0;
  let loadedAt = 0;
  let failedAt = 0;
  let reconnectedAt = 0;
  const instance = (source: CustomFrontendSource) =>
    "identity" in source ? source.identity.instance : undefined;

  const notify = Effect.sync(() => {
    for (const listener of listeners) listener();
  });
  const onChange = (listener: () => void) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid);

  const openDirectory = Effect.fn("desktop.customFrontend.openDirectory")(
    function* (directory: string) {
      if (!path.isAbsolute(directory)) return;
      const assetDirectory = yield* fileSystem.realPath(directory);
      const index = path.join(assetDirectory, "index.html");
      // Every build rewrites index.html; reads never touch it. Windows reports NTFS
      // last-access updates as changes, so other files' events alone mean nothing.
      const indexVersion = Effect.gen(function* () {
        const resolved = yield* fileSystem.realPath(index);
        if (!resolved.startsWith(assetDirectory + path.sep)) return undefined;
        const info = yield* fileSystem.stat(resolved);
        if (info.type !== "File") return undefined;
        return `${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`;
      }).pipe(Effect.orElseSucceed(() => undefined));
      let loadedVersion = yield* indexVersion;
      if (loadedVersion === undefined) return;

      // Some builds replace dist itself. Its old watcher follows the old inode.
      const replacements = fileSystem
        .watch(path.dirname(assetDirectory))
        .pipe(Stream.filter((event) => event.path === path.basename(assetDirectory)));
      const changes = fileSystem
        .watch(assetDirectory, { recursive: true })
        .pipe(Stream.catch(() => Stream.empty));
      return {
        source: { assetDirectory },
        selection: { directory: assetDirectory },
        cancel: Effect.void,
        watch: Stream.make(null).pipe(
          Stream.concat(replacements),
          Stream.switchMap((event) =>
            event === null ? changes : Stream.make(event).pipe(Stream.concat(changes)),
          ),
          Stream.debounce("300 millis"),
          Stream.filterEffect(() =>
            indexVersion.pipe(
              Effect.map((version) => {
                if (version === undefined || version === loadedVersion) return false;
                loadedVersion = version;
                return true;
              }),
            ),
          ),
          Stream.runForEach(() => reload),
          Effect.ignore,
          Effect.andThen(Effect.never),
        ),
      };
    },
    Effect.orElseSucceed(() => undefined),
  );

  // Run with the permit held: a switch or reconnect waiting for it may load a document first.
  const recover = (restarted: boolean) =>
    Effect.suspend(() => {
      if (!current || (!restarted && failedAt <= loadedAt)) return Effect.void;
      loadedAt = ++clock;
      return reload;
    });
  const request = () => {
    const started = ++clock;
    return (response: "document" | "failed") =>
      Effect.suspend(() => {
        if (response === "document") loadedAt = ++clock;
        else if (started > loadedAt) {
          failedAt = started;
          // A reconnect still to come sees the failure itself.
          if (started < reconnectedAt) return recover(false).pipe(switches.withPermits(1));
        }
        return Effect.void;
      });
  };

  type Opened = NonNullable<Effect.Success<ReturnType<typeof open>>>;
  // Untraced: both branches are traced operations of their own.
  const open = Effect.fnUntraced(function* (input: FrontendInput | Selection) {
    return "server" in input
      ? yield* openDevFrontend(input)
      : yield* openDirectory(input.directory);
  });

  // A restarted Vite gets a new instance id and fails requests for the old one, so the
  // window reloads. The same instance back after a network drop still serves the open
  // page, which reloads only if it missed a request.
  // Untraced: it lives as long as the frontend; each reconnect gets its own span.
  const follow = Effect.fnUntraced(function* (opened: Opened) {
    let next = opened;
    for (;;) {
      yield* next.watch;
      let reopened: Opened | undefined;
      while (!(reopened = yield* open(next.selection))) yield* Effect.sleep("1 second");
      const restarted = instance(next.source) !== instance(reopened.source);
      next = reopened;
      yield* Effect.sync(() => {
        current = next.source;
        reconnectedAt = ++clock;
      }).pipe(
        Effect.andThen(notify),
        Effect.andThen(recover(restarted)),
        switches.withPermits(1),
        Effect.onInterrupt(() => reopened.cancel),
        Effect.withSpan("desktop.customFrontend.reconnect"),
      );
    }
  });

  const activate = Effect.fn("desktop.customFrontend.activate")(function* (opened: Opened) {
    current = opened.source;
    yield* FiberHandle.run(watcher, follow(opened));
  });

  const start = Effect.gen(function* () {
    const saved = (yield* settings.get).customFrontend;
    if (!saved) return;
    const next = yield* open(saved);
    if (!next) return;
    // A saved directory must still resolve to the path approved by the user.
    if (
      "directory" in saved &&
      "assetDirectory" in next.source &&
      saved.directory !== next.source.assetDirectory
    )
      return;
    yield* activate(next);
    // The window may already have loaded the bundle while the saved server answered.
    yield* reload;
  }).pipe(switches.withPermits(1));

  const choose = Effect.fn("desktop.customFrontend.choose")(
    function* (input: FrontendInput, approve: (candidate: Selection) => Effect.Effect<boolean>) {
      const next = yield* Effect.acquireRelease(
        open(input),
        (candidate) => (candidate && candidate.source !== current ? candidate.cancel : Effect.void),
        { interruptible: true },
      );
      if (!next) {
        return "server" in input
          ? m(
              msg(
                "Enter the root URL of a running T3 Code development server on this device, your LAN or your tailnet.",
              ),
            )
          : m(msg("Enter the full path to a build folder containing index.html."));
      }
      if (!(yield* approve(next.selection))) return;
      return yield* Effect.gen(function* () {
        const saved = yield* settings.setCustomFrontend(next.selection).pipe(Effect.isSuccess);
        if (!saved) return m(msg("Could not save the frontend preference"));
        yield* activate(next);
        yield* notify;
        yield* reload;
      }).pipe(Effect.uninterruptible);
    },
    Effect.scoped,
    switches.withPermits(1),
  );

  const restore = Effect.gen(function* () {
    // Recovery must work even when the settings file has become unwritable.
    if (current) {
      current = undefined;
      yield* FiberHandle.clear(watcher);
      yield* reload;
    }
    const saved = yield* settings.setCustomFrontend(null).pipe(Effect.isSuccess);
    yield* notify;
    if (!saved) {
      yield* dialog
        .showMessageBox({
          type: "warning",
          message: m(msg("Could not save the frontend preference")),
          buttons: [m(msg("OK"))],
        })
        .pipe(Effect.ignore);
    }
  }).pipe(switches.withPermits(1), Effect.withSpan("desktop.customFrontend.restore"));

  return DesktopCustomFrontend.of({
    current: () => current,
    request,
    start,
    choose,
    restore,
    onChange,
  });
});

export const layer = Layer.effect(DesktopCustomFrontend, make);
