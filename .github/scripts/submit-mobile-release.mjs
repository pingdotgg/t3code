// Submits a recorded store build for public release: `submit-mobile-release.mjs <ios|android>`.
// Run by mobile-store-submit.yml. Safe to rerun: each step picks up where a failed run stopped.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { createAscJwt } from "./asc-next-build-number.mjs";
import { PLAY_API, playAccessToken } from "./mirror-play-apk.cjs";

const ASC_API = "https://api.appstoreconnect.apple.com";
const ASC_APP_ID = "6787819824";
const PLAY_PACKAGE = "com.t3tools.t3code";

export function createRequest({ baseUrl, token, fetchImpl = fetch }) {
  return async (method, path, body) => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} failed: ${response.status} ${text}`);
    return text ? JSON.parse(text) : {};
  };
}

export async function submitIos({ request, version, build, notes }) {
  const app = { data: { type: "apps", id: ASC_APP_ID } };
  const versionsUrl = `/v1/apps/${ASC_APP_ID}/appStoreVersions?filter[platform]=IOS`;
  const drafts = ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED"];

  let [storeVersion] = (await request("GET", `${versionsUrl}&filter[versionString]=${version}`))
    .data;
  let state = storeVersion?.attributes.appVersionState;
  if (["REJECTED", "METADATA_REJECTED", "INVALID_BINARY"].includes(state)) {
    throw new Error(`iOS ${version} is ${state}. Answer App Review in App Store Connect.`);
  }
  if (state && state !== "READY_FOR_REVIEW" && !drafts.includes(state)) {
    return `iOS ${version} was already submitted (${state}).`;
  }

  // READY_FOR_REVIEW means an earlier run prepared it and stopped before the final submit.
  if (state !== "READY_FOR_REVIEW") {
    const [storeBuild] = (
      await request(
        "GET",
        `/v1/builds?filter[app]=${ASC_APP_ID}&filter[preReleaseVersion.version]=${version}&filter[version]=${build}`,
      )
    ).data;
    if (storeBuild?.attributes.processingState !== "VALID") {
      const found = storeBuild?.attributes.processingState ?? "not listed yet";
      throw new Error(
        `iOS ${version} (${build}) is ${found} in App Store Connect. Try again later.`,
      );
    }
    const attributes = { versionString: version, releaseType: "AFTER_APPROVAL" };
    const relationships = { build: { data: { type: "builds", id: storeBuild.id } } };
    // Apple allows one draft at a time, so a version that was never submitted is renamed.
    storeVersion ??= (
      await request("GET", `${versionsUrl}&filter[appVersionState]=${drafts.join(",")}`)
    ).data[0];
    if (storeVersion) {
      const { id } = storeVersion;
      await request("PATCH", `/v1/appStoreVersions/${id}`, {
        data: { type: "appStoreVersions", id, attributes, relationships },
      });
    } else {
      storeVersion = (
        await request("POST", "/v1/appStoreVersions", {
          data: {
            type: "appStoreVersions",
            attributes: { ...attributes, platform: "IOS" },
            relationships: { ...relationships, app },
          },
        })
      ).data;
    }
    const localizations = await request(
      "GET",
      `/v1/appStoreVersions/${storeVersion.id}/appStoreVersionLocalizations`,
    );
    for (const { id } of localizations.data) {
      await request("PATCH", `/v1/appStoreVersionLocalizations/${id}`, {
        data: { type: "appStoreVersionLocalizations", id, attributes: { whatsNew: notes } },
      });
    }
  }

  let [submission] = (
    await request(
      "GET",
      `/v1/reviewSubmissions?filter[app]=${ASC_APP_ID}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW`,
    )
  ).data;
  submission ??= (
    await request("POST", "/v1/reviewSubmissions", {
      data: {
        type: "reviewSubmissions",
        attributes: { platform: "IOS" },
        relationships: { app },
      },
    })
  ).data;
  const items = await request(
    "GET",
    `/v1/reviewSubmissions/${submission.id}/items?include=appStoreVersion`,
  );
  if (
    !items.data.some((item) => item.relationships?.appStoreVersion?.data?.id === storeVersion.id)
  ) {
    await request("POST", "/v1/reviewSubmissionItems", {
      data: {
        type: "reviewSubmissionItems",
        relationships: {
          reviewSubmission: { data: { type: "reviewSubmissions", id: submission.id } },
          appStoreVersion: { data: { type: "appStoreVersions", id: storeVersion.id } },
        },
      },
    });
  }
  await request("PATCH", `/v1/reviewSubmissions/${submission.id}`, {
    data: { type: "reviewSubmissions", id: submission.id, attributes: { submitted: true } },
  });
  return `iOS ${version} (${build}) is waiting for App Review and goes live once approved.`;
}

export async function submitAndroid({ request, version, build, notes }) {
  const code = Number(build);
  const { id } = await request("POST", "/edits", {});
  const edit = `/edits/${id}`;
  const { tracks } = await request("GET", `${edit}/tracks`);
  const newest = (name) =>
    Math.max(
      0,
      ...(tracks.find(({ track }) => track === name)?.releases ?? [])
        .filter(({ status }) => status !== "draft")
        .flatMap(({ versionCodes = [] }) => versionCodes.map(Number)),
    );
  if (newest("production") === code) return `Android ${version} (${code}) was already submitted.`;
  if (newest("production") > code) {
    throw new Error(`Production already has build ${newest("production")}, newer than ${code}.`);
  }
  const { defaultLanguage } = await request("GET", `${edit}/details`);
  const release = {
    versionCodes: [String(code)],
    status: "completed",
    releaseNotes: [{ language: defaultLanguage, text: notes }],
  };
  // Closed testing (alpha) also feeds the GitHub APK mirror.
  for (const track of ["production", "alpha"]) {
    if (newest(track) >= code) continue;
    await request("PUT", `${edit}/tracks/${track}`, { track, releases: [release] });
  }
  await request("POST", `${edit}:commit`);
  return `Android ${version} (${code}) is with Google for review and goes live to everyone once approved.`;
}

async function main() {
  const platform = process.argv[2];
  const { VERSION: version, BUILD: build, GITHUB_STEP_SUMMARY: summary } = process.env;
  const notes = (process.env.NOTES ?? "").trim();
  // Google Play's limit; Apple's is higher.
  if (!notes || notes.length > 500) throw new Error("Release notes must be 1 to 500 characters.");

  let result;
  if (platform === "ios") {
    const token = createAscJwt({
      keyId: process.env.APPLE_API_KEY_ID,
      issuerId: process.env.APPLE_API_ISSUER,
      privateKeyPem: process.env.APPLE_API_KEY,
    });
    const request = createRequest({ baseUrl: ASC_API, token });
    result = await submitIos({ request, version, build, notes });
  } else {
    const token = await playAccessToken(JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON));
    const request = createRequest({ baseUrl: `${PLAY_API}/${PLAY_PACKAGE}`, token });
    result = await submitAndroid({ request, version, build, notes });
  }
  console.log(result);
  if (summary) NodeFS.appendFileSync(summary, `- ${result}\n`);
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
