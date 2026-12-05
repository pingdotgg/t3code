import {
  ProviderDriverKind,
  SecretProviderId,
  SecretProviderKind,
  type SecretProviderConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bitwardenDraft,
  bitwardenServerChanged,
  onePasswordDraft,
  planBitwarden,
  planOnePassword,
  secretProviderForm,
  secretProviderRows,
  secretProvidersOnServer,
  secretProviderUses,
  type BitwardenDraft,
} from "./secret-providers";

// Shaped like a machine account token, and obviously not one.
const TOKEN = "0.00000000-0000-4000-8000-000000000000.fakeSecretPart:fakeKeyPart==";
// What a client is shown for a stored token.
const SHOWN = "••••••";
const onePassword = SecretProviderKind.make("one_password");
const bitwarden = SecretProviderKind.make("bitwarden_secrets_manager");
const team = SecretProviderId.make("team");
const personal = SecretProviderId.make("personal");

const saved = (config: Record<string, unknown>): SecretProviderConfig => ({
  kind: bitwarden,
  label: "Team",
  config,
});
const draft: BitwardenDraft = { name: "Team", region: "us", serverUrl: "", accessToken: TOKEN };

describe("secretProviderRows", () => {
  it("names each provider's kind and server, never a token or a 1Password account", () => {
    const rows = secretProviderRows({
      [personal]: { kind: onePassword, label: "Personal", config: { account: "my.example" } },
      [team]: saved({ accessToken: SHOWN, serverUrl: "https://vault.bitwarden.eu" }),
      [SecretProviderId.make("self")]: saved({
        accessToken: "",
        serverUrl: "https://vault.example.test/bw",
      }),
      [SecretProviderId.make("other")]: {
        kind: SecretProviderKind.make("vault"),
        label: "Other",
      },
    });
    expect(rows.map((row) => [row.id, row.form, row.detail, row.tokenMissing])).toEqual([
      ["personal", "one_password", "1Password", false],
      ["team", "bitwarden", "Bitwarden Secrets Manager · EU cloud", false],
      ["self", "bitwarden", "Bitwarden Secrets Manager · vault.example.test", true],
      ["other", "unsupported", "Unsupported provider (vault)", false],
    ]);
    expect(JSON.stringify(rows)).not.toContain("my.example");
  });

  it("opens a 1Password provider whose config no longer decodes as unsupported", () => {
    expect(secretProviderForm({ kind: onePassword, label: "x", config: { account: "-x" } })).toBe(
      "unsupported",
    );
    expect(secretProviderForm(saved({}))).toBe("bitwarden");
  });
});

describe("planOnePassword", () => {
  it("adds a provider keyed by its name", () => {
    expect(
      planOnePassword({ name: "My Vault", account: " my.1password.example " }, new Set(), {
        mode: "add",
      }),
    ).toEqual({
      kind: "ok",
      id: "my-vault",
      config: {
        kind: "one_password",
        label: "My Vault",
        config: { account: "my.1password.example" },
      },
    });
  });

  it("takes a generic id for a name with no Latin letters, and refuses a taken one", () => {
    expect(
      planOnePassword({ name: "Личный", account: "acct" }, new Set(["one-password"]), {
        mode: "add",
      }),
    ).toMatchObject({ kind: "ok", id: "one-password-2" });
    expect(
      planOnePassword({ name: "Personal", account: "acct" }, new Set(["personal"]), {
        mode: "add",
      }),
    ).toEqual({ kind: "invalid", issues: { name: "A secret provider with this name exists." } });
  });

  it("keeps its id on an edit and checks the account", () => {
    const config = { kind: onePassword, label: "Personal", config: { account: "acct" } };
    expect(onePasswordDraft(config)).toEqual({ name: "Personal", account: "acct" });
    expect(
      planOnePassword({ name: "Renamed", account: "acct" }, new Set(["personal"]), {
        mode: "edit",
        id: personal,
        config,
      }),
    ).toMatchObject({ kind: "ok", id: "personal", config: { label: "Renamed" } });
    expect(planOnePassword({ name: "", account: "has space" }, new Set(), { mode: "add" })).toEqual(
      {
        kind: "invalid",
        issues: {
          name: "Enter a name.",
          account: "1Password account must be a shorthand, sign-in address, or ID with no spaces.",
        },
      },
    );
    expect(planOnePassword({ name: "x", account: "" }, new Set(), { mode: "add" })).toEqual({
      kind: "invalid",
      issues: { account: "Enter the 1Password account." },
    });
  });
});

