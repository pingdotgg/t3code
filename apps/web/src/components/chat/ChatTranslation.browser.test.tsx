import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type TranslateChatTextInput,
  TextGeneratorError,
} from "@t3tools/contracts";
import { RegistryProvider } from "@effect/atom-react";
import type { TranslationRoute } from "~/state/chatTranslation";
import type { Atom, AtomRegistry } from "effect/reactivity";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { ChatTranslation, TranslateMessageButton } from "./ChatTranslation";
import { HiddenThreadContext } from "./backgroundThread";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import "~/index.css";

vi.mock("~/env", () => ({ isElectron: true }));
vi.mock("~/state/primaryEnvironment", async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null) };
});
vi.mock("~/state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const connected = Atom.make("connected");
  const offline = Atom.make("disconnected");
  return {
    environmentPresentations: {
      connectionPhaseAtom: (id: string) => (id === "offline" ? offline : connected),
    },
  };
});
const translate = vi.hoisted(() =>
  vi.fn<(input: TranslateChatTextInput) => Effect.Effect<string, TextGeneratorError>>(),
);
const translateStream = vi.hoisted(() =>
  vi.fn<(input: TranslateChatTextInput) => Stream.Stream<string, TextGeneratorError>>(),
);
const sentTo = vi.hoisted(() => vi.fn<(host: EnvironmentId) => void>());
const fixtureAtoms = vi.hoisted(() => ({}) as { sourcePermission: Atom.Writable<boolean> });
const beforeSend = vi.hoisted(() => vi.fn<(registry: AtomRegistry.AtomRegistry) => void>());
vi.mock("@t3tools/client-runtime/rpc", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/rpc")>()),
  requestGuarded: (_tag: string, input: TranslateChatTextInput) => translate(input),
  runStreamGuarded: (_tag: string, input: TranslateChatTextInput) => translateStream(input),
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  fixtureAtoms.sourcePermission = Atom.make(true);
  type Input = TranslateChatTextInput & {
    route: TranslationRoute;
    onProgress?: (text: string) => void;
  };
  return {
    ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
    createEnvironmentRpcCommand: (
      _runtime: unknown,
      command: {
        execute: (
          input: Input,
          registry: AtomRegistry.AtomRegistry,
          id: EnvironmentId,
        ) => Effect.Effect<string, TextGeneratorError>;
      },
    ) => ({
      permissionAtom: (id: string) =>
        id === "guest" ? denied : id === "revocable" ? fixtureAtoms.sourcePermission : allowed,
      run: (
        registry: AtomRegistry.AtomRegistry,
        { input, environmentId }: { input: Input; environmentId: EnvironmentId },
      ) => {
        beforeSend(registry);
        sentTo(environmentId);
        return command.execute(input, registry, environmentId);
      },
    }),
  };
});
vi.mock("~/state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } = await import("@t3tools/contracts");
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    chatTranslation: {
      ...DEFAULT_SERVER_SETTINGS.chatTranslation,
      selection: { instanceId: ProviderInstanceId.make("translator"), model: "example" },
    },
    textGenerators: {
      translator: {
        kind: "openaiCompatible",
        baseUrl: "https://model.test",
        enabled: true,
        apiKey: "",
      },
    },
  };
  const config = Atom.make({ settings, chatTranslationAvailable: true });
  const googleConfig = Atom.make({
    settings: {
      ...settings,
      chatTranslation: {
        ...settings.chatTranslation,
        useGoogleCloud: true,
        googleApiKey: "••••••",
      },
    },
    chatTranslationAvailable: true,
  });
  const unavailable = Atom.make({ settings });
  const unconfigured = Atom.make({
    settings: DEFAULT_SERVER_SETTINGS,
    chatTranslationAvailable: true,
  });
  return {
    primaryServerKeybindingsAtom: Atom.make([]),
    serverEnvironment: {
      configValueAtom: (id: string) =>
        id === "google"
          ? googleConfig
          : id === "old-server"
            ? unavailable
            : id === "unconfigured"
              ? unconfigured
              : config,
    },
  };
});
vi.mock("~/state/session", async () => {
  const { Atom } = await import("effect/reactivity");
  const session = Atom.family((id: string) => Atom.make({ sessionId: id + "-session" }));
  return { environmentSession: { sessionStateValueAtom: session } };
});

