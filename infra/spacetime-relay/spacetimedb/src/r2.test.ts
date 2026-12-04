import { describe, expect, it } from "vite-plus/test";

import { getObject, signV4 } from "./r2.ts";
import { recordingHttp } from "./testKit.ts";

describe("signV4", () => {
  // AWS's worked example: "GET Object" in "Signature Calculations for the
  // Authorization Header: Transferring Payload in a Single Chunk".
  it("matches AWS's documented signature for a GET with a Range header", () => {
    const headers = signV4({
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      headers: { range: "bytes=0-9" },
      region: "us-east-1",
      service: "s3",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      amzDate: "20130524T000000Z",
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });
});

describe("getObject", () => {
  const config = {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    bucketName: "maps",
    accessKeyId: "id",
    secretAccessKey: "secret",
  };

  it("signs a path-style GET and reads a missing key as null", () => {
    const { http, requests } = recordingHttp((_, count) => ({
      status: count === 1 ? 200 : 404,
      text: () => "{}",
    }));
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(getObject(http, config, "ios/ota/abc.map", nowMs)).toBe("{}");
    expect(getObject(http, config, "ios/ota/missing.map", nowMs)).toBeNull();
    expect(requests[0]!.url).toBe("https://acct.r2.cloudflarestorage.com/maps/ios/ota/abc.map");
    expect(requests[0]!.headers["x-amz-date"]).toBe("20261201T120000Z");
    expect(requests[0]!.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=id\/20261201\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });
});
