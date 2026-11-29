import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

type Renderer = Pick<Electron.WebContents, "on" | "removeListener" | "isDestroyed">;

type Claim = {
  readonly finish: (retain: boolean) => Effect.Effect<void>;
  saving: boolean;
};

const documents = new WeakMap<Renderer, Map<string, Claim>>();

export function watchDocument(renderer: Renderer) {
  const existing = documents.get(renderer);
  if (existing !== undefined) return existing;
  const claims = new Map<string, Claim>();
  if (renderer.isDestroyed()) return claims;
  documents.set(renderer, claims);

  const abandon = () => {
    documents.delete(renderer);
    renderer.removeListener("did-start-navigation", onNavigation);
    renderer.removeListener("render-process-gone", abandon);
    renderer.removeListener("destroyed", abandon);
    for (const [token, claim] of claims) {
      if (!claim.saving) {
        claims.delete(token);
        Effect.runFork(claim.finish(false));
      }
    }
  };
  const onNavigation = (
    event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => {
    if (event.isMainFrame && !event.isSameDocument) abandon();
  };
  renderer.on("did-start-navigation", onNavigation);
  renderer.on("render-process-gone", abandon);
  renderer.on("destroyed", abandon);
  return claims;
}

export const track = Effect.fn("desktop.sshOnboarding.track")(function* (
  renderer: Renderer,
  document: ReturnType<typeof watchDocument>,
  token: string,
  finish: Claim["finish"],
) {
  if (documents.get(renderer) !== document) {
    yield* finish(false);
    return;
  }
  document.set(token, { finish, saving: false });
});

export const finish = Effect.fn("desktop.sshOnboarding.finish")(function* (
  renderer: Renderer,
  token: string,
) {
  const document = documents.get(renderer);
  const claim = document?.get(token);
  if (claim === undefined || claim.saving) return;
  document?.delete(token);
  yield* claim.finish(false);
});

export const save = Effect.fn("desktop.sshOnboarding.save")(function* <E, R>(
  renderer: Renderer,
  token: string,
  write: Effect.Effect<boolean, E, R>,
) {
  const document = documents.get(renderer);
  const claim = document?.get(token);
  if (claim === undefined || claim.saving) return false;
  // A detached document cannot tell whether its write reached disk.
  claim.saving = true;
  return yield* write.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        document?.delete(token);
        yield* claim.finish(Exit.isSuccess(exit) && exit.value);
      }),
    ),
    Effect.uninterruptible,
  );
});
