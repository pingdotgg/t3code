import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { render, act } from "../../../test/render";
import { HermesArchiveView } from "./HermesArchive";

const read = vi.fn();
const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const viewer = (profileId: string, environmentId = local, allowed = true) => (
  <HermesArchiveView
    environmentId={environmentId}
    profileId={profileId}
    allowed={allowed}
    read={read}
  />
);
const sessionId = "a".repeat(64);
const sessions = {
  _tag: "Success",
  value: {
    entries: [{ id: sessionId, kind: "session", text: "Private session", recordedAt: null }],
    more: false,
  },
};
it("drops old archive results after switching profiles, changing servers or losing permissions", async () => {
  const late = Promise.withResolvers<typeof sessions>();
  read.mockReturnValueOnce(late.promise).mockResolvedValue(sessions);
  await using screen = await render(viewer("a"));
  const open = screen.getByRole("button", { name: "Conversations" });
  const privateSession = screen.getByRole("button", { name: "Private session" });
  await open.click();
  await screen.rerender(viewer("b"));
  await act(async () => {
    late.resolve(sessions);
    await late.promise;
  });
  await expect.element(privateSession).not.toBeInTheDocument();
  await open.click();
  await expect.element(privateSession).toBeVisible();
  await screen.rerender(viewer("b", remote));
  await expect.element(privateSession).not.toBeInTheDocument();
  await open.click();
  await expect.element(privateSession).toBeVisible();
  read.mockResolvedValueOnce({
    _tag: "Success",
    value: {
      entries: [{ id: "message", kind: "user", text: "<img src=private>", recordedAt: null }],
      more: false,
    },
  });
  await privateSession.click();
  await expect.element(screen.getByText("<img src=private>")).toBeVisible();
  expect(read).toHaveBeenLastCalledWith({
    environmentId: remote,
    input: { profileId: "b", view: "messages", sessionId, offset: 0 },
  });
  await screen.rerender(viewer("b", remote, false));
  await expect.element(open).not.toBeInTheDocument();
  await screen.rerender(viewer("b", remote));
  await expect.element(open).toBeVisible();
  await expect.element(screen.getByText("<img src=private>")).not.toBeInTheDocument();
});
