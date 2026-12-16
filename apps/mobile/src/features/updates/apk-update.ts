import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { getMessages, mSource, msg } from "gt-react-native";

const ApkUpdateManifest = Schema.Struct({
  packageName: Schema.NonEmptyString,
  versionCode: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2100000000 })),
  versionName: Schema.NonEmptyString,
  url: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f\d]{64}$/i)),
});
const decodeApkUpdateManifest = Schema.decodeUnknownOption(ApkUpdateManifest);

export type ApkUpdateManifest = typeof ApkUpdateManifest.Type;
type DownloadedUpdate = { readonly manifest: ApkUpdateManifest; readonly uri: string };

export type ApkUpdateState =
  | { readonly status: "idle" | "checking" | "current" }
  | { readonly status: "downloading"; readonly version: string }
  | { readonly status: "ready"; readonly version: string; readonly permissionRequired: boolean }
  | { readonly status: "installing"; readonly version: string }
  | { readonly status: "error"; readonly message: string };

export function requireHttpsUpdateUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("APK updates require an HTTPS URL without credentials.");
  }
  return url.href;
}

async function requestWithDeadline<T>(
  signal: AbortSignal,
  duration: number,
  message: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const request = new AbortController();
  const abort = () => request.abort(signal.reason);
  const aborted = new Promise<never>((_, reject) => {
    request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
  });
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => request.abort(new Error(message)), duration);
  try {
    signal.throwIfAborted();
    return await Promise.race([run(request.signal), aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

export function createApkUpdater(options: {
  readonly packageName: string;
  readonly versionCode: number;
  readonly fetchManifest: (signal: AbortSignal) => Promise<unknown>;
  readonly download: (manifest: ApkUpdateManifest, signal: AbortSignal) => Promise<string>;
  readonly install: (
    update: DownloadedUpdate,
    requestPermission: boolean,
  ) => Promise<"installing" | "permission-required">;
  readonly flushPendingWrites: () => Promise<void>;
  readonly isForeground: () => boolean;
  readonly onStateChange: (state: ApkUpdateState) => void;
}) {
  let pending: DownloadedUpdate | undefined;
  let inFlight: Promise<void> | undefined;
  let inFlightSignal: AbortSignal | undefined;
  let installation:
    | { readonly update: DownloadedUpdate; readonly promise: Promise<void> }
    | undefined;
  let cancellation = new AbortController();
  let resumeAfterPermission = false;
  let autoInstallPending = false;
  let permissionRequired = false;

  const fail = async (error: unknown, signal: AbortSignal) => {
    const message =
      error instanceof Error
        ? error.message
        : (await getMessages().catch(() => mSource))(msg("Could not update the app."));
    if (signal.aborted) return;
    options.onStateChange({ status: "error", message });
  };

  const install = (requestPermission = true): Promise<void> => {
    if (!pending || !options.isForeground()) return Promise.resolve();
    const update = pending;
    const signal = cancellation.signal;
    if (installation) {
      return installation.update === update
        ? installation.promise
        : installation.promise.then(() => install(requestPermission));
    }
    const promise = Promise.resolve().then(async () => {
      try {
        await options.flushPendingWrites();
        if (!options.isForeground() || pending !== update) return;
        autoInstallPending = false;
        const result = await options.install(update, requestPermission);
        if (pending !== update) return;
        permissionRequired = result === "permission-required";
        resumeAfterPermission = permissionRequired && requestPermission;
        options.onStateChange(
          result === "installing"
            ? { status: "installing", version: update.manifest.versionName }
            : { status: "ready", version: update.manifest.versionName, permissionRequired },
        );
      } catch (error) {
        if (pending !== update) return;
        pending = undefined;
        await fail(error, signal);
      } finally {
        installation = undefined;
      }
    });
    installation = { update, promise };
    return promise;
  };

  const foreground = async () => {
    if (pending) {
      options.onStateChange({
        status: "ready",
        version: pending.manifest.versionName,
        permissionRequired,
      });
    }
    if (autoInstallPending) {
      await install();
    } else if (resumeAfterPermission) {
      resumeAfterPermission = false;
      await install(false);
    }
  };

  const check = (): Promise<void> => {
    const signal = cancellation.signal;
    if (inFlight) {
      return inFlightSignal?.aborted
        ? inFlight.then(() => (signal.aborted ? undefined : check()))
        : inFlight;
    }
    inFlightSignal = signal;
    // Publish the promise before callbacks can reenter the updater.
    inFlight = Promise.resolve().then(async () => {
      try {
        signal.throwIfAborted();
        options.onStateChange({ status: "checking" });
        const decoded = decodeApkUpdateManifest(
          await requestWithDeadline(
            signal,
            15_000,
            "APK update check timed out. Try again.",
            options.fetchManifest,
          ),
        );
        signal.throwIfAborted();
        if (Option.isNone(decoded)) throw new Error("The APK update manifest is invalid.");
        const manifest = decoded.value;
        requireHttpsUpdateUrl(manifest.url);
        if (manifest.packageName !== options.packageName) {
          throw new Error("The update is for a different app.");
        }
        if (pending && pending.manifest.versionCode >= manifest.versionCode) {
          await foreground();
          return;
        }
        if (manifest.versionCode <= options.versionCode) {
          options.onStateChange({ status: "current" });
          return;
        }
        pending = undefined;
        options.onStateChange({ status: "downloading", version: manifest.versionName });
        const uri = await requestWithDeadline(
          signal,
          15 * 60_000,
          "APK download timed out. Try again.",
          (requestSignal) => options.download(manifest, requestSignal),
        );
        signal.throwIfAborted();
        pending = { manifest, uri };
        autoInstallPending = true;
        permissionRequired = false;
        options.onStateChange({
          status: "ready",
          version: manifest.versionName,
          permissionRequired: false,
        });
        await install();
      } catch (error) {
        if (!signal.aborted) {
          if (pending) await foreground();
          else await fail(error, signal);
        }
      } finally {
        inFlight = undefined;
      }
    });
    return inFlight;
  };

  return {
    check,
    install,
    foreground,
    cancel() {
      cancellation.abort();
      cancellation = new AbortController();
      pending = undefined;
      resumeAfterPermission = false;
      autoInstallPending = false;
      options.onStateChange({ status: "idle" });
    },
  };
}
