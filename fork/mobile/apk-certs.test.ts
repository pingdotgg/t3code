// Run: node --test fork/mobile/apk-certs.test.ts
// fork/mobile/release.sh reads the APK's signing certificates with apk-certs.sh, whatever build-tools print them.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const SCRIPT = NodePath.join(import.meta.dirname, "apk-certs.sh");
const CERT = "195ea4ab1e0e52b7a04c01c87a5f338d7c596534e4982a6be52ca1d5e64e05a6";
const OTHER = "0".repeat(64);
const certs = (printed: string) =>
  NodeChildProcess.execFileSync("bash", [SCRIPT], { input: printed, encoding: "utf8" }).trim();

NodeTest.test("reads the certificate as older build-tools print it", () => {
  NodeAssert.equal(
    certs(
      `Signer #1 certificate DN: CN=Invincible\nSigner #1 certificate SHA-256 digest: ${CERT}\n`,
    ),
    CERT,
  );
});

NodeTest.test("reads it as build-tools 37 print it, a line per scheme, once", () => {
  NodeAssert.equal(
    certs(
      [
        "V3.0 Signer: certificate DN: CN=Invincible",
        `V3.0 Signer: certificate SHA-256 digest: ${CERT}`,
        "V3.0 Signer: certificate SHA-1 digest: 0c810a889d579ffea5f0d26faea125f771e75755",
        `V2 Signer: certificate SHA-256 digest: ${CERT}`,
      ].join("\n"),
    ),
    CERT,
  );
});

NodeTest.test("names every certificate when there are two, so one key alone can't pass", () => {
  NodeAssert.equal(
    certs(
      `Signer #1 certificate SHA-256 digest: ${CERT}\nSigner #2 certificate SHA-256 digest: ${OTHER}\n`,
    ),
    [OTHER, CERT].sort().join("\n"),
  );
  NodeAssert.equal(certs("nothing printed\n"), "");
});
