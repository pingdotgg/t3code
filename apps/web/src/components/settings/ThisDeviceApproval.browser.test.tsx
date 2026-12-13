import { RegistryContext } from "@effect/atom-react";
import { sha256 } from "@noble/hashes/sha2";
import { elevationPasswordWords } from "@t3tools/client-runtime/elevation";
import type { PendingElevationRequest } from "@t3tools/client-runtime/state/elevation";
import {
  decodeElevationBase64Url,
  elevationComparisonCode,
  ElevationKeyId,
  ElevationRequestId,
  EnvironmentId,
  isElevationUnattestedDevice,
  type ElevationDevice,
  type ElevationStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import vectorsJson from "../../../../../packages/contracts/test-vectors/device-approval.json" with { type: "json" };
import { deferredReply, fakeElevationAtoms } from "../../../test/fakeElevation";
import { render } from "../../../test/render";
import { enrollThisBrowser, virtualAuthenticator } from "../../../test/virtualPasskey";
import { browserElevationApproverSource } from "../../state/browserElevationApprover";
import { ElevationAtomsContext } from "../../state/elevation";
import { useElevationApprover, type ElevationApprover } from "../../state/elevationApprover";
import { useElevationSidebarStore } from "../elevation/elevationSidebarStore";
import { ThisDeviceApproval } from "./ThisDeviceApproval";

const environmentId = EnvironmentId.make("env-settings");
const words = elevationPasswordWords("linux", "oracle");
const enrolledAt = DateTime.makeUnsafe("2026-11-02T10:00:00Z");
const phone: ElevationDevice = {
  keyId: ElevationKeyId.make("cGhvbmUta2V5LWlkLTAwMA"),
  label: "Galaxy Z Fold",
  securityLevel: "strongbox",
  kind: "phone",
  enrolledAt,
  lastUsedAt: null,
};
const on: ElevationStatus = {
  user: "kgriset",
  supported: true,
  ready: true,
  ownsApprovals: true,
  setupOutsideT3: false,
  helperInstalled: true,
  checks: [],
  plannedChanges: [],
  devices: [phone],
};
const off: ElevationStatus = {
  ...on,
  ready: false,
  ownsApprovals: false,
  helperInstalled: false,
  devices: [],
  plannedChanges: [{ path: "/etc/pam.d/sudo", summary: "add T3's approval line" }],
};

let fake = fakeElevationAtoms();

function setup() {
  fake = fakeElevationAtoms();
  useElevationSidebarStore.setState({ setupRequested: null, claimed: null });
  return AtomRegistry.make();
}

/** The key the last Add device call sent; a browser's is never attested. */
function enrolledDevice() {
  const device = fake.replies.enroll.mock.lastCall?.[0].input.device;
  if (device === undefined || !isElevationUnattestedDevice(device)) {
    throw new Error("Expected an unattested Add device call");
  }
  return device;
}

function Harness(props: {
  readonly status: ElevationStatus;
  readonly approver?: ElevationApprover;
}) {
  const approver = useElevationApprover(environmentId);
  const shown = props.approver ?? approver;
  return shown === null ? null : (
    <ThisDeviceApproval
      environmentId={environmentId}
      machine="oracle"
      words={words}
      status={props.status}
      approver={shown}
    />
  );
}

const harness = (
  registry: AtomRegistry.AtomRegistry,
  status: ElevationStatus,
  approver?: ElevationApprover,
) => (
  <RegistryContext.Provider value={registry}>
    <ElevationAtomsContext value={fake.atoms}>
      <Harness status={status} {...(approver === undefined ? {} : { approver })} />
    </ElevationAtomsContext>
  </RegistryContext.Provider>
);

const thisBrowser = (keyId: ElevationKeyId): ElevationDevice => ({
  keyId,
  label: "Chrome on Mac",
  securityLevel: "software",
  kind: "browser",
  enrolledAt,
  lastUsedAt: null,
});

/** The key this browser keeps for the machine, as the card and Settings read it. */
const storedKeyId = () => browserElevationApproverSource.get(environmentId)?.keyId ?? null;

/** The pending request the helper's sudo raises, as the client decodes it. */
function pendingRequest(
  requestId: string,
  payload: { argv?: readonly string[]; enrollKey?: Uint8Array },
): PendingElevationRequest {
  return {
    environmentId,
    request: { requestId: ElevationRequestId.make(requestId), threadId: null } as never,
    decoded: Result.succeed({
      // The approver signs only bytes that decode; these stand in for the helper's sudo.
      bytes: decodeElevationBase64Url(vectorsJson.payloads[0]!.payload)!,
      payload: { kind: "sudo", command: { argv: payload.argv ?? [] } },
      view: {
        kind: "sudo",
        enroll:
          payload.enrollKey === undefined
            ? null
            : { label: "Chrome on Mac", publicKey: payload.enrollKey },
      },
    }) as never,
  };
}

describe("ThisDeviceApproval", () => {
  it("starts setup once when a card asked for it", async () => {
    const registry = setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    useElevationSidebarStore.getState().requestSetup(environmentId);
    await using screen = await render(harness(registry, on));

    await expect
      .element(screen.getByText("Approve on Galaxy Z Fold if it shows the same code:"))
      .toBeVisible();
    expect(fake.replies.enroll).toHaveBeenCalledTimes(1);
    // A later visit to Settings doesn't start it again.
    expect(useElevationSidebarStore.getState().setupRequested).toBeNull();
  });

  it("sets this browser up when a phone confirms the same code", async () => {
    const registry = setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    const enrolled = deferredReply<ElevationStatus>();
    fake.replies.enroll.mockReturnValue(enrolled.reply);
    await using screen = await render(harness(registry, on));
    await expect.element(screen.getByText("Approve here with a passkey.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Set up" }));

    await expect
      .element(screen.getByText("Approve on Galaxy Z Fold if it shows the same code:"))
      .toBeVisible();
    const device = enrolledDevice();
    expect(device).toMatchObject({
      label: "Chrome on Mac",
      webauthn: { rpId: "localhost", origin: window.location.origin },
    });
    expect(device.webauthn?.authenticatorData).toEqual(expect.any(String));
    const publicKey = decodeElevationBase64Url(device.publicKey) ?? new Uint8Array();
    await expect
      .element(screen.getByText(elevationComparisonCode(sha256(publicKey))))
      .toBeVisible();

    enrolled.resolve(on);
    const keyId = ElevationKeyId.make(storedKeyId() ?? "");
    await screen.rerender(harness(registry, { ...on, devices: [phone, thisBrowser(keyId)] }));
    await expect
      .element(screen.getByText("Admin requests from agents now come here too."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Remove" })).toBeVisible();
  });

  it("turns approval on with the machine's password when nothing approves yet", async () => {
    const registry = setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    fake.replies.install.mockReturnValue(Effect.succeed({ type: "installed", status: off }));
    await using screen = await render(harness(registry, off));
    await expect.element(screen.getByText("What changes on oracle")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Set up" }));
    await userEvent.type(screen.getByPlaceholder("oracle password"), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(fake.replies.install.mock.lastCall?.[0].input).toMatchObject({
      password: "hunter2",
      device: { label: "Chrome on Mac" },
    });
    const keyId = ElevationKeyId.make(storedKeyId() ?? "");
    await screen.rerender(harness(registry, { ...on, devices: [thisBrowser(keyId)] }));
    await expect
      .element(screen.getByText("Admin requests from agents now come here."))
      .toBeVisible();
  });

  it("denies its own Add device request and forgets the key when setup is cancelled", async () => {
    const registry = setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    await using screen = await render(harness(registry, on));
    await userEvent.click(screen.getByRole("button", { name: "Set up" }));
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    const device = enrolledDevice();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    registry.set(fake.pending, [
      pendingRequest("req-enroll", {
        enrollKey: decodeElevationBase64Url(device.publicKey) ?? new Uint8Array(),
      }),
    ]);
    await vi.waitFor(() =>
      expect(fake.replies.respond.mock.lastCall?.[0].input).toEqual({
        requestId: "req-enroll",
        decision: "deny",
      }),
    );
    await expect.element(screen.getByRole("button", { name: "Set up" })).toBeEnabled();
  });

  it("removes this browser by approving its own revoke with the passkey", async () => {
    const registry = setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    const { keyId } = await enrollThisBrowser(environmentId);
    const revoked = deferredReply<ElevationStatus>();
    fake.replies.revoke.mockReturnValue(revoked.reply);
    await using screen = await render(
      harness(registry, { ...on, devices: [phone, thisBrowser(keyId)] }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await expect
      .element(screen.getByText("This browser stops approving on oracle. Galaxy Z Fold still can."))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(fake.replies.revoke.mock.lastCall?.[0].input).toEqual({ keyId });

    registry.set(fake.pending, [
      pendingRequest("req-revoke", {
        argv: ["/usr/local/libexec/t3-elevation", "revoke", "--user", "kgriset", "--key-id", keyId],
      }),
    ]);
    await vi.waitFor(() =>
      expect(fake.replies.respond.mock.lastCall?.[0].input).toMatchObject({
        requestId: "req-revoke",
        decision: "approve",
        keyId,
        alg: "webauthn-es256",
      }),
    );
    revoked.resolve({ ...on, devices: [phone] });
    await vi.waitFor(() => expect(storedKeyId()).toBeNull());
  });

  it("disables Set up and says why where this browser can't hold a passkey", async () => {
    const registry = setup();
    const safari: ElevationApprover = {
      kind: "browser",
      label: "Safari on Mac",
      computerName: null,
      keyId: null,
      unavailableReason:
        "Safari only saves passkeys that sync to your other devices, so it can't approve.",
      sign: vi.fn(),
      createKey: vi.fn(),
      forget: vi.fn(),
    };
    await using screen = await render(harness(registry, on, safari));
    await expect.element(screen.getByText(/Safari only saves passkeys that sync/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Set up" })).toBeDisabled();
  });
});
