import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { pingActivity } from "@t3tools/client-runtime/state/ping-sidebar";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import type { PingStateEntries } from "@t3tools/contracts/pingState";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi, onTestFinished } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../../test/render";
import { useDraftBuffer } from "./PingDraftsComposer";

const id = "g:general";
const offline = Atom.make(false);
const documentAtom = Atom.make<PingStateEntries<"drafts"> | null>(null);
const save = vi.fn(async () => []);
const warnDraft = vi.fn();

function Composer() {
  const activity = useAtomValue(pingActivity("test"));
  const doc = useAtomValue(documentAtom);
  const session = useAtomValue(offline)
    ? AsyncResult.failure<never, string>(Cause.fail("offline"))
    : AsyncResult.initial<never>();
  const { current, changeDraft } = useDraftBuffer(
    { me: "me", people: [], channels: [], confidentialPeers: [], confidentialMode: false },
    activity.drafts,
    id,
    "",
    [],
    doc === null ? undefined : (doc[id] ?? null),
    { saveDrafts: save, warnDraft, drafts: !sessionDeniesScope(session, "settings:write") },
  );
  return (
    <>
      <input value={current.text} onChange={(event) => changeDraft({ text: event.target.value })} />
      <button onClick={() => changeDraft({ text: "", attachments: [], picked: [] })}>Send</button>
    </>
  );
}

const loaded = (text: string, updatedAt: number) => ({
  [id]: { id, updatedAt, value: { text, updatedAt, attachments: [] } },
});
async function setup() {
  save.mockClear();
  warnDraft.mockClear();
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const view = await render(
    <RegistryContext.Provider value={registry}>
      <Composer />
    </RegistryContext.Provider>,
  );
  return { registry, view, box: page.getByRole("textbox") };
}

it("keeps typing before a snapshot local, and follows remote drafts again after send", async () => {
  const { registry, view, box } = await setup();
  await using _ = view;
  await userEvent.fill(box, "typing");
  await userEvent.tab();
  expect(save).not.toHaveBeenCalled();
  registry.set(documentAtom, loaded("unseen", 7));
  await expect.element(box).toHaveValue("typing");
  await page.getByRole("button").click();
  registry.set(documentAtom, loaded("from desktop", 9));
  await expect.element(box).toHaveValue("from desktop");
  expect(save).not.toHaveBeenCalled();
});

it("keeps the last seen version and text while the permission lookup is unavailable", async () => {
  const { registry, view, box } = await setup();
  await using _ = view;
  registry.set(documentAtom, loaded("base", 7));
  await expect.element(box).toHaveValue("base");
  await userEvent.fill(box, "editing");
  registry.set(offline, true);
  await expect.element(box).toHaveValue("editing");
  await expect.poll(() => save.mock.calls.length).toBe(1);
  expect(save).toHaveBeenCalledWith([expect.objectContaining({ expectedUpdatedAt: 7 })]);
});

it("recovers an unsynced conflict after reopening a conversation in a fresh registry", async () => {
  {
    const { registry, view, box } = await setup();
    await using _ = view;
    await userEvent.fill(box, "keep this edit");
    registry.set(documentAtom, loaded("newer elsewhere", 9));
    await expect.poll(() => warnDraft.mock.calls.length).toBeGreaterThan(0);
  }
  const { registry, view, box } = await setup();
  await using _ = view;
  registry.set(documentAtom, loaded("newer elsewhere", 9));
  await expect.element(box).toHaveValue("keep this edit");
  await page.getByRole("button").click();
  await expect.element(box).toHaveValue("newer elsewhere");
});
