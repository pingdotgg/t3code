import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  dismissProviderStatusBannerForSession,
  getProviderStatusBannerKey,
  getProviderStatusDismissalKey,
  isProviderStatusBannerDismissedForSession,
  shouldShowProviderStatusBanner,
  welcomeSetupFor,
} from "./ProviderStatusBanner";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex-work"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-22T00:00:00Z",
  models: [],
  skills: [],
  slashCommands: [],
  compatibilityAdvisory: {
    status: "unsupported",
    message: "Unsupported version. Use 2.0.0.",
    recommendedVersion: "2.0.0",
    recommendedRange: null,
  },
};

function shownAfterDismissing(dismissed: ServerProvider, shown: ServerProvider): boolean {
  return shouldShowProviderStatusBanner(
    shown,
    getProviderStatusBannerKey(shown) === getProviderStatusBannerKey(dismissed),
  );
}

describe("compatibility banners", () => {
  it("shows and dismisses a warning on a healthy provider, then clears it after policy relaxation", () => {
    expect(shouldShowProviderStatusBanner(provider, false)).toBe(true);
    expect(shownAfterDismissing(provider, provider)).toBe(false);
    expect(shownAfterDismissing(provider, { ...provider, version: "1.0.1" })).toBe(true);
    const relaxed: ServerProvider = {
      ...provider,
      compatibilityAdvisory: {
        ...provider.compatibilityAdvisory!,
        status: "supported",
        message: null,
      },
    };
    expect(getProviderStatusBannerKey(relaxed)).toBeNull();
    expect(getProviderStatusBannerKey({ ...provider, status: "disabled" })).toBeNull();
    expect(
      getProviderStatusBannerKey({
        ...provider,
        compatibilityAdvisory: { ...provider.compatibilityAdvisory!, status: "graceful" },
      }),
    ).toBeNull();
  });
});

describe("pending provider status", () => {
  const checking = (driver: string, installed: boolean, message: string): ServerProvider => {
    const { compatibilityAdvisory: _advisory, ...base } = provider;
    return {
      ...base,
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      installed,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message,
      statusPending: true,
    };
  };
  const placeholders = [
    checking("codex", false, "Codex provider status has not been checked in this session yet."),
    checking(
      "claudeAgent",
      false,
      "Claude provider status has not been checked in this session yet.",
    ),
    checking(
      "opencode",
      false,
      "OpenCode provider status has not been checked in this session yet.",
    ),
    checking("cursor", true, "Checking Cursor SDK availability..."),
    checking("grok", true, "Checking Grok CLI availability..."),
    checking("pi", true, "Checking Pi CLI availability..."),
    checking("muse", true, "Checking Muse Code CLI availability..."),
  ];

  it("shows no banner for a provider that has not been checked yet", () => {
    for (const placeholder of placeholders) {
      expect(getProviderStatusBannerKey(placeholder)).toBeNull();
    }
  });

  it("still shows real results after a check", () => {
    const { statusPending: _pending, ...openCode } = placeholders[2]!;
    const results: ReadonlyArray<ServerProvider> = [
      { ...openCode, status: "error", message: "OpenCode CLI (`opencode`) was not found on PATH." },
      {
        ...openCode,
        installed: true,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Sign in to OpenCode.",
      },
      { ...openCode, installed: true, status: "warning", message: "Could not list models." },
      {
        ...openCode,
        installed: true,
        version: "2.0.3",
        status: "ready",
        auth: { status: "authenticated" },
        compatibilityAdvisory: {
          status: "broken",
          message: "Use 1.14.19.",
          recommendedVersion: "1.14.19",
          recommendedRange: null,
        },
      },
    ];
    for (const result of results) {
      expect(getProviderStatusBannerKey(result)).not.toBeNull();
    }
    expect(
      getProviderStatusBannerKey({ ...openCode, enabled: false, status: "disabled" }),
    ).toBeNull();
  });
});

describe("banner dismissal", () => {
  const { compatibilityAdvisory: _advisory, ...healthy } = provider;
  const failing: ServerProvider = {
    ...healthy,
    instanceId: ProviderInstanceId.make("codex-dismissal"),
    status: "error",
    message: "Could not start Codex CLI.",
  };

  it("keeps a dismissed status hidden in other views until the status changes", () => {
    const key = getProviderStatusDismissalKey("environment-a", failing);
    expect(isProviderStatusBannerDismissedForSession(key)).toBe(false);

    dismissProviderStatusBannerForSession(key);

    expect(
      isProviderStatusBannerDismissedForSession(
        getProviderStatusDismissalKey("environment-a", failing),
      ),
    ).toBe(true);
    expect(
      isProviderStatusBannerDismissedForSession(
        getProviderStatusDismissalKey("environment-a", { ...failing, message: "Codex exited." }),
      ),
    ).toBe(false);
  });
});

describe("welcomeSetupFor", () => {
  it("sends a CLI that was never installed, or a signed-out one, to Welcome when the server can set it up", () => {
    const canSetUp = { canInstall: true, canAuthenticate: true };
    const missing = { installed: false, status: "error", auth: { status: "unknown" } } as const;
    const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;
    expect(welcomeSetupFor({ ...provider, ...missing, setup: canSetUp })).toBe("install");
    expect(welcomeSetupFor({ ...provider, ...signedOut, setup: canSetUp })).toBe("signIn");
    // An older server keeps the usual banner with its PATH advice.
    expect(welcomeSetupFor({ ...provider, ...missing })).toBe(null);
    expect(welcomeSetupFor({ ...provider, ...signedOut })).toBe(null);
    expect(welcomeSetupFor({ ...provider, setup: canSetUp })).toBe(null);
  });

  it("does not offer setup before the provider's first check has finished", () => {
    const notCheckedYet = {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Claude provider status has not been checked in this session yet.",
      setup: { canInstall: true, canAuthenticate: true },
    } as const;
    expect(welcomeSetupFor({ ...provider, ...notCheckedYet })).toBe(null);
  });
});
