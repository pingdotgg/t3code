import * as Exit from "effect/Exit";
import { describe, expect, it } from "vite-plus/test";

import type { TeamRelayAccount } from "./account.ts";
import {
  createTeamRelayAccountController,
  type TeamRelayAccountControllerDeps,
} from "./controller.ts";
import { TEAM_RELAY_SESSION_TOKEN } from "./managedRelay.ts";
import type { PendingTruSphereSignIn } from "./signIn.ts";

const CONFIG = {
  relayUrl: "https://chat.example.test",
  truSphereUrl: "https://trusphere.example.test",
  returnUrl: "trucode://auth/trusphere-return",
};

const ACCOUNT_PAT: TeamRelayAccount = {
  secretKey: "1".repeat(64),
  personId: "person-pat",
  displayName: "Pat Lee",
  relayUrl: CONFIG.relayUrl,
};

const ACCOUNT_SAM: TeamRelayAccount = {
  secretKey: "2".repeat(64),
  personId: "person-sam",
  displayName: "Sam Chen",
  relayUrl: CONFIG.relayUrl,
};

const makePending = (secretKey: string, state: string): PendingTruSphereSignIn => ({
  config: { relayUrl: CONFIG.relayUrl, truSphereUrl: CONFIG.truSphereUrl },
  secretKey,
  state,
  clientSessionId: "session-1",
  codeVerifier: "verifier-1",
  returnUrl: CONFIG.returnUrl,
});

function createHarness(overrides: Partial<TeamRelayAccountControllerDeps> = {}) {
  let current: TeamRelayAccount | null = null;
  let stored: TeamRelayAccount | null = null;
  let loaded = false;
  let session: {
    readonly accountId: string;
    readonly readClerkToken: () => Promise<string | null>;
  } | null = null;
  let owner: string | null = null;
  let relayHidden = false;
  let onboardingCleared = 0;
  const onboarded: Array<string> = [];
  const cleaned: Array<string> = [];
  const restored: Array<string> = [];
  const revoked: Array<string> = [];

  const deps: TeamRelayAccountControllerDeps = {
    getConfig: () => CONFIG,
    getCurrentAccount: () => current,
    setCurrentAccount: (account) => {
      current = account;
    },
    setLoaded: (value) => {
      loaded = value;
    },
    setManagedSession: (value) => {
      session = value;
    },
    setRelayEnvironmentsHidden: (value) => {
      relayHidden = value;
    },
    loadStoredAccount: async () => stored,
    saveStoredAccount: async (account) => {
      stored = account;
    },
    deleteStoredAccount: async () => {
      stored = null;
    },
    loadDataOwner: async () => owner,
    saveDataOwner: async (accountId) => {
      owner = accountId;
    },
    startSignIn: async () =>
      Exit.succeed({
        pending: makePending(ACCOUNT_PAT.secretKey, "state-1"),
        authorizeUrl: "https://trusphere.example.test/api/v1/auth/relay/start?state=state-1",
      }),
    openBrowserAuth: async () => ({
      type: "success",
      url: `${CONFIG.returnUrl}?code=one-time&state=state-1`,
    }),
    finishSignIn: async () => Exit.succeed(ACCOUNT_PAT),
    revokeKey: async (account) => {
      revoked.push(account.personId);
    },
    restoreDrafts: async (accountId) => {
      restored.push(accountId);
    },
    cleanUpAccountData: async (accountId) => {
      cleaned.push(accountId);
    },
    requestOnboarding: (accountId) => {
      onboarded.push(accountId);
    },
    clearOnboarding: () => {
      onboardingCleared += 1;
    },
    ...overrides,
  };

  return {
    controller: createTeamRelayAccountController(deps),
    state: () => ({
      current,
      stored,
      loaded,
      session,
      owner,
      relayHidden,
      onboardingCleared,
      onboarded,
      cleaned,
      restored,
      revoked,
    }),
    seed: (account: TeamRelayAccount) => {
      current = account;
      stored = account;
      owner = account.personId;
    },
    /** The account's data is on the phone, but its key is gone: a sign-out that was cut short. */
    leaveDataOf: (accountId: string) => {
      owner = accountId;
    },
  };
}