const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
function Fixture({
  current = thread,
  host = "desktop",
  hidden = false,
}: { current?: typeof thread; host?: string | null; hidden?: boolean } = {}) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  return (
    <RegistryProvider
      key={host}
      initialValues={[[localEnvironmentIdAtom, host ? EnvironmentId.make(host) : null]]}
    >
      <HiddenThreadContext value={hidden}>
        <ChatTranslation thread={current}>
          <div ref={setViewport}>
            <p data-assistant-citation-source="message-1">Before selected after</p>
            <TranslateMessageButton text="Before selected after" />
            <AssistantSelectionToolbar
              viewport={viewport}
              threadRef={current}
              isWorking={false}
              onCite={undefined}
            />
          </div>
        </ChatTranslation>
      </HiddenThreadContext>
    </RegistryProvider>
  );
}

function controllableStream() {
  let target: Queue.Queue<string, TextGeneratorError | Cause.Done> | null = null;
  const stream = Stream.callback<string, TextGeneratorError>((queue) =>
    Effect.sync(() => {
      target = queue;
    }),
  );
  return {
    ready: () => target !== null,
    stream,
    push: (chunk: string) => {
      if (target) Queue.offerUnsafe(target, chunk);
    },
    end: () => {
      if (target) Queue.endUnsafe(target);
    },
    fail: (error: TextGeneratorError) => {
      if (target) Queue.failCauseUnsafe(target, Cause.fail(error));
    },
  };
}

it("translates the highlighted passage, streams chunks, and keeps a previous result on retry failure", async () => {
  const first = controllableStream();
  translate.mockReset();
  translateStream.mockReset().mockReturnValueOnce(first.stream);
  await using screen = await render(<Fixture />);
  const highlight = () =>
    act(() => {
      const node = screen.getByText("Before selected after", { exact: true }).element().firstChild!;
      const range = document.createRange();
      range.setStart(node, 7);
      range.setEnd(node, 15);
      const native = window.getSelection()!;
      native.removeAllRanges();
      native.addRange(range);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
      document.dispatchEvent(new Event("selectionchange"));
    });
  await highlight();
  await userEvent.click(page.getByRole("button", { name: "Translate", exact: true }));
  await vi.waitFor(() => expect(first.ready()).toBe(true));
  first.push("译");
  await expect.element(page.getByText("译", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("status")).toHaveTextContent("Translating…");
  first.push("文");
  first.end();
  await expect.element(page.getByText("译文", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("status")).not.toBeInTheDocument();
  expect(sentTo).toHaveBeenLastCalledWith("desktop");
  expect(translate).not.toHaveBeenCalled();
  expect(translateStream.mock.calls[0]?.[0]).not.toHaveProperty("route");
  expect(translateStream.mock.calls[0]?.[0]).not.toHaveProperty("onProgress");
  expect(translateStream.mock.calls[0]?.[0]).toMatchObject({
    text: "selected",
    targetLanguage: DEFAULT_SERVER_SETTINGS.chatTranslation.targetLanguage,
  });
  await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
  await highlight();
  await userEvent.click(page.getByRole("button", { name: "Translate", exact: true }));
  await expect.element(page.getByText("译文", { exact: true })).toBeVisible();
  expect(translateStream).toHaveBeenCalledTimes(1);
  const retry = controllableStream();
  translateStream.mockReturnValueOnce(retry.stream);
  await userEvent.click(page.getByRole("button", { name: "Retranslate" }));
  await vi.waitFor(() => expect(retry.ready()).toBe(true));
  retry.push("残缺");
  await expect.element(page.getByText("残缺", { exact: true })).toBeVisible();
  retry.fail(new TextGeneratorError({ detail: "offline" }));
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(page.getByText("译文", { exact: true })).toBeVisible();
  translateStream.mockReturnValue(Stream.fromArray(["English ", "result"]));
  await userEvent.fill(page.getByRole("textbox", { name: "Target language" }), "English");
  await userEvent.click(page.getByRole("button", { name: "Translate", exact: true }));
  await expect.element(page.getByText("English result")).toBeVisible();
  expect(translateStream.mock.lastCall?.[0]).toMatchObject({
    text: "selected",
    targetLanguage: "English",
  });
  await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "Translate entire reply" }));
  await expect.element(page.getByText("English result")).toBeVisible();
  expect(translateStream.mock.lastCall?.[0].text).toBe("Before selected after");
  await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
  await highlight();
  const selectionAction = page.getByRole("button", { name: "Translate", exact: true });
  await expect.element(selectionAction).toBeVisible();
  await screen.rerender(
    <Fixture current={{ ...thread, environmentId: EnvironmentId.make("other") }} />,
  );
  expect(selectionAction.query()).toBeNull();
});

