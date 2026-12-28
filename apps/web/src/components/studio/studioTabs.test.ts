import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { confirmDialogsFor } from "~/confirmDialog";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

import { registerStudioConnection } from "./studioConnections";
import { studioSession, studioTabAppId, studioTabScope, useStudioStore } from "./studioStore";
import {
  chooseStudioTab,
  markStudioTabUsed,
  openStudioTab,
  studioScopeIsDirty,
} from "./studioTabs";

const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const panel = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
const scopeOf = (surfaceId: string) => studioTabScope(ref, surfaceId);

beforeEach(() => {
  useStudioStore.setState({ sessions: {} });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    terminalObservationsByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
});

describe("chooseStudioTab", () => {
  it("prefers the selected tab, then the latest showing the app, then the latest", () => {
    const store = useRightPanelStore.getState();
    expect(chooseStudioTab(ref)).toBeNull();
    const vector = store.openStudio(ref);
    const photo = store.openStudio(ref);
    const plain = store.openStudio(ref);
    useStudioStore.getState().selectApp(scopeOf(vector), "vectorcraft");
    useStudioStore.getState().selectApp(scopeOf(photo), "photocraft");
    useStudioStore.getState().selectApp(scopeOf(plain), "photocraft");
    expect(chooseStudioTab(ref, "vectorcraft")?.id).toBe(plain);

    store.openDevice(ref, { hostId: "h", deviceId: "d", platform: "ios", name: "Phone" });
    // Never shown: tab order decides.
    expect(chooseStudioTab(ref)?.id).toBe(plain);
    markStudioTabUsed(scopeOf(vector));
    markStudioTabUsed(scopeOf(photo));
    expect(chooseStudioTab(ref)?.id).toBe(photo);
    expect(chooseStudioTab(ref, "vectorcraft")?.id).toBe(vector);
    expect(chooseStudioTab(ref, "photocraft")?.id).toBe(photo);
  });
});

describe("shared Studio tabs", () => {
  it("opens a new document in the thread's own tab, not in one shared with it", async () => {
    const owner = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-B"));
    const store = useRightPanelStore.getState();
    const sharedId = store.openStudio(owner);
    store.shareStudio(owner, sharedId, ref);
    store.openStudio(ref, sharedId);
    expect(chooseStudioTab(ref)?.id).toBe(sharedId);
    expect(chooseStudioTab(ref, undefined, true)).toBeNull();

    await openStudioTab(ref, {
      appId: "photocraft",
      document: { environmentId: "env-1", cwd: "/ws", relativePath: "a.png" },
    });
    const own = panel().surfaces.find(
      (surface) => surface.kind === "studio" && !("owner" in surface && surface.owner),
    );
    expect(own).toBeDefined();
    expect(own?.id).not.toBe(sharedId);
    expect(
      studioSession(useStudioStore.getState().sessions, studioTabScope(owner, sharedId)).document,
    ).toBeNull();
  });
});

describe("openStudioTab", () => {
  it("adds a tab only when the thread has none, and reuses it after", async () => {
    await expect(openStudioTab(ref, { appId: "vectorcraft" })).resolves.toBe(true);
    const [tab] = panel().surfaces;
    expect(tab?.kind).toBe("studio");
    await openStudioTab(ref, {
      appId: "photocraft",
      document: { environmentId: "env-1", cwd: "/ws", relativePath: "a.png" },
    });
    expect(panel().surfaces).toEqual([tab]);
    expect(studioSession(useStudioStore.getState().sessions, scopeOf(tab!.id))).toMatchObject({
      appId: "photocraft",
      document: { relativePath: "a.png" },
    });
  });

  it("asks before discarding unsaved work, and keeps it when declined", async () => {
    const dialogs = confirmDialogsFor(globalThis.window);
    const unsubscribe = dialogs.subscribe(() => {});
    const tab = useRightPanelStore.getState().openStudio(ref);
    const scope = scopeOf(tab);
    useStudioStore.getState().selectApp(scope, "vectorcraft");
    const unregister = registerStudioConnection(scope, {
      connection: { open() {}, saved() {}, signIn() {}, request: async () => null, dispose() {} },
      status: { appId: "vectorcraft", documentPath: null, dirty: true, files: true, api: false },
    });
    const appOf = () => studioSession(useStudioStore.getState().sessions, scope).appId;
    const answer = async (opening: Promise<boolean>, confirmed: boolean) => {
      // The dialog opens once its copy has loaded.
      if (dialogs.read().status !== "confirming") {
        await new Promise<void>((resolve) => {
          const stop = dialogs.subscribe(() => {
            if (dialogs.read().status !== "confirming") return;
            stop();
            resolve();
          });
        });
      }
      const shown = dialogs.read();
      expect(shown).toMatchObject({ message: "VectorCraft has unsaved changes. Discard them?" });
      dialogs.respond(shown, confirmed);
      dialogs.completeClose(dialogs.read());
      return opening;
    };

    // The app the tab already shows discards nothing, so nothing is asked.
    await expect(openStudioTab(ref, { appId: "vectorcraft" })).resolves.toBe(true);
    expect(dialogs.read().status).toBe("idle");

    await expect(answer(openStudioTab(ref, { appId: "photocraft" }), false)).resolves.toBe(false);
    expect(appOf()).toBe("vectorcraft");
    await expect(answer(openStudioTab(ref, { appId: "photocraft" }), true)).resolves.toBe(true);
    expect(appOf()).toBe("photocraft");
    expect(panel().surfaces).toHaveLength(1);

    unregister();
    expect(studioScopeIsDirty(scope)).toBe(false);
    unsubscribe();
  });
});

describe("studioStore", () => {
  it("moves a thread's app saved before multi-tab to its migrated tab", async () => {
    const { storage, name } = useStudioStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: { sessions: { "env-1:thread-A": { appId: "vectorcraft" } } },
      version: 1,
    });
    await useStudioStore.persist.rehydrate();
    // rightPanelStore migrates that thread's old `studio` tab to this id.
    const { sessions } = useStudioStore.getState();
    expect(studioTabAppId(sessions, "studio:env-1:thread-A")).toBe("vectorcraft");
    expect(studioTabAppId(sessions, "studio:other")).toBe("photocraft");
  });
});
