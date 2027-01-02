import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSpeechModel, EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import { useState } from "react";
import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { readBrowserClientSettings } from "../../clientPersistenceStorage";
import { recordingMicrophoneIds } from "../../speech/browserMicrophones";
import {
  useEnvironmentSpeechInput,
  useVoiceTranscriptionDestination,
} from "../../speech/useEnvironmentSpeechInput";
import { useEnvironmentScope } from "../../state/session";
import { toastManager } from "../ui/toast";
import {
  SettingsScopeProvider,
  useOptionalSettingsScope,
  useSettingsScope,
} from "./SettingsScopeContext";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";

vi.mock(import("../../speech/useEnvironmentSpeechInput"), { spy: true });
vi.mock(import("../../state/session"), { spy: true });
vi.mock(import("./SettingsScopeContext"), { spy: true });

// The real connection runtime authorizes relay requests with a signed-in cloud session.
vi.mock("../../connection/runtime", async () => {
  const [{ ManagedRelay }, rpc, { RemoteEnvironmentAuthorization }, { Atom }, Effect, Layer] =
    await Promise.all([
      import("@t3tools/client-runtime/relay"),
      import("@t3tools/client-runtime/rpc"),
      import("@t3tools/client-runtime/authorization"),
      import("effect/reactivity"),
      import("effect/Effect"),
      import("effect/Layer"),
    ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mergeAll(
        rpc.layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
        Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
          thumbprint: Effect.succeed("thumbprint"),
          createProof: () => Effect.succeed("proof"),
        }),
        Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
          authorizeDpopHttp: ({ expectedEnvironmentId }) =>
            Effect.succeed({
              environmentId: expectedEnvironmentId,
              label: "MacBook Pro",
              httpBaseUrl: window.location.origin,
              httpAuthorization: {
                _tag: "Dpop",
                accessToken: "relay-access-token",
                expiresAtEpochMs: 4_102_444_800_000,
              },
            }),
        }),
      ),
    ),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each([{ cpu: null, accelerated: 2.1 }])(
  "uses the destination environment's benchmark tier across switches with measurements %j",
  async (secondsPer30s) => {
    const target = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("voice-local"),
      label: "Local CPU",
      httpBaseUrl: window.location.origin,
      wsBaseUrl: "ws://localhost",
    });
    const local: PreparedConnection = {
      ...target,
      target,
      socketUrl: target.wsBaseUrl,
      httpAuthorization: null,
    };
    const remote: PreparedConnection = {
      environmentId: EnvironmentId.make("voice-remote"),
      label: "Remote GPU",
      httpBaseUrl: "https://voice.example.test",
      socketUrl: "wss://voice.example.test/ws",
      httpAuthorization: { _tag: "Bearer", token: "test-token" },
      target: new BearerConnectionTarget({
        environmentId: EnvironmentId.make("voice-remote"),
        label: "Remote GPU",
        connectionId: "remote",
      }),
    };
    let prepared = local;
    const remoteStatus = deferred<Response>();
    const remoteRequested = deferred<void>();
    const status = {
      supported: true,
      state: "ready",
      modelId: "both",
      model: "Bilingual",
      size: 100,
      supportsStreaming: true,
      supportsTranslation: false,
      acceleration: "auto",
      modelUnloadTimeout: "never",
      gpuDevices: [],
      benchmarkTier: "cpu",
    } satisfies EnvironmentSpeechStatus;
    const model: EnvironmentSpeechModel = {
      id: "both",
      name: "Bilingual",
      description: "",
      size: 100,
      languages: ["en"],
      accuracy: 1,
      speed: 1,
      recommended: true,
      supportsStreaming: false,
      supportsTranslation: false,
      supportsLanguageDetection: false,
      active: false,
      state: "downloadable",
      benchmark: {
        accuracy: { en: { grade: "A-", errorPercent: 4 } },
        secondsPer30s,
      },
    };
    const cpuBenchmark = `Speed: ${secondsPer30s.cpu === undefined ? "update server for this benchmark" : secondsPer30s.cpu === null ? "not benchmarked" : `${secondsPer30s.cpu} s / 30 s`}`;
    const gpuBenchmark = `Speed: ${secondsPer30s.accelerated === null ? "not benchmarked" : `${secondsPer30s.accelerated} s / 30 s`}`;
    const fetch = globalThis.fetch;
    using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      if (url.pathname === "/api/voice/status") {
        if (url.origin === remote.httpBaseUrl) {
          remoteRequested.resolve();
          return remoteStatus.promise;
        }
        return Promise.resolve(Response.json(status));
      }
      if (url.pathname === "/api/voice/models")
        return Promise.resolve(Response.json({ models: [model] }));
      return fetch(input, init);
    });
    await vi.mocked(useVoiceTranscriptionDestination).withImplementation(
      () => ({
        environmentId: prepared.environmentId,
        label: prepared.label,
        grantId: "test",
        prepared,
      }),
      async () => {
        const previous = getClientSettings();
        using cleanup = new DisposableStack();
        cleanup.defer(() => __setClientSettingsForTests(previous));
        __setClientSettingsForTests({ ...previous, speechStreaming: true });
        const panel = () => (
          <SettingsScopeProvider search={{}} onChange={() => {}}>
            <VoiceSettingsPanel />
          </SettingsScopeProvider>
        );
        await using screen = await render(panel());
        // Advanced stays open across destination switches.
        await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
        await expect.element(screen.getByText(cpuBenchmark)).toBeVisible();
        const streaming = screen.getByRole("switch", { name: "Streaming transcription" });
        await expect.element(streaming).toBeEnabled();
        await expect.element(streaming).toBeChecked();
        streaming.element().focus();
        await userEvent.keyboard(" ");
        await vi.waitFor(() => expect(readBrowserClientSettings()?.speechStreaming).toBe(false));
        prepared = remote;
        await screen.rerender(panel());
        await remoteRequested.promise;
        await expect.element(screen.getByText(cpuBenchmark)).not.toBeInTheDocument();
        remoteStatus.resolve(
          Response.json({
            ...status,
            supportsStreaming: false,
            benchmarkTier: "accelerated",
            gpuDevices: [{ id: "gpu", name: "Remote GPU" }],
          }),
        );
        await expect.element(screen.getByText(gpuBenchmark)).toBeVisible();
        await expect.element(streaming).toBeDisabled();
        await expect.element(streaming).not.toBeChecked();
        await expect
          .element(screen.getByText("This model doesn’t support native streaming."))
          .toBeVisible();
        prepared = local;
        await screen.rerender(panel());
        await expect.element(screen.getByText(cpuBenchmark)).toBeVisible();
        await expect.element(screen.getByText(gpuBenchmark)).not.toBeInTheDocument();
        await expect.element(streaming).toBeEnabled();
        await expect.element(streaming).not.toBeChecked();
        streaming.element().focus();
        await userEvent.keyboard(" ");
        await vi.waitFor(() => expect(readBrowserClientSettings()?.speechStreaming).toBe(true));
      },
    );
  },
);

