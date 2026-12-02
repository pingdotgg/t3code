import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  peekPairingTokenFromUrl: () => null,
  stripPairingTokenFromUrl: () => undefined,
  submitServerAuthCredential: () => Promise.resolve(),
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => ({ host: "backend.example.com", token: "one-time", label: "" }),
}));

import { HostedPairingRouteSurface, PairingRouteSurface } from "./PairingRouteSurface";

it("sends a link's pairing token only after the user confirms the backend", async () => {
  state.connect.mockReset();
  state.connect.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByText("https://backend.example.com")).toBeVisible();
  expect(state.connect).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add backend" }).click();
  await vi.waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({
      host: "backend.example.com",
      pairingCode: "one-time",
    }),
  );
});

vi.mock("../team/TeamJoinForm", () => ({
  TeamJoinForm: () => <div data-testid="team-join-form">Join form</div>,
}));

it("offers team join first and keeps admin pairing reversible", async () => {
  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "test",
        team: { configured: true, name: "SSH Team" },
      }}
      onAuthenticated={() => {}}
    />,
  );
  await expect.element(screen.getByRole("heading", { name: "Join SSH Team" })).toBeVisible();
  await expect.element(screen.getByTestId("team-join-form")).toBeVisible();
  await screen.getByRole("button", { name: "Admin / Pairing token" }).click();
  await expect.element(screen.getByText("Pairing token", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Join team", exact: true }).click();
  await expect.element(screen.getByTestId("team-join-form")).toBeVisible();
});