it("explains a missing model, hides unsupported environments, and cancels outstanding requests", async () => {
  const interrupted = vi.fn();
  translate.mockReset();
  translateStream
    .mockReset()
    .mockReturnValue(
      Stream.fromEffect(Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(interrupted)))),
    );
  const current = (id: string) => ({
    environmentId: EnvironmentId.make(id),
    threadId: ThreadId.make("cancel"),
  });
  await using screen = await render(<Fixture current={current("old-server")} />);
  const button = screen.getByRole("button", { name: "Translate entire reply" });
  await expect.element(button).not.toBeInTheDocument();
  for (const id of ["guest", "offline"]) {
    await screen.rerender(<Fixture current={current(id)} />);
    await expect.element(button).not.toBeInTheDocument();
  }
  await screen.rerender(<Fixture current={current("env")} host={null} />);
  await userEvent.click(button);
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Translation is unavailable on this Desktop. Open settings");
  await screen.rerender(<Fixture current={current("env")} host="unconfigured" />);
  await userEvent.click(button);
  await expect
    .element(page.getByRole("link", { name: "Open settings" }))
    .toHaveAttribute("href", "/settings/translation");
  expect(translateStream).not.toHaveBeenCalled();
  await screen.rerender(<Fixture current={current("env")} />);
  await userEvent.click(button);
  await expect.element(page.getByRole("status")).toHaveTextContent("Translating…");
  await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
  await vi.waitFor(() => expect(interrupted).toHaveBeenCalledOnce());
  await userEvent.click(button);
  await expect.element(page.getByRole("status")).toHaveTextContent("Translating…");
  await screen.rerender(<Fixture current={current("env")} hidden />);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.rerender(<Fixture current={current("env")} />);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(interrupted).toHaveBeenCalledTimes(2);
});

it("opens a Google translation from a reply and attributes cached results", async () => {
  translateStream.mockReset();
  translate.mockReset().mockReturnValue(Effect.succeed("Google result"));
  await using screen = await render(
    <Fixture
      current={{ ...thread, environmentId: EnvironmentId.make("unconfigured") }}
      host="google"
    />,
  );
  const button = screen.getByRole("button", { name: "Translate entire reply with Google" });
  await userEvent.click(button);
  const credit = page.getByRole("link", { name: "Powered by Google Translate" });
  await expect.element(credit).toHaveAttribute("href", "https://translate.google.com/");
  expect(translate.mock.lastCall?.[0].destination).toBe("google-cloud-translation-v2");
  expect(translateStream).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Close", exact: true }));
  await userEvent.click(button);
  await expect.element(credit).toBeVisible();
  expect(translate).toHaveBeenCalledTimes(1);
});

it("checks the source session again before sending text to the local engine", async () => {
  beforeSend.mockClear();
  translate.mockClear();
  translateStream.mockClear();
  await using screen = await render(
    <Fixture current={{ ...thread, environmentId: EnvironmentId.make("revocable") }} />,
  );
  beforeSend.mockImplementationOnce((registry) => {
    registry.set(fixtureAtoms.sourcePermission, false);
  });
  await userEvent.click(screen.getByRole("button", { name: "Translate entire reply" }));
  expect(beforeSend).toHaveBeenCalled();
  expect(translate).not.toHaveBeenCalled();
  expect(translateStream).not.toHaveBeenCalled();
});
