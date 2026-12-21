import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, SecretProviderId } from "@t3tools/contracts";

import {
  nextProviderEnvironmentWithFieldSecret,
  nextProviderEnvironmentWithFieldValue,
  providerInstanceReadsUsage,
} from "./ProviderInstanceCard";

describe("provider environment helpers", () => {
  const cursorApiKeyField = {
    name: "CURSOR_API_KEY",
    label: "Cursor API key",
    sensitive: true,
  };

  it("writes dedicated provider secrets as sensitive environment variables", () => {
    expect(
      nextProviderEnvironmentWithFieldValue(
        [{ name: "EXTRA_FLAG", value: "1", sensitive: false }],
        cursorApiKeyField,
        "  cursor-key  ",
      ),
    ).toEqual([
      { name: "EXTRA_FLAG", value: "1", sensitive: false },
      { name: "CURSOR_API_KEY", value: "cursor-key", sensitive: true },
    ]);
  });

  it("replaces redacted provider secrets without preserving redaction markers", () => {
    expect(
      nextProviderEnvironmentWithFieldValue(
        [
          {
            name: "CURSOR_API_KEY",
            value: "",
            sensitive: true,
            valueRedacted: true,
          },
        ],
        cursorApiKeyField,
        "new-key",
      ),
    ).toEqual([{ name: "CURSOR_API_KEY", value: "new-key", sensitive: true }]);
  });

  it("points a stored provider secret at a secret provider and drops the stored value", () => {
    const secret = {
      provider: SecretProviderId.make("personal"),
      reference: "op://Private/Cursor/credential",
    };
    const stored = [{ name: "CURSOR_API_KEY", value: "", sensitive: true, valueRedacted: true }];
    const referenced = nextProviderEnvironmentWithFieldSecret(stored, cursorApiKeyField, secret);

    expect(referenced).toEqual([{ name: "CURSOR_API_KEY", value: secret, sensitive: true }]);
    expect(
      nextProviderEnvironmentWithFieldSecret(referenced, cursorApiKeyField, undefined),
    ).toEqual([]);
  });
});

describe("provider usage access", () => {
  const acpRegistry = ProviderDriverKind.make("acpRegistry");

  it("offers usage access only for DSH ACP Registry instances", () => {
    expect(
      providerInstanceReadsUsage({
        driver: acpRegistry,
        config: { source: "local", commandPath: "dsh", commandArgs: ["acp"] },
      }),
    ).toBe(true);
    expect(
      providerInstanceReadsUsage({
        driver: acpRegistry,
        config: { source: "registry", agentId: "dsh" },
      }),
    ).toBe(true);
    expect(
      providerInstanceReadsUsage({
        driver: acpRegistry,
        config: { source: "local", commandPath: "C:\\Tools\\dsh.cmd" },
      }),
    ).toBe(true);
    expect(
      providerInstanceReadsUsage({
        driver: acpRegistry,
        config: { source: "local", commandPath: "goose", commandArgs: ["acp"] },
      }),
    ).toBe(false);
    expect(
      providerInstanceReadsUsage({
        driver: acpRegistry,
        config: { source: "registry", agentId: "cline" },
      }),
    ).toBe(false);
    expect(providerInstanceReadsUsage({ driver: acpRegistry, config: undefined })).toBe(false);
  });

  it("keeps usage access for drivers with their own presentation", () => {
    expect(
      providerInstanceReadsUsage({
        driver: ProviderDriverKind.make("claudeAgent"),
        config: undefined,
      }),
    ).toBe(true);
  });
});
