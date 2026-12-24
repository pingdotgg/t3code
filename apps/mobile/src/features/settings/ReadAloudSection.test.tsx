import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type ReadAloudSettings,
} from "@t3tools/contracts/readAloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { SheetProps } from "../../components/ui/Sheet.types";
import { ReadAloudSection } from "./ReadAloudSection";

const mocks = vi.hoisted(() => ({
  settings: null as ReadAloudSettings | null,
  failures: 0,
  saved: [] as unknown[],
  questions: [] as string[],
  connection: { environmentId: "voice-host" },
  playback: { id: null, status: "idle" },
}));
vi.mock("../../state/environmentSymbol", () => ({
  useEnvironmentSymbol: () => () => "server.rack",
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsJumpTarget: (props: { children: ReactNode }) => props.children,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({ readAloud: mocks.settings }),
}));
// Its provider logo loads Expo's image module, which this test environment does not run.
vi.mock("./OpenRouterSignIn", () => ({
  useOpenRouterSignIn: () => ({ phase: "idle", problem: null, leave() {} }),
  OpenRouterSignInSection: () => null,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
  useEnvironmentSymbol: () => () => "server.rack",
}));
vi.mock("./components/SettingsSelectRow", () => ({ SettingsSelectRow: () => null }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (patch: { readAloud: ReadAloudSettings }) => {
    mocks.settings = patch.readAloud;
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [{ environmentId: "voice-host", label: "Voice host" }] }),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  usePreparedConnection: () => Option.some(mocks.connection),
}));
vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Keyboard: { dismiss() {} },
}));
vi.mock("../../components/ui/ListInputRow", () => ({
  ListInputRow: (props: {
    label?: string;
    accessibilityLabel?: string;
    value: string;
    onChangeText(value: string): void;
  }) => (
    <input
      aria-label={props.accessibilityLabel ?? props.label}
      value={props.value}
      onInput={(event) => props.onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("expo-speech", () => ({ getAvailableVoicesAsync: async () => [] }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (props: { children?: ReactNode; problem?: string }) => (
    <section>
      {props.children}
      {props.problem ? <p role="alert">{props.problem}</p> : null}
    </section>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/ListToggleRow", () => ({ ListToggleRow: () => null }));
vi.mock("../../components/ui/SheetFormScrollView", () => ({
  SheetFormScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: (props: SheetProps) =>
    props.open === false ? null : (
      <div>
        {props.children}
        {props.confirm ? (
          <button disabled={props.confirm.disabled} onClick={props.confirm.onPress}>
            {props.confirm.label}
          </button>
        ) : null}
        <button onClick={props.onCloseRequest}>Close</button>
      </div>
    ),
}));
vi.mock("../read-aloud/playback", () => ({
  readAloudController: { subscribe: () => () => {}, getSnapshot: () => mocks.playback, stop() {} },
}));
vi.mock("@t3tools/client-runtime/voice-input", () => ({
  getSpeechSynthesisModels: () => "catalog",
  getCloudSpeechKeys: () => "keys",
  setCloudSpeechKey: (_prepared: unknown, _provider: unknown, key: unknown) => ({ key }),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string) => mocks.questions.push(title),
}));
vi.mock("../voice-input/voiceDestination", () => ({
  runSpeech: async (operation: string | { key: unknown }) => {
    if (operation === "catalog")
      return { ...EMPTY_SPEECH_SYNTHESIS_CATALOG, apiKeyProvider: "xai" };
    if (operation === "keys") return { openai: false, xai: true, elevenlabs: true };
    if (mocks.failures-- > 0) throw new Error("key operation failed");
    if (typeof operation === "object") mocks.saved.push(operation.key);
  },
}));

async function mount() {
  await using cleanup = new AsyncDisposableStack();
  const reactGlobal = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
  };
  const previous = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
  reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  cleanup.defer(() => {
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup.defer(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      host.remove();
    }
  });
  await act(async () => root.render(<ReadAloudSection />));
  const owned = cleanup.move();
  return {
    host,
    async [Symbol.asyncDispose]() {
      await owned.disposeAsync();
    },
  };
}

async function click(host: HTMLElement, label: string) {
  const button = [...host.querySelectorAll("button")].find((entry) => entry.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

it("keeps a sk-typed-key-0123456789 until the environment has saved it", async () => {
  mocks.settings = {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "xai",
    environmentId: EnvironmentId.make("voice-host"),
  };
  mocks.failures = 1;
  await using screen = await mount();
  const field = () => screen.host.querySelector<HTMLInputElement>('input[aria-label="API key"]');
  await click(screen.host, "Speech API key");
  await act(async () => {
    field()!.value = "sk-typed-key-0123456789";
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(screen.host, "Close");
  expect(mocks.questions).toEqual(["Discard changes?"]);
  await click(screen.host, "Save");
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain("Could not save");
  expect(field()!.value).toBe("sk-typed-key-0123456789");
  await click(screen.host, "Save");
  expect(mocks.saved).toEqual(["sk-typed-key-0123456789"]);
  expect(field()).toBeNull();
});
