/**
 * Loads the runtime add-on's web module (docs/internals/19_runtime-addon.md) when the primary
 * server advertises it. The renderer runs nothing it has not checked itself: the advertised signed
 * manifest, the pinned id and key, the files' hashes, and its own replay floor.
 */
import {
  addonFileCap,
  addonWebRoute,
  verifyAddonWebFiles,
  type AddonManifest,
  type AddonWebFile,
} from "@t3tools/contracts/addon";
import { installedExtension } from "@t3tools/contracts/extension";
import { installAddonExtension } from "@t3tools/contracts/extensionHost";
import { EXTENSION_API_VERSION, type ExtensionContracts } from "@t3tools/extension-api";
import type { RegisterWebExtension } from "@t3tools/extension-api/web";
import { compareAddonVersions } from "@t3tools/shared/semver";

import { APP_VERSION } from "../../branding";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { isSameOriginBrowserPrimary } from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import {
  collectWebExtension,
  installWebExtension,
  type WebExtension,
  webExtension,
} from "../webExtension";
import { publishWebHostModules } from "./hostModules";

// Set by apps/web/vite.config.ts from TRUHUB_ADDON_PUBLIC_KEY, the key the server checks with.
declare const __TRUHUB_ADDON_PUBLIC_KEY__: string | undefined;
const ADDON_PUBLIC_KEY =
  typeof __TRUHUB_ADDON_PUBLIC_KEY__ === "string" ? __TRUHUB_ADDON_PUBLIC_KEY__.trim() : "";

/** The one add-on this build loads, pinned here: a server's advertisement cannot name another. */
const WEB_ADDON_ID = "work";

/** One deadline for fetching a whole generation. */
const DOWNLOAD_DEADLINE_MS = 3 * 60_000;

/** The add-on a server reports in its capabilities. */
export interface AdvertisedAddon {
  readonly id: string;
  readonly manifestSha256: string;
  readonly truhubVersion: string;
}

export interface WebAddonFiles {
  readonly manifest: Uint8Array;
  readonly signature: Uint8Array;
  readonly webJs: Uint8Array;
  readonly webCss: Uint8Array;
}

/** The add-on's web module checked against the pinned id; throws otherwise. */
export function webAddonExtension(
  id: string,
  module: Readonly<Record<string, unknown>>,
): {
  readonly contracts: ExtensionContracts;
  readonly extension: WebExtension;
} {
  const contracts = module.extensionContracts as ExtensionContracts | undefined;
  const register = module.registerWebExtension as RegisterWebExtension | undefined;
  if (contracts?.id !== id || typeof register !== "function") {
    throw new Error(`The ${id} add-on's web module does not export that extension.`);
  }
  return { contracts, extension: collectWebExtension(id, register) };
}

/**
 * The add-on's web files, checked before anything runs: the manifest is the one advertised, signed
 * by `publicKey`, built for this app's version and extension API, and lists these exact files.
 */
export async function verifyWebAddon(
  advertised: AdvertisedAddon,
  files: WebAddonFiles,
  publicKey: string = ADDON_PUBLIC_KEY,
  appVersion: string = APP_VERSION,
): Promise<AddonManifest> {
  if (publicKey === "") throw new Error("This build has no add-on key.");
  if (advertised.truhubVersion !== appVersion) {
    throw new Error(`The add-on is for The Hub ${advertised.truhubVersion}, not ${appVersion}.`);
  }
  const checked = await verifyAddonWebFiles({
    manifestSha256: advertised.manifestSha256,
    ...files,
    expected: {
      id: advertised.id,
      truhubVersion: appVersion,
      apiVersion: EXTENSION_API_VERSION,
      publicKey,
    },
  });
  if (!checked.ok) {
    throw new Error(`The add-on's web files were refused: ${checked.reason} ${checked.detail}`);
  }
  return checked.manifest;
}

// ── Replay floor ────────────────────────────────────────────────────────────────────────────────

/** The highest generation this renderer accepted for one app version, kept across reloads. */
interface WebAddonFloor {
  readonly addonVersion: string;
  readonly manifestSha256: string;
}

const floorKey = (id: string, appVersion: string) => `truhub.addon.floor.v1.${id}.${appVersion}`;

const readFloor = (storage: Storage, key: string): WebAddonFloor | null => {
  const raw = storage.getItem(key);
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  const floor = parsed as Partial<WebAddonFloor> | null;
  if (typeof floor?.addonVersion !== "string" || typeof floor.manifestSha256 !== "string") {
    throw new Error("The add-on's saved floor is damaged.");
  }
  return { addonVersion: floor.addonVersion, manifestSha256: floor.manifestSha256 };
};