it("tests the selected model after download and preserves its transcript across filters", async () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("voice-filter"),
    label: "Test environment",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = { ...target, target, socketUrl: target.wsBaseUrl, httpAuthorization: null };
  const model: EnvironmentSpeechModel = {
    id: "tiny",
    name: "Tiny",
    description: "",
    size: 100,
    languages: ["en"],
    accuracy: 1,
    speed: 1,
    recommended: false,
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    active: true,
    state: "installed",
  };
  const status = {
    supported: true,
    state: "ready",
    modelId: model.id,
    model: model.name,
    size: model.size,
    supportsStreaming: false,
    supportsTranslation: false,
    acceleration: "cpu",
    benchmarkTier: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
  } satisfies EnvironmentSpeechStatus;
  let installed = false;
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname === "/api/voice/status")
      return Promise.resolve(
        Response.json(installed ? status : { ...status, state: "missing-model" }),
      );
    if (url.pathname === "/api/voice/models/download") {
      installed = true;
      return Promise.resolve(Response.json({ models: [model] }));
    }
    if (url.pathname === "/api/voice/models")
      return Promise.resolve(
        Response.json({
          models: [
            installed ? model : { ...model, state: "downloadable", active: false },
            {
              ...model,
              id: "both",
              name: "Bilingual",
              active: false,
              languages: ["en", "fr", "nb"],
              ...(url.searchParams.has("benchmarks")
                ? {
                    benchmark: {
                      accuracy: {
                        en: { grade: "A-", errorPercent: 4 },
                        fr: { grade: "B+", errorPercent: 5.5 },
                      },
                      secondsPer30s: { accelerated: 2.1, cpu: 5 },
                    },
                  }
                : {}),
            },
          ],
        }),
      );
    return fetch(input, init);
  });
  const transcript = "Keep this transcript.";
  using _scope = vi.mocked(useEnvironmentScope).mockReturnValue(true);
  await vi.mocked(useVoiceTranscriptionDestination).withImplementation(
    () => ({ environmentId: target.environmentId, label: target.label, grantId: "test", prepared }),
    async () => {
      await vi.mocked(useEnvironmentSpeechInput).withImplementation(
        (input) => ({
          available: true,
          rawAudio: false,
          status,
          transcriptionEnvironmentId: target.environmentId,
          transcriptionEnvironmentLabel: target.label,
          setup: {
            open: false,
            step: 0,
            model: null,
            language: null,
            downloading: false,
            catalogFailed: false,
            retryCatalog: null,
            error: null,
            setOpen: () => {},
            download: async () => {},
            cancelDownload: async () => {},
            startRecording: async () => {},
          },
          state: { phase: "idle", error: null, errorAction: null },
          preview: null,
          level: 0,
          recordingStartedAt: null,
          draftHadText: false,
          preparing: false,
          busyElsewhere: false,
          blocksSubmission: false,
          freezesEditor: false,
          start: async () => {
            const text = input.readDraft().text + transcript;
            input.commitDraft(text, { start: text.length, end: text.length });
          },
          submitAfterDictation: () => {},
          stop: async () => {},
          prewarm: () => {},
          bindRecording: () => ({ stop: async () => {}, cancel: () => {} }),
          cancel: () => {},
          skipPostProcessing: () => {},
        }),
        async () => {
          await using screen = await render(
            <SettingsScopeProvider search={{}} onChange={() => {}}>
              <VoiceSettingsPanel />
            </SettingsScopeProvider>,
          );
          const testModel = screen.getByRole("button", { name: "Test model", exact: true });
          // The default view's model line downloads; the browser and its test sit under Advanced.
          const download = screen.getByRole("button", { name: "Download", exact: true });
          await expect.element(download).toBeVisible();
          await expect.element(screen.getByText("Not downloaded", { exact: true })).toBeVisible();
          expect(screen.getByRole("button", { name: "Set up voice input" }).query()).toBeNull();
          await userEvent.click(download);
          await expect.element(screen.getByText("Ready", { exact: true })).toBeVisible();
          await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
          await expect.element(testModel).toBeVisible();
          expect(screen.getByRole("button", { name: "Set up voice input" }).query()).toBeNull();
          await userEvent.click(testModel);
          const result = screen.getByRole("status", { name: "Test transcript" });
          await expect.element(result).toHaveTextContent(transcript);

          const search = screen.getByRole("searchbox", { name: "Search transcription models" });
          await userEvent.fill(search, "no matching model");
          await expect.element(screen.getByText("No models match.")).toBeVisible();
          await userEvent.clear(search);
          const languages = screen.getByRole("button", { name: /^Filter by language/ });
          const languageSearch = screen.getByPlaceholder("Search languages");
          await userEvent.click(languages);
          await userEvent.fill(languageSearch, "bokmal");
          await expect
            .element(
              screen.getByRole("menuitemcheckbox", { name: "Norwegian Bokmål", exact: true }),
            )
            .toBeVisible();
          expect(
            screen.getByRole("menuitemcheckbox", { name: "French", exact: true }).query(),
          ).toBeNull();
          await userEvent.fill(languageSearch, "fr");
          const french = screen.getByRole("menuitemcheckbox", { name: "French", exact: true });
          await userEvent.click(french);
          await userEvent.keyboard("{Escape}");
          await expect.element(screen.getByText("Bilingual", { exact: true })).toBeVisible();
          await expect.element(screen.getByText("B+", { exact: true })).toBeVisible();
          expect(screen.container.querySelector("#transcription-test")).toHaveAttribute("hidden");
          languages.element().focus();
          await userEvent.keyboard("{Enter}");
          await expect.element(languageSearch).toHaveValue("");
          await expect
            .element(screen.getByRole("menuitemcheckbox", { name: "All languages", exact: true }))
            .toBeVisible();
          await expect.element(languageSearch).toHaveFocus();
          await userEvent.keyboard("fr");
          await expect.element(languageSearch).toHaveValue("fr");
          await userEvent.click(french);
          await userEvent.keyboard("{Escape}");
          await expect.element(result).toBeVisible();
          await vi.waitFor(() =>
            expect(
              screen.container.querySelector('[aria-label="Test transcript"]')?.textContent,
            ).toBe(transcript),
          );
          await userEvent.click(screen.getByRole("button", { name: "Close model test" }));
          await expect.element(result).not.toBeInTheDocument();
          await userEvent.click(testModel);
          await vi.waitFor(() => expect(result.element().textContent).toBe(transcript));
        },
      );
    },
  );
});

