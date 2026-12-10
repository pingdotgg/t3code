import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  computeNextBuildNumber,
  createAscJwt,
  fetchAscBuildNumbers,
  readPbxprojMaxBuildNumber,
  resolveNextBuildNumber,
} from "./asc-next-build-number.mjs";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const TEST_PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

NodeTest.test("createAscJwt signs a valid ES256 IEEE-P1363 JWT for App Store Connect", () => {
  const nowSeconds = 1_700_000_000;
  const token = createAscJwt({
    keyId: "KEY1234567",
    issuerId: "11111111-2222-3333-4444-555555555555",
    privateKeyPem: TEST_PRIVATE_PEM,
    nowSeconds,
  });

  const parts = token.split(".");
  NodeAssert.equal(parts.length, 3);
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  const signature = Buffer.from(signatureB64, "base64url");

  NodeAssert.deepEqual(header, { alg: "ES256", kid: "KEY1234567", typ: "JWT" });
  NodeAssert.deepEqual(payload, {
    iss: "11111111-2222-3333-4444-555555555555",
    iat: nowSeconds,
    exp: nowSeconds + 900,
    aud: "appstoreconnect-v1",
  });
  NodeAssert.equal(signature.length, 64);
  NodeAssert.equal(
    NodeCrypto.verify(
      "sha256",
      Buffer.from(`${headerB64}.${payloadB64}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      signature,
    ),
    true,
  );
});

NodeTest.test("readPbxprojMaxBuildNumber extracts the maximum CURRENT_PROJECT_VERSION", () => {
  const sample = `
    CURRENT_PROJECT_VERSION = 45;
    CURRENT_PROJECT_VERSION = "47";
    CURRENT_PROJECT_VERSION = 46;
  `;
  NodeAssert.equal(readPbxprojMaxBuildNumber(sample), 47);
  NodeAssert.equal(readPbxprojMaxBuildNumber("MARKETING_VERSION = 1.0.0;"), 0);
});

NodeTest.test("computeNextBuildNumber takes max(ASC builds, pbxproj) + 1", () => {
  NodeAssert.equal(
    computeNextBuildNumber({ ascBuildNumbers: ["48", "52", "49", "bad", "1.2"], pbxprojMax: 47 }),
    "53",
  );
  NodeAssert.equal(computeNextBuildNumber({ ascBuildNumbers: ["12", "40"], pbxprojMax: 47 }), "48");
  NodeAssert.equal(computeNextBuildNumber({ ascBuildNumbers: [], pbxprojMax: 0 }), "1");
});

NodeTest.test(
  "computeNextBuildNumber goes past an upload App Store Connect does not list yet",
  () => {
    const ascBuildNumbers = ["153", "152"];
    NodeAssert.equal(computeNextBuildNumber({ ascBuildNumbers, lastUploaded: "154" }), "155");
    NodeAssert.equal(computeNextBuildNumber({ ascBuildNumbers, lastUploaded: "150" }), "154");
    NodeAssert.equal(computeNextBuildNumber({ ascBuildNumbers, lastUploaded: "" }), "154");
  },
);

NodeTest.test("computeNextBuildNumber honors and validates override", () => {
  NodeAssert.equal(
    computeNextBuildNumber({ ascBuildNumbers: ["50"], pbxprojMax: 47, override: "99" }),
    "99",
  );
  for (const invalid of ["0", "-5", "1.2", "abc", "42; rm -rf /"]) {
    NodeAssert.throws(() => computeNextBuildNumber({ override: invalid }), /Invalid build_number/);
  }
});

NodeTest.test(
  "fetchAscBuildNumbers queries /v1/apps then /v1/builds and extracts versions",
  async () => {
    const requested = [];
    const fetchImpl = async (url, init) => {
      requested.push({ url, auth: init.headers.Authorization });
      if (url.includes("/v1/apps")) {
        return new Response(JSON.stringify({ data: [{ id: "app-42" }] }), { status: 200 });
      }
      if (url.includes("/v1/builds")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "b1", attributes: { version: "51" } },
              { id: "b2", attributes: { version: "50" } },
              { id: "b3", attributes: {} },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const versions = await fetchAscBuildNumbers({
      bundleId: "com.t3tools.nitrotrial",
      token: "test-jwt",
      fetchImpl,
    });
    NodeAssert.deepEqual(versions, ["51", "50"]);
    NodeAssert.equal(requested.length, 2);
    NodeAssert.equal(
      requested[0].url,
      "https://api.appstoreconnect.apple.com/v1/apps?filter[bundleId]=com.t3tools.nitrotrial",
    );
    NodeAssert.equal(requested[0].auth, "Bearer test-jwt");
    NodeAssert.equal(
      requested[1].url,
      "https://api.appstoreconnect.apple.com/v1/builds?filter[app]=app-42&sort=-uploadedDate&limit=200&fields[builds]=version",
    );
  },
);

NodeTest.test(
  "fetchAscBuildNumbers fails clearly when the app is missing or API errors",
  async () => {
    await NodeAssert.rejects(
      fetchAscBuildNumbers({
        bundleId: "com.t3tools.missing",
        token: "test-jwt",
        fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
      }),
      /No App Store Connect app found for bundleId "com\.t3tools\.missing"/,
    );
    await NodeAssert.rejects(
      fetchAscBuildNumbers({
        bundleId: "com.t3tools.nitrotrial",
        token: "test-jwt",
        fetchImpl: async () => new Response("unauthorized", { status: 401 }),
      }),
      /App Store Connect API 401/,
    );
  },
);

NodeTest.test(
  "resolveNextBuildNumber bypasses ASC when override is supplied and merges pbxproj otherwise",
  async () => {
    let called = false;
    const overridden = await resolveNextBuildNumber({
      override: "120",
      fetchImpl: async () => {
        called = true;
        return new Response("unexpected", { status: 500 });
      },
    });
    NodeAssert.equal(overridden, "120");
    NodeAssert.equal(called, false);

    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "asc-next-build-"));
    try {
      const pbxprojPath = NodePath.join(dir, "project.pbxproj");
      NodeFS.writeFileSync(pbxprojPath, "CURRENT_PROJECT_VERSION = 47;\n");
      const next = await resolveNextBuildNumber({
        bundleId: "com.t3tools.nitrotrial",
        pbxprojPath,
        keyId: "KEY1234567",
        issuerId: "11111111-2222-3333-4444-555555555555",
        privateKeyPem: TEST_PRIVATE_PEM,
        fetchImpl: async (url) => {
          if (url.includes("/v1/apps")) {
            return new Response(JSON.stringify({ data: [{ id: "app-99" }] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({ data: [{ id: "b1", attributes: { version: "49" } }] }),
            { status: 200 },
          );
        },
      });
      NodeAssert.equal(next, "50");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  },
);
