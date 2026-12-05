import {
  SecretProviderId,
  SecretProviderKind,
  type SecretProviderConfig,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import {
  bitwardenProviderFromDraft,
  bitwardenServerLabel,
  draftFromBitwardenProvider,
  readBitwardenProvider,
} from "./BitwardenSecretProvider.logic";

// Obviously fake: the shape of a machine account access token, none of its values.
const TOKEN =
  "0.00000000-0000-4000-8000-000000000000.fakefakefakefakefakefakefake00:ZmFrZWZha2VmYWtlZmFrZQ==";
const SHOWN = "••••••";
const kind = SecretProviderKind.make("bitwarden_secrets_manager");
const team = SecretProviderId.make("team");
const saved = (config: Record<string, unknown>): SecretProviderConfig => ({
  kind,
  label: "Team",
  config,
});
const draft = { name: "Team", region: "us", serverUrl: "", accessToken: TOKEN } as const;

describe("bitwardenProviderFromDraft", () => {
  it("adds a provider keyed by its name, for Bitwarden's US cloud by default", () => {
    expect(bitwardenProviderFromDraft(draft, new Set(), { mode: "add" })).toEqual(
      Result.succeed({ id: "team", config: saved({ accessToken: TOKEN }) }),
    );
  });

  it("sets the EU cloud's address, or a self-hosted one without its trailing slash", () => {
    const eu = bitwardenProviderFromDraft({ ...draft, region: "eu" }, new Set(), { mode: "add" });
    expect(Result.isSuccess(eu) && eu.success.config.config).toEqual({
      accessToken: TOKEN,
      serverUrl: "https://vault.bitwarden.eu",
    });
    const selfHosted = bitwardenProviderFromDraft(
      { ...draft, region: "self-hosted", serverUrl: "  https://vault.example.test/bw//  " },
      new Set(),
      { mode: "add" },
    );
    expect(Result.isSuccess(selfHosted) && selfHosted.success.config.config).toEqual({
      accessToken: TOKEN,
      serverUrl: "https://vault.example.test/bw",
    });
  });

  it("reports every field that blocks a new provider", () => {
    const blocked = bitwardenProviderFromDraft(
      {
        name: "Team",
        region: "self-hosted",
        serverUrl: "http://vault.example.test",
        accessToken: "",
      },
      new Set(["team"]),
      { mode: "add" },
    );
    expect(Result.isFailure(blocked) && Object.keys(blocked.failure).toSorted()).toEqual([
      "accessToken",
      "name",
      "serverUrl",
    ]);
  });

  it("refuses text that is not a machine account access token", () => {
    for (const accessToken of ["user.00000000-0000-4000-8000-000000000000", "hunter2", SHOWN]) {
      const result = bitwardenProviderFromDraft({ ...draft, accessToken }, new Set(), {
        mode: "add",
      });
      expect(Result.isFailure(result) && Object.keys(result.failure)).toEqual(["accessToken"]);
    }
  });

  it("keeps the stored token on an edit that leaves the field empty", () => {
    const provider = saved({ accessToken: SHOWN, serverUrl: "https://vault.bitwarden.eu" });
    const edited = bitwardenProviderFromDraft(
      { ...draftFromBitwardenProvider(provider), name: "Team (EU)" },
      new Set(["team"]),
      { mode: "edit", id: team, provider },
    );
    expect(edited).toEqual(
      Result.succeed({
        id: team,
        config: {
          kind,
          label: "Team (EU)",
          config: { accessToken: SHOWN, serverUrl: "https://vault.bitwarden.eu" },
        },
      }),
    );
  });

  it("asks for the token again when the server changes, as the server drops the stored one", () => {
    const provider = saved({ accessToken: SHOWN });
    const moved = bitwardenProviderFromDraft(
      { ...draftFromBitwardenProvider(provider), region: "eu" },
      new Set(["team"]),
      { mode: "edit", id: team, provider },
    );
    expect(Result.isFailure(moved) && Object.keys(moved.failure)).toEqual(["accessToken"]);
    const typed = bitwardenProviderFromDraft(
      { ...draftFromBitwardenProvider(provider), region: "eu", accessToken: TOKEN },
      new Set(["team"]),
      { mode: "edit", id: team, provider },
    );
    expect(Result.isSuccess(typed)).toBe(true);
  });

  it("asks for a token when none is stored", () => {
    const provider = saved({ accessToken: "" });
    const edited = bitwardenProviderFromDraft(
      draftFromBitwardenProvider(provider),
      new Set(["team"]),
      { mode: "edit", id: team, provider },
    );
    expect(Result.isFailure(edited) && Object.keys(edited.failure)).toEqual(["accessToken"]);
  });
});

describe("readBitwardenProvider", () => {
  it("tells whether a token is stored and which server it reads from, never the token", () => {
    expect(readBitwardenProvider(saved({ accessToken: SHOWN }))).toEqual({
      tokenStored: true,
      serverUrl: undefined,
    });
    expect(
      readBitwardenProvider(saved({ accessToken: "", serverUrl: "https://vault.example.test" })),
    ).toEqual({ tokenStored: false, serverUrl: "https://vault.example.test" });
    expect(
      readBitwardenProvider({
        kind: SecretProviderKind.make("one_password"),
        label: "P",
        config: {},
      }),
    ).toBeUndefined();
  });

  it("names the server for the settings row", () => {
    expect(bitwardenServerLabel(undefined)).toBe("US cloud");
    expect(bitwardenServerLabel("https://vault.bitwarden.eu")).toBe("EU cloud");
    expect(bitwardenServerLabel("https://vault.example.test/bw")).toBe("vault.example.test");
  });
});