it("treats a silent model test as a quiet note, not an error to retry", async () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("voice-silence"),
    label: "Test environment",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = { ...target, target, socketUrl: target.wsBaseUrl, httpAuthorization: null };
  const model: EnvironmentSpeechModel = {
    id: "tiny",
    name: "Tiny",
    description: "",
    size: 100,
    languages: ["en"],
    accuracy: 1,
    speed: 1,
    recommended: false,
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    active: true,
    state: "installed",
  };
  const status = {
    supported: true,
    state: "ready",
    modelId: model.id,
    model: model.name,
    size: model.size,
    supportsStreaming: false,
    supportsTranslation: false,
    acceleration: "cpu",
    benchmarkTier: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
  } satisfies EnvironmentSpeechStatus;
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname === "/api/voice/status") return Promise.resolve(Response.json(status));
    if (url.pathname === "/api/voice/models")
      return Promise.resolve(Response.json({ models: [model] }));
    return fetch(input, init);
  });
  using _scope = vi.mocked(useEnvironmentScope).mockReturnValue(true);
  const idle = { phase: "idle", error: null, errorAction: null } as const;
  const silent = {
    phase: "error",
    error: "No speech was detected.",
    errorAction: "retry",
    errorCode: "no-speech",
  } as const;
  await vi.mocked(useVoiceTranscriptionDestination).withImplementation(
    () => ({ environmentId: target.environmentId, label: target.label, grantId: "test", prepared }),
    async () => {
      await vi.mocked(useEnvironmentSpeechInput).withImplementation(
        () => {
          const [state, setState] = useState<VoiceInputState>(idle);
          return {
            available: true,
            rawAudio: false,
            status,
            transcriptionEnvironmentId: target.environmentId,
            transcriptionEnvironmentLabel: target.label,
            setup: {
              open: false,
              step: 0,
              model: null,
              language: null,
              downloading: false,
              catalogFailed: false,
              retryCatalog: null,
              error: null,
              setOpen: () => {},
              download: async () => {},
              cancelDownload: async () => {},
              startRecording: async () => {},
            },
            state,
            preview: null,
            level: 0,
            recordingStartedAt: null,
            draftHadText: false,
            preparing: false,
            busyElsewhere: false,
            blocksSubmission: false,
            freezesEditor: false,
            start: async () => setState(silent),
            submitAfterDictation: () => {},
            stop: async () => {},
            prewarm: () => {},
            bindRecording: () => ({ stop: async () => {}, cancel: () => {} }),
            cancel: () => setState(idle),
            skipPostProcessing: () => {},
          };
        },
        async () => {
          await using screen = await render(
            <SettingsScopeProvider search={{}} onChange={() => {}}>
              <VoiceSettingsPanel />
            </SettingsScopeProvider>,
          );
          await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
          await userEvent.click(screen.getByRole("button", { name: "Test model", exact: true }));
          await expect.element(screen.getByText("No speech heard", { exact: true })).toBeVisible();
          expect(screen.getByRole("button", { name: "Record again" }).query()).toBeNull();
          expect(
            screen.getByRole("button", { name: "Dismiss voice input error" }).query(),
          ).toBeNull();
        },
      );
    },
  );
});

