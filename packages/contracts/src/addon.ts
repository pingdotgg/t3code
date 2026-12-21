import * as Schema from "effect/Schema";

/**
 * A runtime add-on: an extension (docs/internals/18_extension-slot.md) shipped apart from the app,
 * downloaded from the private channel, verified and loaded by the server. See
 * docs/internals/19_runtime-addon.md. Everything here is pure so the app, the add-on build and the
 * tests share one definition of what a valid add-on is.
 */

/**
 * The modules the host shares with an add-on, by the specifier the add-on imports. The add-on build
 * keeps exactly these out of its bundle and reads them from the host at load time; everything else
 * it bundles. Two copies of `effect` or `react` would silently break Effect services and React
 * context, so an add-on never brings its own. Adding a module here needs a new release of The Hub.
 */
export const ADDON_HOST_MODULES = [
  { specifier: "@t3tools/extension-api", surfaces: ["server", "web"] },
  { specifier: "@t3tools/extension-api/server", surfaces: ["server"] },
  { specifier: "@t3tools/extension-api/web", surfaces: ["web"] },
  { specifier: "@t3tools/extension-host/web-ui", surfaces: ["web"] },
  { specifier: "react", surfaces: ["web"] },
  { specifier: "react/jsx-runtime", surfaces: ["web"] },
  { specifier: "effect/Clock", surfaces: ["server", "web"] },
  { specifier: "effect/Context", surfaces: ["server", "web"] },
  { specifier: "effect/Duration", surfaces: ["server", "web"] },
  { specifier: "effect/Effect", surfaces: ["server", "web"] },
  { specifier: "effect/Fiber", surfaces: ["server", "web"] },
  { specifier: "effect/Layer", surfaces: ["server", "web"] },
  { specifier: "effect/Option", surfaces: ["server", "web"] },
  { specifier: "effect/PubSub", surfaces: ["server", "web"] },
  { specifier: "effect/Ref", surfaces: ["server", "web"] },
  { specifier: "effect/Schema", surfaces: ["server", "web"] },
  { specifier: "effect/Semaphore", surfaces: ["server", "web"] },
  { specifier: "effect/Stream", surfaces: ["server", "web"] },
  { specifier: "effect/rpc/Rpc", surfaces: ["server", "web"] },
  { specifier: "effect/rpc/RpcGroup", surfaces: ["server", "web"] },
] as const satisfies ReadonlyArray<{
  readonly specifier: string;
  readonly surfaces: ReadonlyArray<AddonSurface>;
}>;

export type AddonSurface = "server" | "web";

/** The allowlisted specifiers one side of the app provides. */
export const addonHostSpecifiers = (surface: AddonSurface): ReadonlyArray<string> =>
  ADDON_HOST_MODULES.filter((entry) =>
    (entry.surfaces as ReadonlyArray<AddonSurface>).includes(surface),
  ).map((entry) => entry.specifier);

/**
 * Where add-on code finds the host's modules: a global map keyed by this symbol. The add-on build
 * rewrites every allowlisted import into a read of it; the host fills it before it imports.
 */
export const ADDON_HOST_MODULES_KEY = "truhub.addon.hostModules";

/**
 * The add-on's files. `server.js` and `web.js` each bundle the extension's contracts and export
 * them as `extensionContracts`, so the code that handles an RPC and the schema that encodes it are
 * one copy. `web.css` holds the Tailwind utilities the add-on uses.
 */
export const ADDON_FILES = ["server.js", "web.js", "web.css"] as const;
export type AddonFile = (typeof ADDON_FILES)[number];
export const ADDON_MANIFEST_FILE = "manifest.json";
export const ADDON_SIGNATURE_FILE = "manifest.sig";

/** The most bytes an add-on file may have, downloaded or cached, by the server or a client. */
export const addonFileCap = (file: string): number =>
  file === ADDON_MANIFEST_FILE
    ? 64 * 1024
    : file === ADDON_SIGNATURE_FILE
      ? 1024
      : 32 * 1024 * 1024;

