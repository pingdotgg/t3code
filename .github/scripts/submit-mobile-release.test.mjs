import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { submitAndroid, submitIos } from "./submit-mobile-release.mjs";

const release = { version: "2.6.5", build: "380", notes: "Fixes" };

/** Answers each request with the first matching "METHOD path-part" and records the writes. */
function fakeStore(answers) {
  const writes = [];
  const request = async (method, path, body) => {
    if (method !== "GET") writes.push({ call: `${method} ${path}`, body });
    const key = Object.keys(answers).find((candidate) => {
      const [verb, part] = candidate.split(" ");
      return verb === method && path.includes(part);
    });
    return key ? answers[key] : { data: [] };
  };
  return { request, writes, calls: () => writes.map(({ call }) => call) };
}

const validBuild = { data: [{ id: "build", attributes: { processingState: "VALID" } }] };

NodeTest.test("iOS submits the recorded build with its notes, released on approval", async () => {
  const store = fakeStore({
    "GET /v1/builds?": validBuild,
    "POST /v1/appStoreVersions": { data: { id: "version" } },
    "GET /appStoreVersionLocalizations": { data: [{ id: "en" }] },
    "POST /v1/reviewSubmissions": { data: { id: "review" } },
  });
  await submitIos({ request: store.request, ...release });

  NodeAssert.deepEqual(store.calls(), [
    "POST /v1/appStoreVersions",
    "PATCH /v1/appStoreVersionLocalizations/en",
    "POST /v1/reviewSubmissions",
    "POST /v1/reviewSubmissionItems",
    "PATCH /v1/reviewSubmissions/review",
  ]);
  const { attributes, relationships } = store.writes[0].body.data;
  NodeAssert.equal(attributes.releaseType, "AFTER_APPROVAL");
  NodeAssert.equal(relationships.build.data.id, "build");
  NodeAssert.equal(store.writes[1].body.data.attributes.whatsNew, "Fixes");
});

NodeTest.test(
  "an iOS rerun finishes a prepared version and leaves a submitted one alone",
  async () => {
    const inState = (appVersionState) => ({
      "GET filter[versionString]": { data: [{ id: "version", attributes: { appVersionState } }] },
      "GET /v1/reviewSubmissions?": { data: [{ id: "review" }] },
      "GET /items": {
        data: [{ relationships: { appStoreVersion: { data: { id: "version" } } } }],
      },
    });
    const prepared = fakeStore(inState("READY_FOR_REVIEW"));
    await submitIos({ request: prepared.request, ...release });
    NodeAssert.deepEqual(prepared.calls(), ["PATCH /v1/reviewSubmissions/review"]);

    const submitted = fakeStore(inState("WAITING_FOR_REVIEW"));
    await submitIos({ request: submitted.request, ...release });
    NodeAssert.deepEqual(submitted.calls(), []);

    const rejected = fakeStore(inState("REJECTED"));
    await NodeAssert.rejects(submitIos({ request: rejected.request, ...release }), /REJECTED/);
  },
);

NodeTest.test("Android releases the recorded build and never replaces a newer one", async () => {
  const tracks = (production, alpha) => ({
    "POST /edits": { id: "edit" },
    "GET /tracks": {
      tracks: [
        { track: "production", releases: [{ status: "completed", versionCodes: [production] }] },
        { track: "alpha", releases: [{ status: "completed", versionCodes: [alpha] }] },
      ],
    },
    "GET /details": { defaultLanguage: "en-US" },
  });
  const store = fakeStore(tracks("370", "390"));
  await submitAndroid({ request: store.request, ...release });
  NodeAssert.deepEqual(store.calls(), [
    "POST /edits",
    "PUT /edits/edit/tracks/production",
    "POST /edits/edit:commit",
  ]);
  NodeAssert.deepEqual(store.writes[1].body.releases[0].versionCodes, ["380"]);

  const older = fakeStore(tracks("385", "385"));
  await NodeAssert.rejects(submitAndroid({ request: older.request, ...release }), /newer than 380/);
  NodeAssert.ok(!older.calls().some((call) => call.endsWith(":commit")));
});
