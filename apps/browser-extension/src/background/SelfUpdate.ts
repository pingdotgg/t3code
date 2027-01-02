import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import * as WebExtension from "./WebExtension.ts";
import { call } from "./WebExtension.ts";

const RELOADED_FOR_KEY = "selfUpdate.reloadedFor";

const splitVersion = (version: string) => {
  const dash = version.indexOf("-");
  return dash === -1
    ? { core: version, prerelease: undefined }
    : { core: version.slice(0, dash), prerelease: version.slice(dash + 1) };
};

const compareIdentifiers = (a: string, b: string) => {
  const numeric = /^\d+$/;
  if (numeric.test(a) && numeric.test(b)) return Math.sign(Number(a) - Number(b));
  return a === b ? 0 : a < b ? -1 : 1;
};

/** Semver order. */
const compareVersions = (a: string, b: string): number => {
  const left = splitVersion(a);
  const right = splitVersion(b);
  const leftCore = left.core.split(".");
  const rightCore = right.core.split(".");
  for (let index = 0; index < Math.max(leftCore.length, rightCore.length); index++) {
    const order = compareIdentifiers(leftCore[index] ?? "0", rightCore[index] ?? "0");
    if (order !== 0) return order;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === undefined) return 1;
  if (right.prerelease === undefined) return -1;
  const leftParts = left.prerelease.split(".");
  const rightParts = right.prerelease.split(".");
  for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index++) {
    const order = compareIdentifiers(leftParts[index]!, rightParts[index]!);
    if (order !== 0) return order;
  }
  return Math.sign(leftParts.length - rightParts.length);
};

/**
 * An extension loaded unpacked on the environment's own machine runs from the folder that
 * environment keeps current, so once the folder holds a newer build, a reload runs it. Safari's
 * extension comes with the T3 Code app instead, so the caller leaves Safari out.
 */
export const reloadIfOutdated = Effect.fn("SelfUpdate.reloadIfOutdated")(function* (
  httpBaseUrl: string,
  extensionVersion: string | undefined,
) {
  if (extensionVersion === undefined || !isLocalLoopbackHost(new URL(httpBaseUrl).hostname)) {
    return;
  }
  const api = yield* WebExtension.WebExtension;
  const manifest = api.runtime.getManifest();
  // Firefox's manifest has only the numeric core, which would read as a release.
  const built = typeof __T3_EXTENSION_VERSION__ === "string" ? __T3_EXTENSION_VERSION__ : undefined;
  const running = built ?? manifest.version_name ?? manifest.version;
  if (compareVersions(extensionVersion, running) <= 0) return;
  const management = api.management;
  if (management === undefined) return;
  const self = yield* call("management.getSelf", () => management.getSelf());
  // A store install updates through its store, and a reload would only restart it.
  if (self.installType !== "development") return;
  const store = yield* KeyValueStore.KeyValueStore;
  const reloadedFor = yield* store.get(RELOADED_FOR_KEY);
  // Still older than a version it reloaded for, so this browser loads another folder: one try
  // per version, or environments that report different versions would take turns reloading it.
  if (
    reloadedFor !== undefined &&
    compareVersions(reloadedFor, running) > 0 &&
    compareVersions(extensionVersion, reloadedFor) <= 0
  ) {
    return;
  }
  yield* store.set(RELOADED_FOR_KEY, extensionVersion);
  yield* Effect.logInfo("Reloading to run the newer build", { running, extensionVersion });
  api.runtime.reload();
});
