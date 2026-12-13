import {
  decodeElevationBase64Url,
  ElevationError,
  ElevationKeyId,
  ElevationRequestId,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";

import vectorsJson from "../../../../../packages/contracts/test-vectors/device-approval.json" with { type: "json" };

import { fakeElevationAtoms } from "../../../test/fakeElevation";
import { ElevationAtomsContext } from "../../state/elevation";
import { render, stubGlobal } from "../../../test/render";
import { enrollThisBrowser, virtualAuthenticator } from "../../../test/virtualPasskey";
import { ElevationPendingCard, type ElevationSignable } from "./ElevationPendingCard";

const environmentId = EnvironmentId.make("env-card");
const requestId = ElevationRequestId.make("req-card");
// The approver signs only bytes that decode, as the card renders only from them.
const bytes = decodeElevationBase64Url(vectorsJson.payloads[0]!.payload)!;
const PHONE_KEY = ElevationKeyId.make("cGhvbmUta2V5LWlkLTAwMA");

let fake = fakeElevationAtoms();

function setup() {
  fake = fakeElevationAtoms();
}

function card(
  props: {
    readonly environmentId?: EnvironmentId;
    readonly signable?: ElevationSignable | null;
    readonly enrollKey?: Uint8Array | null;
    readonly ended?: { kind: "approved"; text: string } | null;
  } = {},
) {
  return (
    <ElevationAtomsContext value={fake.atoms}>
      <ElevationPendingCard
        environmentId={props.environmentId ?? environmentId}
        requestId={requestId}
        threadId={null}
        explanation="Restart the deploy service"
        agent={null}
        headline="“Restart the deploy service”"
        enrollKey={props.enrollKey ?? null}
        command={null}
        facts={[]}
        warnings={[]}
        decodeFailure={null}
        changes={null}
        signable={props.signable === undefined ? { bytes, keyIds: [PHONE_KEY] } : props.signable}
        ended={props.ended ?? null}
      />
    </ElevationAtomsContext>
  );
}

const respondedWith = () => fake.replies.respond.mock.lastCall?.[0];

describe("ElevationPendingCard", () => {
  it("approves with this browser's passkey where the machine accepts its key", async () => {
    setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    const { keyId } = await enrollThisBrowser(environmentId);
    await using screen = await render(card({ signable: { bytes, keyIds: [PHONE_KEY, keyId] } }));
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("Approved");
    expect(respondedWith()).toMatchObject({
      environmentId,
      input: { requestId, decision: "approve", keyId, alg: "webauthn-es256" },
    });
    expect(screen.getByRole("button", { name: "Deny" }).query()).toBeNull();
  });

  it("denies, naming this browser, when the passkey prompt is cancelled", async () => {
    setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    const { keyId } = await enrollThisBrowser(environmentId);
    await commands.setVirtualAuthenticator({ userVerified: false });
    await using screen = await render(card({ signable: { bytes, keyIds: [keyId] } }));
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await expect.element(screen.getByText("Denied")).toBeVisible();
    expect(respondedWith()?.input).toEqual({ requestId, decision: "deny", keyId });
  });

  it("closes the prompt when another device answers, and says who did", async () => {
    setup();
    await using _authenticator = await virtualAuthenticator(environmentId);
    const { keyId } = await enrollThisBrowser(environmentId);
    await commands.setVirtualAuthenticator({ presence: false });
    const signable = { bytes, keyIds: [keyId] };
    await using screen = await render(card({ signable }));
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await expect.element(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    await screen.rerender(
      card({ signable, ended: { kind: "approved", text: "Approved on Galaxy Z Fold" } }),
    );
    await expect.element(screen.getByText("Approved on Galaxy Z Fold")).toBeVisible();
    expect(screen.getByRole("alert").query()).toBeNull();
    expect(fake.replies.respond).not.toHaveBeenCalled();
  });

  it("shows the card's outcome, not an error, when its approval lost the race", async () => {
    setup();
    fake.replies.respond.mockReturnValue(
      Effect.fail(new ElevationError({ reason: "already_resolved" })),
    );
    await using screen = await render(card());
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(respondedWith()?.input).toEqual({ requestId, decision: "deny" });
    await screen.rerender(card({ ended: { kind: "approved", text: "Approved on Galaxy Z Fold" } }));
    await expect.element(screen.getByText("Approved on Galaxy Z Fold")).toBeVisible();
    expect(screen.getByRole("alert").query()).toBeNull();
  });

  it("offers to set this browser up where it isn't an approver, except on Add device", async () => {
    setup();
    await using screen = await render(card());
    await expect.element(screen.getByText("Approve on your phone")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Set up this browser" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Approve" }).query()).toBeNull();

    await screen.rerender(card({ enrollKey: new Uint8Array(65) }));
    await expect.element(screen.getByText("Approve on your phone")).toBeVisible();
    expect(screen.getByRole("button", { name: "Set up this browser" }).query()).toBeNull();
  });

  it("goes back to the phone, saying why, when this Mac's key can't sign now", async () => {
    setup();
    const keyId = ElevationKeyId.make("bWFjLWtleS1pZC0wMDAwMA");
    // Its own environment: the desktop's approver remembers each machine's key state.
    const macEnvironmentId = EnvironmentId.make("env-card-mac");
    const never = () => new Promise<never>(() => {});
    using _bridge = stubGlobal("desktopBridge", {
      deviceApproval: {
        getState: async () => ({
          supported: true,
          keyId,
          unavailable: "lid_closed",
          model: "MacBook Pro",
          computerName: null,
        }),
        createKey: never,
        sign: never,
        abort: async () => {},
        forget: async () => {},
      },
    });
    await using screen = await render(
      card({ environmentId: macEnvironmentId, signable: { bytes, keyIds: [keyId] } }),
    );
    await expect.element(screen.getByText("Touch ID needs the lid open")).toBeVisible();
    expect(screen.getByRole("button", { name: "Approve" }).query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(respondedWith()?.input).toEqual({ requestId, decision: "deny", keyId });
  });
});
