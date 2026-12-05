import { describe, expect, it } from "@effect/vitest";
import { isSecretSetting, secretSettingsFields } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  BitwardenSecretsManagerConfig,
  definition,
  isBitwardenAccessTokenFormat,
  secretIdOf,
} from "./definition.ts";

// Obviously fake: the shape of a machine account access token, none of its values.
const FAKE_TOKEN =
  "0.00000000-0000-4000-8000-000000000000.fakefakefakefakefakefakefake00:ZmFrZWZha2VmYWtlZmFrZQ==";
const isConfig = Schema.is(BitwardenSecretsManagerConfig);

describe("Bitwarden Secrets Manager definition", () => {
  it("accepts a bws:// reference to one secret id", () => {
    for (const reference of [
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e",
      "bws://4D2B8C1E-3F5A-4B7C-9D0E-1F2A3B4C5D6E",
    ]) {
      expect(definition.isReference(reference), reference).toBe(true);
    }
    expect(secretIdOf("bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e")).toBe(
      "4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e",
    );
  });

  it("rejects anything that is not exactly bws:// and a secret id", () => {
    for (const reference of [
      "4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e",
      "bws://",
      "bws://--help",
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6",
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e7",
      "bws://4d2b8c1e3f5a4b7c9d0e1f2a3b4c5d6e",
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6g",
      " bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e",
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e ",
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e\n",
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e/value",
      "bws://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e?x=1",
      "BWS://4d2b8c1e-3f5a-4b7c-9d0e-1f2a3b4c5d6e",
      "op://Private/OpenAI/credential",
    ]) {
      expect(definition.isReference(reference), JSON.stringify(reference)).toBe(false);
      expect(secretIdOf(reference), JSON.stringify(reference)).toBeUndefined();
    }
  });

  it("keeps the access token as a secret setting, so it is stored apart and never sent to clients", () => {
    expect(secretSettingsFields(BitwardenSecretsManagerConfig)).toEqual(["accessToken"]);
    expect(isSecretSetting(BitwardenSecretsManagerConfig.fields.serverUrl)).toBe(false);
  });

  it("takes an access token, and an optional server URL that is https", () => {
    for (const config of [
      { accessToken: FAKE_TOKEN },
      // What clients are shown, and send back to keep the stored token.
      { accessToken: "••••••" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://vault.bitwarden.eu" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://bitwarden.example.com/vault" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://bitwarden.example.com:8443/" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://Vault.Example.com" },
    ]) {
      expect(isConfig(config), JSON.stringify(config)).toBe(true);
    }
  });

  it("rejects a missing or spaced token and a server URL that is not a plain https address", () => {
    for (const config of [
      {},
      { accessToken: "" },
      { accessToken: "0.abc def" },
      { accessToken: "0.abc\ndef" },
      { accessToken: `0.${"x".repeat(4096)}` },
      { accessToken: FAKE_TOKEN, serverUrl: "" },
      { accessToken: FAKE_TOKEN, serverUrl: "vault.bitwarden.eu" },
      { accessToken: FAKE_TOKEN, serverUrl: "--help" },
      { accessToken: FAKE_TOKEN, serverUrl: "http://bitwarden.example.com" },
      // `bws` refuses any http:// address ("URL scheme is not allowed", bws 2.1.0), on this machine too.
      { accessToken: FAKE_TOKEN, serverUrl: "http://localhost:8080" },
      { accessToken: FAKE_TOKEN, serverUrl: "http://127.0.0.1:8080" },
      { accessToken: FAKE_TOKEN, serverUrl: "http://[::1]:8080" },
      { accessToken: FAKE_TOKEN, serverUrl: "ftp://bitwarden.example.com" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://user:pass@bitwarden.example.com" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://user@bitwarden.example.com" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://bitwarden.example.com\\@evil.example" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://" },
      { accessToken: FAKE_TOKEN, serverUrl: "HTTP://bitwarden.example.com" },
      { accessToken: FAKE_TOKEN, serverUrl: "HTTPS://bitwarden.example.com" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://bitwarden.example.com/?a=1" },
      { accessToken: FAKE_TOKEN, serverUrl: "https://bitwarden.example.com/#a" },
      { accessToken: FAKE_TOKEN, serverUrl: " https://bitwarden.example.com" },
      { accessToken: FAKE_TOKEN, serverUrl: `https://bitwarden.example.com/${"x".repeat(2048)}` },
    ]) {
      expect(isConfig(config), JSON.stringify(config)).toBe(false);
    }
  });

  it("tells a machine account access token from other Bitwarden keys", () => {
    expect(isBitwardenAccessTokenFormat(FAKE_TOKEN)).toBe(true);
    for (const value of [
      "",
      "••••••",
      "00000000-0000-4000-8000-000000000000",
      "user.00000000-0000-4000-8000-000000000000",
      "0.00000000-0000-4000-8000-000000000000.fakefake",
      `${FAKE_TOKEN} `,
    ]) {
      expect(isBitwardenAccessTokenFormat(value), JSON.stringify(value)).toBe(false);
    }
  });
});