describe("createTeamRelayAccountController", () => {
  it("completes browser PKCE sign-in, persists securely, and activates the relay session", async () => {
    const h = createHarness();
    const result = await h.controller.signIn();

    expect(result).toEqual({ ok: true, account: ACCOUNT_PAT });
    const s = h.state();
    expect(s.current).toEqual(ACCOUNT_PAT);
    expect(s.stored).toEqual(ACCOUNT_PAT);
    expect(s.loaded).toBe(true);
    expect(s.session?.accountId).toBe("person-pat");
    expect(await s.session?.readClerkToken()).toBe(TEAM_RELAY_SESSION_TOKEN);
    expect(s.restored).toEqual(["person-pat"]);
    expect(s.onboarded).toEqual(["person-pat"]);
  });

  it("cleans up the previous person's environments and revokes their key when switching accounts", async () => {
    const h = createHarness({
      startSignIn: async () =>
        Exit.succeed({
          pending: makePending(ACCOUNT_SAM.secretKey, "state-2"),
          authorizeUrl: "https://trusphere.example.test/api/v1/auth/relay/start?state=state-2",
        }),
      openBrowserAuth: async () => ({
        type: "success",
        url: `${CONFIG.returnUrl}?code=two&state=state-2`,
      }),
      finishSignIn: async () => Exit.succeed(ACCOUNT_SAM),
    });
    h.seed(ACCOUNT_PAT);

    const result = await h.controller.signIn();
    expect(result).toEqual({ ok: true, account: ACCOUNT_SAM });
    const s = h.state();
    expect(s.cleaned).toEqual(["person-pat"]);
    expect(s.revoked).toEqual(["person-pat"]);
    expect(s.session?.accountId).toBe("person-sam");
  });

  it("revokes the key, deletes it, and removes environments on sign-out", async () => {
    const h = createHarness();
    h.seed(ACCOUNT_PAT);

    await h.controller.signOut();

    const s = h.state();
    expect(s.current).toBeNull();
    expect(s.stored).toBeNull();
    expect(s.session).toBeNull();
    expect(s.revoked).toEqual(["person-pat"]);
    expect(s.owner).toBeNull();
    expect(s.onboardingCleared).toBe(1);
    expect(s.cleaned).toEqual(["person-pat"]);
  });

  it("wipes credentials on KEY_INACTIVE for the active key while ignoring stale keys", async () => {
    const h = createHarness();
    h.seed(ACCOUNT_SAM);

    h.controller.handleInactiveKey(ACCOUNT_PAT);
    expect(h.state().current).toEqual(ACCOUNT_SAM);
    expect(h.state().cleaned).toEqual([]);

    h.controller.handleInactiveKey(ACCOUNT_SAM);
    // Waits its turn behind the wipe already under way, and finds nothing left to do.
    await h.controller.signOut();
    const s = h.state();
    expect(s.current).toBeNull();
    expect(s.stored).toBeNull();
    expect(s.cleaned).toEqual(["person-sam"]);
  });

  const asSam: Partial<TeamRelayAccountControllerDeps> = {
    finishSignIn: async () => Exit.succeed(ACCOUNT_SAM),
  };

  it("lets nobody else in while the last person's data can't be removed", async () => {
    let blocked = true;
    const cleaned: Array<string> = [];
    const h = createHarness({
      ...asSam,
      cleanUpAccountData: async (accountId) => {
        if (blocked) throw new Error("drafts could not be archived");
        cleaned.push(accountId);
      },
    });
    await h.controller.restore();
    h.seed(ACCOUNT_PAT);

    await expect(h.controller.signOut()).rejects.toThrow();
    expect(h.state().stored).toBeNull();

    expect(await h.controller.signIn()).toMatchObject({ ok: false, error: expect.anything() });
    expect(h.state()).toMatchObject({ current: null, stored: null, session: null });
    // The key Sam just got is no use to anyone, so it doesn't stay valid.
    expect(h.state().revoked).toEqual(["person-pat", "person-sam"]);

    blocked = false;
    expect(await h.controller.signIn()).toEqual({ ok: true, account: ACCOUNT_SAM });
    expect(cleaned).toEqual(["person-pat"]);
  });

  it("finishes a sign-out the app was closed in the middle of", async () => {
    const h = createHarness();
    h.leaveDataOf("person-pat");
    await h.controller.restore();
    expect(h.state()).toMatchObject({
      current: null,
      loaded: true,
      cleaned: ["person-pat"],
      owner: null,
    });
  });

  it("leaves the phone alone when it opens without anyone ever having signed in", async () => {
    const h = createHarness();
    await h.controller.restore();
    expect(h.state()).toMatchObject({ current: null, loaded: true, cleaned: [] });
  });

  it("signs nobody in while the saved account can't be read", async () => {
    const h = createHarness({
      ...asSam,
      loadStoredAccount: async () => {
        throw new Error("locked");
      },
    });
    h.leaveDataOf("person-pat");
    expect(await h.controller.signIn()).toMatchObject({ ok: false, error: expect.anything() });
    expect(h.state()).toMatchObject({ current: null, stored: null, owner: "person-pat" });
  });

  it("keeps the new account when the old key is found inactive during the switch", async () => {
    let releaseCleanup = () => {};
    const cleaning = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let cleanupStarted = () => {};
    const started = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    const h = createHarness({
      ...asSam,
      cleanUpAccountData: async () => {
        cleanupStarted();
        await cleaning;
      },
    });
    await h.controller.restore();
    h.seed(ACCOUNT_PAT);

    const signingIn = h.controller.signIn();
    await started;
    h.controller.handleInactiveKey(ACCOUNT_PAT);
    releaseCleanup();

    expect(await signingIn).toEqual({ ok: true, account: ACCOUNT_SAM });
    // Takes its turn after the stale report, so that has been handled by now.
    await h.controller.signIn();
    expect(h.state()).toMatchObject({
      onboardingCleared: 0,
      current: ACCOUNT_SAM,
      stored: ACCOUNT_SAM,
      owner: "person-sam",
    });
  });

  it("keeps the account when secure storage is only unreadable for now", async () => {
    let locked = true;
    const h = createHarness({
      loadStoredAccount: async () => {
        if (locked) throw new Error("locked");
        return ACCOUNT_PAT;
      },
    });
    await h.controller.restore();
    expect(h.state()).toMatchObject({ current: null, cleaned: [], relayHidden: false });

    locked = false;
    await h.controller.restore();
    expect(h.state()).toMatchObject({ current: ACCOUNT_PAT, relayHidden: false });
  });

  it("reports a browser or storage failure and revokes a key it couldn't save", async () => {
    const noBrowser = createHarness({
      openBrowserAuth: async () => {
        throw new Error("no browser");
      },
    });
    expect(await noBrowser.controller.signIn()).toMatchObject({
      ok: false,
      error: expect.anything(),
    });

    const noStorage = createHarness({
      saveStoredAccount: async () => {
        throw new Error("keychain");
      },
    });
    expect(await noStorage.controller.signIn()).toMatchObject({ ok: false });
    expect(noStorage.state()).toMatchObject({
      current: null,
      owner: null,
      revoked: ["person-pat"],
    });
    // A failed first sign-in leaves no owner behind, so the next launch keeps link-only preferences.
    await noStorage.controller.restore();
    expect(noStorage.state().cleaned).toEqual([]);
  });

  it("finishes a sign-out even when the app was killed during revoke or key deletion failed", async () => {
    let deleteFails = true;
    const failingDelete = createHarness({
      deleteStoredAccount: async () => {
        if (deleteFails) throw new Error("keychain busy");
      },
    });
    await failingDelete.controller.restore();
    failingDelete.seed(ACCOUNT_PAT);

    await expect(failingDelete.controller.signOut()).rejects.toThrow("keychain busy");
    // The stored account is still there, but signing-out was persisted before deletion failed.
    expect(failingDelete.state().stored).toEqual(ACCOUNT_PAT);
    expect(failingDelete.state().current).toBeNull();

    // Next launch finishes the wipe instead of signing Pat back in.
    deleteFails = false;
    const relaunched = createHarness({
      loadStoredAccount: async () => ACCOUNT_PAT,
      loadDataOwner: async () => failingDelete.state().owner,
    });
    await relaunched.controller.restore();
    expect(relaunched.state()).toMatchObject({
      current: null,
      session: null,
      owner: null,
      cleaned: ["person-pat"],
      revoked: ["person-pat"],
    });
  });

  it("deactivates and marks signing-out before waiting on the network revoke", async () => {
    let releaseRevoke = () => {};
    let revokeStarted = () => {};
    const started = new Promise<void>((resolve) => {
      revokeStarted = resolve;
    });
    const h = createHarness({
      revokeKey: async () => {
        revokeStarted();
        await new Promise<void>((resolve) => {
          releaseRevoke = resolve;
        });
      },
    });
    await h.controller.restore();
    h.seed(ACCOUNT_PAT);

    const signingOut = h.controller.signOut();
    await started;
    expect(h.state().current).toBeNull();
    expect(h.state().session).toBeNull();
    expect(h.state().owner).toBe("signing-out:person-pat");

    releaseRevoke();
    await signingOut;
    expect(h.state().owner).toBeNull();
  });

  it("does not restore a signed-out person when the next sign-in fails to save", async () => {
    let stored: TeamRelayAccount | null = ACCOUNT_PAT;
    let owner: string | null = ACCOUNT_PAT.personId;
    let deleteFails = true;
    let saveFails = true;
    const h = createHarness({
      ...asSam,
      loadStoredAccount: async () => stored,
      saveStoredAccount: async (account) => {
        if (saveFails) throw new Error("keychain full");
        stored = account;
      },
      deleteStoredAccount: async () => {
        if (deleteFails) throw new Error("keychain busy");
        stored = null;
      },
      loadDataOwner: async () => owner,
      saveDataOwner: async (accountId) => {
        owner = accountId;
      },
    });
    await h.controller.restore();
    expect(h.state().current).toEqual(ACCOUNT_PAT);

    await expect(h.controller.signOut()).rejects.toThrow("keychain busy");
    expect(owner).toBe("signing-out:person-pat");
    expect(stored).toEqual(ACCOUNT_PAT);

    // While Pat's key still can't be deleted, Sam's sign-in refuses to overwrite signing-out:pat.
    expect(await h.controller.signIn()).toMatchObject({ ok: false });
    expect(owner).toBe("signing-out:person-pat");

    // Once delete succeeds, Pat's key is gone before owner changes, even if saving Sam fails.
    deleteFails = false;
    expect(await h.controller.signIn()).toMatchObject({ ok: false });
    expect(stored).toBeNull();

    // Relaunch never signs Pat back in.
    saveFails = false;
    const relaunched = createHarness({
      loadStoredAccount: async () => stored,
      loadDataOwner: async () => owner,
      saveDataOwner: async (accountId) => {
        owner = accountId;
      },
    });
    await relaunched.controller.restore();
    expect(relaunched.state().current).toBeNull();
    expect(owner).toBeNull();
  });

  it("refuses to overwrite an active owner when sign-out lost both the marker write and key delete", async () => {
    let stored: TeamRelayAccount | null = ACCOUNT_PAT;
    let owner: string | null = ACCOUNT_PAT.personId;
    let markerFails = true;
    let deleteFails = true;
    const h = createHarness({
      ...asSam,
      loadStoredAccount: async () => stored,
      saveStoredAccount: async () => {
        throw new Error("keychain full");
      },
      deleteStoredAccount: async () => {
        if (deleteFails) throw new Error("keychain busy");
        stored = null;
      },
      loadDataOwner: async () => owner,
      saveDataOwner: async (accountId) => {
        if (markerFails) throw new Error("marker busy");
        owner = accountId;
      },
    });
    await h.controller.restore();
    await expect(h.controller.signOut()).rejects.toThrow("keychain busy");
    expect(owner).toBe(ACCOUNT_PAT.personId);
    expect(h.state().relayHidden).toBe(true);

    // Next sign-in still requires deleting Pat's key before replacing the plain owner marker.
    markerFails = false;
    expect(await h.controller.signIn()).toMatchObject({ ok: false });
    expect(owner).toBe(ACCOUNT_PAT.personId);

    deleteFails = false;
    expect(await h.controller.signIn()).toMatchObject({ ok: false });
    expect(stored).toBeNull();
  });

  it("does not clear link-only preferences when a first sign-in crashed before saving", async () => {
    const h = createHarness({
      loadDataOwner: async () => "signing-in:person-pat",
    });
    await h.controller.restore();
    expect(h.state()).toMatchObject({
      current: null,
      cleaned: [],
      owner: null,
    });
  });
});