it("keeps a model test recording when the environment disconnects and reconnects", async () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("voice-reconnect"),
    label: "Test environment",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: "ws://localhost",
  });
  const connect = (): PreparedConnection => ({
    ...target,
    target,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
  });
  let prepared: PreparedConnection | null = connect();
  const model: EnvironmentSpeechModel = {
    id: "tiny",
    name: "Tiny",
    description: "",
    size: 100,
    languages: ["en"],
    accuracy: 1,
    speed: 1,
    recommended: false,
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    active: true,
    state: "installed",
  };
  const status = {
    supported: true,
    state: "ready",
    modelId: model.id,
    model: model.name,
    size: model.size,
    supportsStreaming: false,
    supportsTranslation: false,
    acceleration: "cpu",
    benchmarkTier: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
  } satisfies EnvironmentSpeechStatus;
  let statusReads = 0;
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname === "/api/voice/status") {
      statusReads += 1;
      return Promise.resolve(Response.json(status));
    }
    if (url.pathname === "/api/voice/models")
      return Promise.resolve(Response.json({ models: [model] }));
    return fetch(input, init);
  });
  using _permission = vi.mocked(useEnvironmentScope).mockReturnValue(true);
  // The scope targets connected environments only, so it moves to another one meanwhile.
  using _scope = vi.mocked(useOptionalSettingsScope).mockImplementation(() => {
    const context = useSettingsScope();
    const environmentId = prepared?.environmentId ?? EnvironmentId.make("voice-other");
    return { ...context, target: { environmentId } as NonNullable<typeof context.target> };
  });
  using _destination = vi.mocked(useVoiceTranscriptionDestination).mockImplementation(() => ({
    environmentId: target.environmentId,
    label: target.label,
    grantId: "test",
    prepared,
  }));
  const owners = new Set<string>();
  using _speech = vi.mocked(useEnvironmentSpeechInput).mockImplementation((input) => {
    owners.add(input.ownerKey);
    const [state, setState] = useState<VoiceInputState>({
      phase: "idle",
      error: null,
      errorAction: null,
    });
    return {
      available: true,
      rawAudio: false,
      status,
      transcriptionEnvironmentId: target.environmentId,
      transcriptionEnvironmentLabel: target.label,
      setup: {
        open: false,
        step: 0,
        model: null,
        language: null,
        downloading: false,
        catalogFailed: false,
        retryCatalog: null,
        error: null,
        setOpen: () => {},
        download: async () => {},
        cancelDownload: async () => {},
        startRecording: async () => {},
      },
      state,
      preview: null,
      level: 0,
      recordingStartedAt: null,
      draftHadText: false,
      preparing: false,
      busyElsewhere: false,
      blocksSubmission: false,
      freezesEditor: false,
      start: async () => setState({ phase: "recording", error: null, errorAction: null }),
      submitAfterDictation: () => {},
      stop: async () => {
        input.commitDraft("Kept.", { start: 5, end: 5 });
        setState({ phase: "idle", error: null, errorAction: null });
      },
      prewarm: () => {},
      bindRecording: () => ({ stop: async () => {}, cancel: () => {} }),
      cancel: () => {},
      skipPostProcessing: () => {},
    };
  });
  const panel = () => (
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>
  );
  await using screen = await render(panel());
  await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "Test model", exact: true }));
  const stop = screen.getByRole("button", { name: "Stop voice input" });
  await expect.element(stop).toBeVisible();
  prepared = null;
  await screen.rerender(panel());
  await expect.element(stop).toBeVisible();
  const readsBefore = statusReads;
  prepared = connect();
  await screen.rerender(panel());
  await vi.waitFor(() => expect(statusReads).toBeGreaterThan(readsBefore));
  await userEvent.click(stop);
  await expect
    .element(screen.getByRole("status", { name: "Test transcript" }))
    .toHaveTextContent("Kept.");
  expect(owners.size).toBe(1);
});

