import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  cancelPausedConnectPhoneSignIn,
  clearPendingPhoneSignInReturn,
  closeConnectPhone,
  connectPhoneDialogAtom,
  consumePhoneSignInForOnboarding,
  openConnectPhone,
  pauseConnectPhoneForSignIn,
  resumeConnectPhoneAfterSignIn,
} from "./phoneConnectFlow";

const envId = EnvironmentId.make("env-studio");

afterEach(() => {
  closeConnectPhone();
});

describe("phoneConnectFlow", () => {
  it("pauses for sign-in, suppresses general onboarding once, and resumes with the same computer", () => {
    openConnectPhone(envId);
    pauseConnectPhoneForSignIn({
      requestedEnvironmentId: envId,
      explicitSelection: true,
      previousAccountId: null,
    });

    const pending = appAtomRegistry.get(connectPhoneDialogAtom);
    expect(pending).toEqual({
      kind: "awaiting-sign-in",
      requestedEnvironmentId: envId,
      explicitSelection: true,
      previousAccountId: null,
    });

    expect(consumePhoneSignInForOnboarding()).toBe(true);
    if (pending?.kind === "awaiting-sign-in") {
      resumeConnectPhoneAfterSignIn(pending);
    }
    expect(appAtomRegistry.get(connectPhoneDialogAtom)).toEqual({
      kind: "open",
      requestedEnvironmentId: envId,
      explicitSelection: true,
    });

    // Subsequent ordinary sign-ins are not suppressed.
    expect(consumePhoneSignInForOnboarding()).toBe(false);
  });

  it("clears pending return state when cancelled or superseded by an unrelated sign-in", () => {
    pauseConnectPhoneForSignIn({
      requestedEnvironmentId: envId,
      explicitSelection: true,
      previousAccountId: null,
    });
    clearPendingPhoneSignInReturn();
    expect(appAtomRegistry.get(connectPhoneDialogAtom)).toBeNull();
    expect(consumePhoneSignInForOnboarding()).toBe(false);
  });

  it("restores setup for the selected computer and clears pending return on modal cancel", () => {
    pauseConnectPhoneForSignIn({
      requestedEnvironmentId: envId,
      explicitSelection: true,
      previousAccountId: null,
    });
    cancelPausedConnectPhoneSignIn(null);
    expect(appAtomRegistry.get(connectPhoneDialogAtom)).toEqual({
      kind: "open",
      requestedEnvironmentId: envId,
      explicitSelection: true,
    });
    expect(consumePhoneSignInForOnboarding()).toBe(false);
  });
});
