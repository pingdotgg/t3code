import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const appId = "6843146054";
const groupId = "10c05470-96a7-4d8a-91f6-508486d3548a";
const base = "https://api.appstoreconnect.apple.com/v1/";

export class HaloAscError extends Schema.TaggedError<
  HaloAscError,
  { readonly brand: unique symbol }
>()("HaloAscError", {
  message: Schema.String,
}) {}

type Resource = {
  id: string;
  type?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { id: string } | null }>;
};
type Document = {
  data: Resource | Resource[];
  included?: Resource[];
  links?: { next?: string | null };
};
type Request = (
  path: string,
  method?: "GET" | "POST" | "PATCH",
  body?: unknown,
) => Effect.Effect<Document, HaloAscError>;
export type HaloBuild = {
  id: string;
  build: string;
  version: string;
  processingState: string;
  audience: string;
  uploadedDate: string;
  distributed: boolean;
  uploadId?: string;
};
export type HaloUpload = { id: string; build: string; version: string; state: string };
const fail = (message: string) => new HaloAscError({ message });
const one = (data: Resource | Resource[]) => (Array.isArray(data) ? undefined : data);
const string = (v: unknown) => (typeof v === "string" ? v : "");

export function haloAscFromRequest(request: Request) {
  const pages = Effect.fn("haloAsc.pages")(function* (path: string) {
    const results: Resource[] = [];
    const included: Resource[] = [];
    let next: string | null | undefined = path;
    const visited = new Set<string>();
    while (next) {
      if (visited.has(next)) return yield* fail("App Store Connect pagination repeated a page.");
      visited.add(next);
      const page: Document = yield* request(next);
      if (!Array.isArray(page.data))
        return yield* fail("App Store Connect returned an invalid list.");
      results.push(...page.data);
      included.push(...(page.included ?? []));
      next = page.links?.next;
    }
    return { results, included };
  });
  const verifyIdentity = Effect.fn("haloAsc.verifyIdentity")(function* () {
    const app = one((yield* request(`apps/${appId}`)).data);
    if (
      app?.id !== appId ||
      app.attributes?.bundleId !== "com.columbuslabs.halo" ||
      app.attributes?.name !== "Halo Remote Client"
    ) {
      return yield* fail("App Store Connect app identity does not match Halo.");
    }
    const groups = yield* pages(`apps/${appId}/betaGroups?limit=200`);
    const group = groups.results.find((item) => item.id === groupId);
    if (group?.attributes?.name !== "Halo Internal" || group.attributes.isInternalGroup !== true) {
      return yield* fail("Halo Internal is missing or is not an internal group for the Halo app.");
    }
  });
  const listReleases = Effect.fn("haloAsc.listReleases")(function* (version?: string) {
    yield* verifyIdentity();
    const buildPages = yield* pages(
      `builds?filter%5Bapp%5D=${appId}&include=preReleaseVersion,buildUpload&limit=200`,
    );
    const groupBuilds = yield* pages(`betaGroups/${groupId}/builds?limit=200`);
    const groupIds = new Set(groupBuilds.results.map((item) => item.id));
    const releases = new Map(
      buildPages.included
        .filter((item) => item.type === "preReleaseVersions")
        .map((item) => [item.id, item]),
    );
    const builds: HaloBuild[] = [];
    for (const item of buildPages.results) {
      const release = releases.get(item.relationships?.preReleaseVersion?.data?.id ?? "");
      if (!release)
        return yield* fail("A build is missing its App Store Connect version information.");
      const actualVersion = string(release.attributes?.version);
      if (release.attributes?.platform !== "IOS" || (version && version !== actualVersion))
        continue;
      const build = string(item.attributes?.version);
      const processingState = string(item.attributes?.processingState);
      const audience = string(item.attributes?.buildAudienceType);
      const uploadedDate = string(item.attributes?.uploadedDate);
      if (!build || !actualVersion || !processingState || !audience || !uploadedDate)
        return yield* fail("App Store Connect returned incomplete build information.");
      builds.push({
        id: item.id,
        build,
        version: actualVersion,
        processingState,
        audience,
        uploadedDate,
        ...(item.relationships?.buildUpload?.data?.id
          ? { uploadId: item.relationships.buildUpload.data.id }
          : {}),
        distributed:
          groupIds.has(item.id) && processingState === "VALID" && audience === "INTERNAL_ONLY",
      });
    }
    const uploadPages = yield* pages(`apps/${appId}/buildUploads?limit=200`);
    const uploads: HaloUpload[] = [];
    for (const item of uploadPages.results) {
      const actualVersion = string(item.attributes?.cfBundleShortVersionString);
      if (item.attributes?.platform !== "IOS" || (version && version !== actualVersion)) continue;
      const build = string(item.attributes?.cfBundleVersion);
      const stateObject = item.attributes?.state as { state?: unknown } | undefined;
      const state = string(stateObject?.state);
      if (!build || !actualVersion || !state)
        return yield* fail("App Store Connect returned incomplete upload information.");
      uploads.push({ id: item.id, build, version: actualVersion, state });
    }
    return { builds, uploads };
  });
  const finishBuild = Effect.fn("haloAsc.finishBuild")(function* (build: HaloBuild, notes: string) {
    yield* verifyIdentity();
    const releases = yield* listReleases(build.version);
    const currentBuild = releases.builds.find(
      (item) => item.id === build.id && item.build === build.build,
    );
    if (
      !currentBuild ||
      !build.uploadId ||
      currentBuild.uploadId !== build.uploadId ||
      currentBuild.processingState !== "VALID" ||
      currentBuild.audience !== "INTERNAL_ONLY"
    ) {
      return yield* fail(
        "The requested Halo build is not a valid internal-only build with the expected upload ID.",
      );
    }
    const path = `builds/${build.id}/betaBuildLocalizations?limit=200`;
    const existing = (yield* pages(path)).results.filter(
      (item) => item.attributes?.locale === "en-US",
    );
    if (existing.length > 1) return yield* fail("The Halo build has multiple en-US localizations.");
    if (existing.length === 0) {
      yield* request("betaBuildLocalizations", "POST", {
        data: {
          type: "betaBuildLocalizations",
          attributes: { locale: "en-US", whatsNew: notes },
          relationships: { build: { data: { type: "builds", id: build.id } } },
        },
      });
    } else if (existing[0]?.attributes?.whatsNew !== notes) {
      yield* request(`betaBuildLocalizations/${existing[0]?.id}`, "PATCH", {
        data: {
          type: "betaBuildLocalizations",
          id: existing[0]?.id,
          attributes: { whatsNew: notes },
        },
      });
    }
    const saved = (yield* pages(path)).results.filter(
      (item) => item.attributes?.locale === "en-US" && item.attributes.whatsNew === notes,
    );
    if (saved.length !== 1)
      return yield* fail("The saved What to Test notes could not be verified.");
    if (!currentBuild.distributed)
      yield* request(`betaGroups/${groupId}/relationships/builds`, "POST", {
        data: [{ type: "builds", id: build.id }],
      });
    const grouped = yield* pages(`betaGroups/${groupId}/builds?limit=200`);
    if (!grouped.results.some((item) => item.id === build.id))
      return yield* fail("The Halo build was not found in Halo Internal.");
    const detail = one((yield* request(`builds/${build.id}/buildBetaDetail`)).data);
    const internalBuildState = string(detail?.attributes?.internalBuildState);
    if (!internalBuildState)
      return yield* fail("App Store Connect did not return the internal testing state.");
    return { notesId: saved[0]!.id, groupId, groupName: "Halo Internal", internalBuildState };
  });
  return { verifyIdentity, listReleases, finishBuild };
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
export const makeHaloAsc = Effect.gen(function* () {
  const keyPath = yield* Config.String("HALO_ASC_KEY_PATH");
  const keyId = yield* Config.String("HALO_ASC_KEY_ID");
  const issuer = yield* Config.String("HALO_ASC_ISSUER_ID");
  const fs = yield* FileSystem.FileSystem;
  const pem = yield* fs
    .readFileString(keyPath)
    .pipe(Effect.mapError(() => fail("Cannot read the App Store Connect API key.")));
  const key = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey(
        "pkcs8",
        Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64"),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      ),
    catch: () => fail("The App Store Connect API key is invalid."),
  });
  const client = yield* HttpClient.HttpClient;
  const request: Request = Effect.fn("haloAsc.request")(function* (
    path: string,
    method: "GET" | "POST" | "PATCH" = "GET",
    body?: unknown,
  ) {
    const url = new URL(path, base);
    if (url.origin !== "https://api.appstoreconnect.apple.com" || !url.pathname.startsWith("/v1/"))
      return yield* fail("App Store Connect returned an invalid pagination URL.");
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const claims = `${encode({ alg: "ES256", kid: keyId, typ: "JWT" })}.${encode({ iss: issuer, iat: now, exp: now + 300, aud: "appstoreconnect-v1" })}`;
    const signature = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new TextEncoder().encode(claims),
        ),
      catch: () => fail("Cannot sign the App Store Connect request."),
    });
    const token = `${claims}.${Buffer.from(signature).toString("base64url")}`;
    const raw =
      method === "GET"
        ? HttpClientRequest.get(url.href)
        : method === "POST"
          ? HttpClientRequest.post(url.href)
          : HttpClientRequest.patch(url.href);
    const authorized = raw.pipe(HttpClientRequest.bearerToken(token));
    const result = yield* (
      body === undefined ? Effect.succeed(authorized) : HttpClientRequest.bodyJson(authorized, body)
    ).pipe(
      Effect.flatMap(client.execute),
      Effect.timeout("20 seconds"),
      Effect.mapError(() => fail(`App Store Connect ${method} request failed.`)),
    );
    if (result.status < 200 || result.status >= 300)
      return yield* fail(`App Store Connect ${method} request failed with HTTP ${result.status}.`);
    if (result.status === 204) return { data: [] };
    const value = yield* result.json.pipe(
      Effect.mapError(() => fail("App Store Connect returned invalid JSON.")),
    );
    if (typeof value !== "object" || value === null || !("data" in value))
      return yield* fail("App Store Connect returned an invalid response.");
    return value as Document;
  });
  return haloAscFromRequest(request);
}).pipe(Effect.provide(FetchHttpClient.layer));