/**
 * Refuses a generation older than the floor, or other bytes at the floor's version, then raises
 * the floor to it. A floor that cannot be read or saved refuses: the check fails closed.
 */
function enforceWebAddonFloor(
  storage: Storage,
  appVersion: string,
  manifest: AddonManifest,
  manifestSha256: string,
): void {
  const key = floorKey(manifest.id, appVersion);
  const floor = readFloor(storage, key);
  if (floor !== null) {
    const order = compareAddonVersions(manifest.addonVersion, floor.addonVersion);
    if (order < 0) throw new Error(`The add-on is older than ${floor.addonVersion}.`);
    if (order === 0 && manifestSha256 !== floor.manifestSha256) {
      throw new Error(`The add-on is another build of ${floor.addonVersion}.`);
    }
    if (order === 0) return;
  }
  storage.setItem(
    key,
    JSON.stringify({ addonVersion: manifest.addonVersion, manifestSha256 } satisfies WebAddonFloor),
  );
}

// ── Fetching ────────────────────────────────────────────────────────────────────────────────────

/** Reads at most `cap` bytes of `response`, cancelling the body past that. */
async function readCapped(response: Response, cap: number, file: string): Promise<Uint8Array> {
  const tooLarge = () => new Error(`The add-on's ${file} is too large.`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) throw tooLarge();
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Fetches one file of the advertised generation from `baseUrl`, the primary backend: never through
 * a redirect, never from another origin, and never more than the file's cap.
 */
export async function fetchAddonFile(
  baseUrl: string,
  manifestSha256: string,
  file: AddonWebFile,
  init: RequestInit,
): Promise<Uint8Array> {
  const url = new URL(addonWebRoute(manifestSha256, file), baseUrl);
  const origin = new URL(baseUrl).origin;
  if (url.origin !== origin) throw new Error(`The add-on's ${file} is not on its server.`);
  const response = await fetch(url, { ...init, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error(`The add-on's ${file} answered ${response.status}.`);
  if (response.url !== "" && new URL(response.url).origin !== origin) {
    throw new Error(`The add-on's ${file} came from another origin.`);
  }
  return readCapped(response, addonFileCap(file), file);
}

async function fetchPrimaryAddonFiles(
  manifestSha256: string,
  signal: AbortSignal,
): Promise<WebAddonFiles> {
  const baseUrl = resolvePrimaryEnvironmentHttpUrl("/");
  const sameOrigin = isSameOriginBrowserPrimary();
  const bearer = sameOrigin ? null : await readDesktopPrimaryBearerToken();
  const init: RequestInit = {
    credentials: sameOrigin ? "include" : "omit",
    signal,
    ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}),
  };
  const get = (file: AddonWebFile) => fetchAddonFile(baseUrl, manifestSha256, file, init);
  const [manifest, signature, webJs, webCss] = await Promise.all([
    get("manifest.json"),
    get("manifest.sig"),
    get("web.js"),
    get("web.css"),
  ]);
  return { manifest, signature, webJs, webCss };
}

/** Imports verified module bytes. A blob URL runs exactly these bytes, off any cache. */
async function importModuleBytes(code: Uint8Array): Promise<Readonly<Record<string, unknown>>> {
  const url = URL.createObjectURL(new Blob([new Uint8Array(code)], { type: "text/javascript" }));
  try {
    return (await import(/* @vite-ignore */ url)) as Readonly<Record<string, unknown>>;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function addStyles(id: string, css: Uint8Array) {
  const text = new TextDecoder().decode(css);
  if (text.trim() === "" || typeof document === "undefined") return;
  const style = document.createElement("style");
  style.dataset.truhubAddon = id;
  style.textContent = text;
  document.head.append(style);
}

// ── Loading ─────────────────────────────────────────────────────────────────────────────────────

/** What a loader needs from the app; tests pass their own. */
export interface WebAddonLoaderOptions {
  readonly id: string;
  readonly publicKey: string;
  readonly appVersion: string;
  /** Where the replay floor is kept; null refuses every load. */
  readonly storage: () => Storage | null;
  readonly fetchFiles: (manifestSha256: string, signal: AbortSignal) => Promise<WebAddonFiles>;
  readonly importModule: (code: Uint8Array) => Promise<Readonly<Record<string, unknown>>>;
  /** Installs the checked module; false when another extension is already there. */
  readonly install: (
    advertised: AdvertisedAddon,
    module: Readonly<Record<string, unknown>>,
  ) => boolean;
  readonly addStyles: (id: string, css: Uint8Array) => void;
  readonly hasExtension: () => boolean;
  readonly reload: () => void;
  readonly deadlineMs?: number;
}

export interface WebAddonLoader {
  /** The digest of the add-on generation this renderer runs, or null. */
  readonly loaded: () => string | null;
  /**
   * Loads `advertised`, once per generation, one load at a time. A newer advertisement aborts the
   * one still downloading. Another generation than the one running needs a fresh renderer: modules
   * cannot be unloaded, so the page reloads.
   */
  readonly load: (advertised: AdvertisedAddon, serverVersion: string) => Promise<void>;
}

export function makeWebAddonLoader(options: WebAddonLoaderOptions): WebAddonLoader {
  let loaded: string | null = null;
  let token = 0;
  let queue: Promise<void> = Promise.resolve();
  let pending: {
    readonly manifestSha256: string;
    readonly token: number;
    readonly controller: AbortController;
    readonly done: Promise<void>;
  } | null = null;

  const run = async (advertised: AdvertisedAddon, mine: number, controller: AbortController) => {
    const current = () => {
      if (mine !== token) controller.abort();
      controller.signal.throwIfAborted();
    };
    current();
    const deadline = setTimeout(
      () => controller.abort(),
      options.deadlineMs ?? DOWNLOAD_DEADLINE_MS,
    );
    try {
      const files = await options.fetchFiles(advertised.manifestSha256, controller.signal);
      current();
      const manifest = await verifyWebAddon(
        advertised,
        files,
        options.publicKey,
        options.appVersion,
      );
      const storage = options.storage();
      if (storage === null) throw new Error("There is nowhere to keep the add-on's replay floor.");
      enforceWebAddonFloor(storage, options.appVersion, manifest, advertised.manifestSha256);
      current();
      const module = await options.importModule(files.webJs);
      current();
      if (!options.install(advertised, module)) {
        throw new Error(`Another extension is already installed.`);
      }
      // Styles and the loaded digest only once it is installed: a refused install leaves neither.
      options.addStyles(advertised.id, files.webCss);
      loaded = advertised.manifestSha256;
    } finally {
      clearTimeout(deadline);
    }
  };

  const load = (advertised: AdvertisedAddon, serverVersion: string): Promise<void> => {
    if (serverVersion !== options.appVersion || advertised.truhubVersion !== options.appVersion) {
      return Promise.resolve();
    }
    // Checked before anything is fetched: a build without a key, or another add-on, loads nothing.
    if (options.publicKey === "" || advertised.id !== options.id) return Promise.resolve();
    // A digest is 64 hex characters; anything else would put backend-chosen text in the fetch path.
    if (!/^[0-9a-f]{64}$/u.test(advertised.manifestSha256)) return Promise.resolve();
    if (loaded === advertised.manifestSha256) return Promise.resolve();
    if (loaded !== null) {
      options.reload();
      return Promise.resolve();
    }
    if (options.hasExtension()) return Promise.resolve();
    if (pending?.manifestSha256 === advertised.manifestSha256) return pending.done;
    pending?.controller.abort();
    token += 1;
    const mine = token;
    const controller = new AbortController();
    const done = queue
      .then(() => run(advertised, mine, controller))
      .catch((error: unknown) => {
        // Superseded by a newer advertisement: that load runs next.
        if (mine !== token) return;
        console.error(
          `The ${advertised.id} add-on could not be loaded; continuing without it.`,
          error,
        );
      })
      .finally(() => {
        // A failed load is forgotten, so a later advertisement tries again.
        if (pending?.token === mine) pending = null;
      });
    queue = done;
    pending = { manifestSha256: advertised.manifestSha256, token: mine, controller, done };
    return done;
  };

  return { loaded: () => loaded, load };
}

const localStorageOrNull = (): Storage | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

const appLoader = makeWebAddonLoader({
  id: WEB_ADDON_ID,
  publicKey: ADDON_PUBLIC_KEY,
  appVersion: APP_VERSION,
  storage: localStorageOrNull,
  fetchFiles: fetchPrimaryAddonFiles,
  importModule: (code) => {
    publishWebHostModules();
    return importModuleBytes(code);
  },
  install: (advertised, module) => {
    const { contracts, extension } = webAddonExtension(advertised.id, module);
    if (installedExtension() === null) {
      installAddonExtension(contracts, {
        manifestSha256: advertised.manifestSha256,
        truhubVersion: advertised.truhubVersion,
      });
    }
    return installWebExtension(extension);
  },
  addStyles,
  hasExtension: () => webExtension() !== null,
  reload: () => window.location.reload(),
});

/** Loads the add-on the primary environment's server advertises; see `WebAddonLoader.load`. */
export const loadWebAddon = (advertised: AdvertisedAddon, serverVersion: string): Promise<void> =>
  appLoader.load(advertised, serverVersion);