describe("planBitwarden", () => {
  it("adds a provider for Bitwarden's US cloud by default", () => {
    expect(planBitwarden(draft, new Set(), { mode: "add" })).toEqual({
      kind: "ok",
      id: "team",
      config: saved({ accessToken: TOKEN }),
    });
  });

  it("sets the EU cloud's address, or a self-hosted one without its trailing slash", () => {
    expect(planBitwarden({ ...draft, region: "eu" }, new Set(), { mode: "add" })).toMatchObject({
      config: { config: { accessToken: TOKEN, serverUrl: "https://vault.bitwarden.eu" } },
    });
    expect(
      planBitwarden(
        { ...draft, region: "self-hosted", serverUrl: "  https://vault.example.test/bw//  " },
        new Set(),
        { mode: "add" },
      ),
    ).toMatchObject({
      config: { config: { accessToken: TOKEN, serverUrl: "https://vault.example.test/bw" } },
    });
  });

  it("reports every field that blocks a new provider", () => {
    expect(
      planBitwarden(
        {
          name: "",
          region: "self-hosted",
          serverUrl: "http://vault.example.test",
          accessToken: "",
        },
        new Set(),
        { mode: "add" },
      ),
    ).toEqual({
      kind: "invalid",
      issues: {
        name: "Enter a name.",
        serverUrl:
          "Bitwarden server URL must be an https:// address, such as https://vault.bitwarden.eu.",
        accessToken: "Enter the machine account's access token.",
      },
    });
    expect(
      planBitwarden({ ...draft, region: "self-hosted", serverUrl: " " }, new Set(), {
        mode: "add",
      }),
    ).toEqual({
      kind: "invalid",
      issues: { serverUrl: "Enter your Bitwarden server's address." },
    });
  });

  it("refuses text that is not a machine account access token, the shown placeholder too", () => {
    for (const accessToken of ["user.00000000-0000-4000-8000-000000000000", "hunter2", SHOWN]) {
      expect(planBitwarden({ ...draft, accessToken }, new Set(), { mode: "add" })).toEqual({
        kind: "invalid",
        issues: {
          accessToken:
            "This is not a machine account access token. Paste the one Bitwarden showed when you created it.",
        },
      });
    }
  });

  it("keeps the stored token on an edit that leaves the field empty", () => {
    const config = saved({ accessToken: SHOWN, serverUrl: "https://vault.bitwarden.eu" });
    expect(bitwardenDraft(config)).toEqual({
      name: "Team",
      region: "eu",
      serverUrl: "",
      accessToken: "",
    });
    expect(
      planBitwarden({ ...bitwardenDraft(config), name: "Renamed" }, new Set(["team"]), {
        mode: "edit",
        id: team,
        config,
      }),
    ).toEqual({
      kind: "ok",
      id: "team",
      config: {
        kind: bitwarden,
        label: "Renamed",
        config: { accessToken: SHOWN, serverUrl: "https://vault.bitwarden.eu" },
      },
    });
  });

  it("asks for the token again when the server changes, as the server drops the stored one", () => {
    const config = saved({ accessToken: SHOWN });
    const target = { mode: "edit", id: team, config } as const;
    expect(planBitwarden({ ...bitwardenDraft(config), region: "eu" }, new Set(), target)).toEqual({
      kind: "invalid",
      issues: {
        accessToken:
          "Enter the access token again: a stored token is only sent to the server it was saved for.",
      },
    });
    expect(
      planBitwarden(
        { ...bitwardenDraft(config), region: "eu", accessToken: TOKEN },
        new Set(),
        target,
      ),
    ).toMatchObject({ kind: "ok" });
  });

  it("tells when an edit moves a stored token's provider to another server", () => {
    const config = saved({ accessToken: SHOWN, serverUrl: "https://vault.example.test/bw" });
    const same = bitwardenDraft(config);
    expect(bitwardenServerChanged(same, config)).toBe(false);
    expect(
      bitwardenServerChanged({ ...same, serverUrl: "https://vault.example.test/bw/" }, config),
    ).toBe(false);
    expect(bitwardenServerChanged({ ...same, region: "eu" }, config)).toBe(true);
    expect(bitwardenServerChanged({ ...same, region: "eu" }, saved({ accessToken: "" }))).toBe(
      false,
    );
  });

  it("asks for a token when none is stored", () => {
    const config = saved({ accessToken: "" });
    expect(
      planBitwarden(bitwardenDraft(config), new Set(), { mode: "edit", id: team, config }),
    ).toEqual({
      kind: "invalid",
      issues: { accessToken: "Enter the machine account's access token." },
    });
  });
});

describe("secretProvidersOnServer", () => {
  it("follows the server's feature flag, and needs a server that saves them", () => {
    expect(
      secretProvidersOnServer({
        featureFlags: { secretProviders: true },
        secretProviderSettings: true,
      }),
    ).toBe("on");
    expect(secretProvidersOnServer({ featureFlags: { secretProviders: true } })).toBe("outdated");
    expect(secretProvidersOnServer({ secretProviderSettings: true })).toBe("off");
  });
});

describe("secretProviderUses", () => {
  it("names the agent variables that read from a provider and counts the other settings", () => {
    const settings = {
      providerInstances: {
        codex: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Work",
          environment: [
            {
              name: "OPENAI_API_KEY",
              value: { provider: team, reference: "bws://x" },
              sensitive: true,
            },
            { name: "PLAIN", value: "x", sensitive: false },
          ],
        },
        kiro: {
          driver: ProviderDriverKind.make("kiro"),
          environment: [
            {
              name: "KIRO_API_KEY",
              value: { provider: personal, reference: "op://a/b/c" },
              sensitive: true,
            },
          ],
        },
      },
      cloudSpeechCredentials: { openai: { provider: team, reference: "bws://y" } },
    } as unknown as ServerSettings;
    expect(secretProviderUses(settings, team)).toEqual({
      variables: ["Work · OPENAI_API_KEY"],
      others: 1,
    });
    expect(secretProviderUses(settings, personal)).toEqual({
      variables: ["Kiro · KIRO_API_KEY"],
      others: 0,
    });
  });
});