it("loads relay models using the server tier", async () => {
  const target = new RelayConnectionTarget({
    environmentId: EnvironmentId.make("voice-relay"),
    label: "MacBook Pro",
  });
  const prepared = {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: window.location.origin,
    socketUrl: "ws://localhost",
    httpAuthorization: {
      _tag: "Dpop" as const,
      accessToken: "stale-access-token",
      expiresAtEpochMs: 4_102_444_800_000,
    },
    target,
  };
  const model = {
    id: "gpu",
    name: "GPU pick",
    description: "",
    size: 100,
    languages: ["en"],
    benchmark: {
      accuracy: { en: { grade: "A", errorPercent: 4 } },
      secondsPer30s: { cpu: 20, accelerated: 1 },
    },
    accuracy: 1,
    speed: 1,
    recommended: false,
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    active: false,
    state: "downloadable",
  } satisfies EnvironmentSpeechModel;
  const status = {
    supported: true,
    state: "missing-model",
    modelId: model.id,
    model: model.name,
    size: model.size,
    supportsStreaming: false,
    supportsTranslation: false,
    acceleration: "auto",
    benchmarkTier: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [{ id: "remote-gpu", name: "Remote GPU" }],
  } satisfies EnvironmentSpeechStatus;
  const cpuModel = {
    ...model,
    id: "cpu",
    name: "CPU pick",
    benchmark: {
      accuracy: { en: { grade: "B+", errorPercent: 6 } },
      secondsPer30s: { cpu: 1, accelerated: 8 },
    },
  };
  const authorizations: Array<string | null> = [];
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname === "/api/voice/status") {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return Promise.resolve(Response.json(status));
    }
    if (url.pathname === "/api/voice/models")
      return Promise.resolve(Response.json({ models: [model, cpuModel] }));
    return fetch(input, init);
  });
  using notify = vi.spyOn(toastManager, "add").mockReturnValue("test");
  // Restored even when an assertion fails, unlike `withImplementation`.
  using _destination = vi.mocked(useVoiceTranscriptionDestination).mockImplementation(() => ({
    environmentId: target.environmentId,
    label: target.label,
    grantId: "test",
    prepared,
  }));
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await vi.waitFor(() => expect(authorizations.length + notify.mock.calls.length).not.toBe(0));
  expect(notify).not.toHaveBeenCalled();
  expect(authorizations).toEqual(["DPoP relay-access-token"]);
  await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
  const region = screen.getByRole("region", { name: "Transcription models" });
  await vi.waitFor(() => expect(region.element().textContent).toContain("CPU pick"));
  await vi.waitFor(() =>
    expect(region.element().firstElementChild?.textContent).toContain("CPU pickRecommended"),
  );
  expect(region.element().textContent).toContain("Speed: 1 s / 30 s");
});