/**
 * The files a client fetches to load the add-on's web module: the signed manifest, so it can check
 * the signature itself, and the two web files it lists.
 */
export const ADDON_WEB_FILES = [
  ADDON_MANIFEST_FILE,
  ADDON_SIGNATURE_FILE,
  "web.js",
  "web.css",
] as const;
export type AddonWebFile = (typeof ADDON_WEB_FILES)[number];

/**
 * The local route that serves the running add-on's files to this server's own clients, addressed
 * by the manifest's SHA-256 so every file a client fetches comes from one generation.
 */
export const ADDON_WEB_ROUTE_PREFIX = "/api/trucode/addon/";
export const addonWebRoute = (manifestSha256: string, file: AddonWebFile) =>
  `${ADDON_WEB_ROUTE_PREFIX}${manifestSha256}/${file}`;

const SHA256_HEX = /^[0-9a-f]{64}$/u;
// Semver with at most one build suffix, so add-on versions always order by `compareAddonVersions`.
const VERSION_PATTERN = /^(?=.{5,64}$)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

export const AddonManifest = Schema.Struct({
  id: Schema.String,
  truhubVersion: Schema.String,
  apiVersion: Schema.Number,
  addonVersion: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
});
export type AddonManifest = typeof AddonManifest.Type;

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(AddonManifest));

/** The manifest's exact bytes, as the signer signs them. */
export const encodeAddonManifest = (manifest: AddonManifest): Uint8Array =>
  new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);

/** What this app accepts: its own id, version and extension API, signed by its pinned key. */
export interface AddonExpectation {
  readonly id: string;
  readonly truhubVersion: string;
  readonly apiVersion: number;
  /** The Ed25519 public key compiled into this build, base64 of its 32 raw bytes; "" for none. */
  readonly publicKey: string;
}

export type AddonRefusalReason =
  | "no-public-key"
  | "unsigned"
  | "bad-signature"
  | "malformed-manifest"
  | "wrong-id"
  | "wrong-truhub-version"
  | "wrong-api-version"
  | "missing-file"
  | "extra-file"
  | "hash-mismatch"
  | "wrong-digest";

export interface AddonRefusal {
  readonly ok: false;
  readonly reason: AddonRefusalReason;
  /** Safe to log: names a file or version, never content. */
  readonly detail: string;
}

const refuse = (reason: AddonRefusalReason, detail = ""): AddonRefusal => ({
  ok: false,
  reason,
  detail,
});

const decodeBase64 = (value: string): Uint8Array | null => {
  const trimmed = value.trim();
  if (trimmed === "" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(trimmed)) return null;
  try {
    return Uint8Array.from(atob(trimmed), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
};

const toHex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Lowercase hex SHA-256 of `bytes`. */
export const addonFileHash = async (bytes: Uint8Array): Promise<string> =>
  toHex(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));

const compareFileNames = (listed: ReadonlyArray<string>): AddonRefusal | null => {
  const required = new Set<string>(ADDON_FILES);
  for (const name of listed) if (!required.has(name)) return refuse("extra-file", name);
  for (const name of ADDON_FILES) if (!listed.includes(name)) return refuse("missing-file", name);
  return null;
};

/**
 * Checks the signature over the manifest's exact bytes with the pinned key, then the manifest's
 * shape, id, exact version pairing and file list. Nothing in an unverified manifest is read before
 * its signature holds.
 */
export const verifyAddonManifest = async (input: {
  readonly manifest: Uint8Array;
  /** The detached signature file: base64 of the 64-byte Ed25519 signature. */
  readonly signature: Uint8Array;
  readonly expected: AddonExpectation;
}): Promise<{ readonly ok: true; readonly manifest: AddonManifest } | AddonRefusal> => {
  const rawKey = decodeBase64(input.expected.publicKey);
  if (rawKey === null || rawKey.length !== 32) return refuse("no-public-key");
  const signature = decodeBase64(new TextDecoder().decode(input.signature));
  if (signature === null || signature.length !== 64) return refuse("unsigned");

  let valid: boolean;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(rawKey),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      new Uint8Array(signature),
      new Uint8Array(input.manifest),
    );
  } catch {
    return refuse("no-public-key");
  }
  if (!valid) return refuse("bad-signature");

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(input.manifest);
  } catch {
    return refuse("malformed-manifest");
  }
  const decoded = decodeManifest(text);
  if (decoded._tag === "None") return refuse("malformed-manifest");
  const manifest = decoded.value;
  if (manifest.id !== input.expected.id) return refuse("wrong-id", manifest.id);
  if (manifest.truhubVersion !== input.expected.truhubVersion) {
    return refuse("wrong-truhub-version", manifest.truhubVersion);
  }
  if (manifest.apiVersion !== input.expected.apiVersion) {
    return refuse("wrong-api-version", String(manifest.apiVersion));
  }
  if (!VERSION_PATTERN.test(manifest.addonVersion)) return refuse("malformed-manifest");
  const names = Object.keys(manifest.files);
  const nameProblem = compareFileNames(names);
  if (nameProblem !== null) return nameProblem;
  for (const name of names) {
    if (!SHA256_HEX.test(manifest.files[name] ?? "")) return refuse("malformed-manifest", name);
  }
  return { ok: true, manifest };
};