it("keeps punctuation in a saved dictionary term and its alias", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, speechCustomWords: [] });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.type(
    screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" }),
    "O'Reilly{Enter}",
  );
  expect(getClientSettings().speechCustomWords[0]?.term).toBe("O'Reilly");
  await userEvent.click(screen.getByRole("button", { name: "Add an alias for O'Reilly" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Alias for O'Reilly" }),
    '"Oh Really"{Enter}',
  );
  expect(getClientSettings().speechCustomWords).toEqual([
    { term: "O'Reilly", aliases: ['"Oh Really"'] },
  ]);
});

it("records from the first connected microphone in the saved order", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  // A single saved microphone from before the order existed comes first.
  __setClientSettingsForTests({ ...previous, voiceMicrophone: "yeti", voiceMicrophones: [] });
  const input = (deviceId: string, label: string) =>
    ({ deviceId, label, groupId: deviceId, kind: "audioinput" }) as MediaDeviceInfo;
  const yeti = input("yeti", "Blue Yeti");
  const airpods = input("airpods", "AirPods Pro");
  using devices = vi
    .spyOn(navigator.mediaDevices, "enumerateDevices")
    .mockResolvedValue([yeti, airpods]);
  const saved = () =>
    getClientSettings().voiceMicrophones.map((entry) =>
      entry.kind === "default" ? "System default" : entry.label,
    );
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
  const list = screen.getByRole("list", { name: "Microphones, preferred first" });
  await expect.poll(saved).toEqual(["Blue Yeti", "System default", "AirPods Pro"]);
  const row = (index: number) => list.getByRole("listitem").nth(index);
  await expect.element(row(0)).toHaveTextContent("1Blue YetiIn use");
  devices.mockClear();
  expect(recordingMicrophoneIds()).toEqual(["yeti"]);
  expect(devices).not.toHaveBeenCalled();

  devices.mockResolvedValue([airpods]);
  await userEvent.click(screen.getByRole("button", { name: "Refresh microphones" }));
  await expect.element(row(0)).toHaveTextContent("1Blue YetiNot connected");
  await expect.element(row(1)).toHaveTextContent("2System defaultIn use");
  devices.mockClear();
  expect(recordingMicrophoneIds()).toEqual(["yeti"]);
  expect(devices).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  expect(saved()).toEqual(["AirPods Pro", "Blue Yeti", "System default"]);
  await expect.element(screen.getByRole("button", { name: "Move AirPods Pro up" })).toBeDisabled();
  expect(recordingMicrophoneIds()).toEqual(["airpods", "yeti"]);

  await userEvent.click(screen.getByRole("button", { name: "Forget Blue Yeti" }));
  expect(saved()).toEqual(["AirPods Pro", "System default"]);
  expect(recordingMicrophoneIds()).toEqual(["airpods"]);
  await expect
    .element(screen.getByRole("button", { name: "Forget System default" }))
    .not.toBeInTheDocument();

  // Preserve a legacy Windows communications preference without enumerating devices.
  __setClientSettingsForTests({
    ...previous,
    voiceMicrophone: "communications",
    voiceMicrophones: [],
  });
  devices.mockClear();
  expect(recordingMicrophoneIds()).toEqual(["communications"]);
  expect(devices).not.toHaveBeenCalled();
});

it("keeps device-only voice preferences read-only while a project is selected", async () => {
  using _scope = vi.mocked(useOptionalSettingsScope).mockImplementation(() => {
    const context = useSettingsScope();
    return { ...context, scope: { ...context.scope, kind: "project" } as typeof context.scope };
  });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  for (const locator of [
    screen.getByRole("switch", { name: "Clean up transcripts" }),
    screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" }),
    screen.getByRole("combobox", { name: "Read-aloud provider" }),
  ])
    expect(locator.element().closest("[inert]")).not.toBeNull();
});

it("keeps Refresh microphones live while a project is selected", async () => {
  using _scope = vi.mocked(useOptionalSettingsScope).mockImplementation(() => {
    const context = useSettingsScope();
    return { ...context, scope: { ...context.scope, kind: "project" } as typeof context.scope };
  });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
  const refresh = screen.getByRole("button", { name: "Refresh microphones" });
  await expect.element(refresh).toBeInTheDocument();
  expect(refresh.element().closest("[inert]")).toBeNull();
});