/** Checks that `files` are exactly the manifest's files, each with its listed SHA-256. */
export const verifyAddonFiles = async (
  manifest: AddonManifest,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<{ readonly ok: true } | AddonRefusal> => {
  const nameProblem = compareFileNames([...files.keys()]);
  if (nameProblem !== null) return nameProblem;
  for (const name of ADDON_FILES) {
    const bytes = files.get(name);
    if (bytes === undefined) return refuse("missing-file", name);
    if ((await addonFileHash(bytes)) !== manifest.files[name]) return refuse("hash-mismatch", name);
  }
  return { ok: true };
};

const CHANNEL_FILES = new Set<string>([...ADDON_FILES, ADDON_MANIFEST_FILE, ADDON_SIGNATURE_FILE]);

/**
 * The private channel's URL for one add-on file of one version of The Hub, on the origin of the Work
 * feed URL TruSphere granted.
 */
export const addonFileUrl = (feedUrl: string, truhubVersion: string, file: string): string => {
  if (!VERSION_PATTERN.test(truhubVersion) || truhubVersion.includes("..")) {
    throw new Error(`"${truhubVersion}" is not a version of The Hub.`);
  }
  if (!CHANNEL_FILES.has(file)) throw new Error(`"${file}" is not an add-on file.`);
  return new URL(
    `/api/v1/trucode/updates/work-addon/${encodeURIComponent(truhubVersion)}/${file}`,
    feedUrl,
  ).href;
};

/**
 * The add-on's web half as a client receives it: the manifest must be the one the server
 * advertised (`manifestSha256`), signed by the pinned key for this app, and `web.js` and `web.css`
 * must be the files it lists. A client runs nothing it has not checked here.
 */
export const verifyAddonWebFiles = async (input: {
  readonly manifestSha256: string;
  readonly manifest: Uint8Array;
  readonly signature: Uint8Array;
  readonly webJs: Uint8Array;
  readonly webCss: Uint8Array;
  readonly expected: AddonExpectation;
}): Promise<{ readonly ok: true; readonly manifest: AddonManifest } | AddonRefusal> => {
  if ((await addonFileHash(input.manifest)) !== input.manifestSha256) return refuse("wrong-digest");
  const checked = await verifyAddonManifest(input);
  if (!checked.ok) return checked;
  if ((await addonFileHash(input.webJs)) !== checked.manifest.files["web.js"]) {
    return refuse("hash-mismatch", "web.js");
  }
  if ((await addonFileHash(input.webCss)) !== checked.manifest.files["web.css"]) {
    return refuse("hash-mismatch", "web.css");
  }
  return checked;
};
