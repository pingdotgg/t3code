import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import type * as Effect from "effect/Effect";
import {
  EnvironmentId,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { readBrowserClientSettings } from "../../clientPersistenceStorage";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import {
  useEnvironmentSpeechInput,
  useVoiceTranscriptionDestination,
} from "../../speech/useEnvironmentSpeechInput";
import { chooseAudioDestination, chooseTranscriptCleanup } from "../../speech/voiceConsent";
import { useEnvironmentScope } from "../../state/session";
import { AppRouteModal } from "../AppRouteModal";
import { toastManager } from "../ui/toast";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { SpeechLanguageSelect } from "./SpeechLanguageSelect";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";

vi.mock(import("../../speech/useEnvironmentSpeechInput"), { spy: true });
vi.mock(import("../../state/session"), { spy: true });

// The real connection runtime authorizes relay requests with a signed-in cloud session.
vi.mock("../../connection/runtime", async () => {
  const [{ ManagedRelay }, rpc, { Atom }, Context, Effect, Layer] = await Promise.all([
    import("@t3tools/client-runtime/relay"),
    import("@t3tools/client-runtime/rpc"),
    import("effect/reactivity"),
    import("effect/Context"),
    import("effect/Effect"),
    import("effect/Layer"),
  ]);
  type AuthorizedHttp =
    import("@t3tools/client-runtime/authorization").AuthorizedRemoteHttpEnvironment;
  // Services resolve by key, and client-runtime does not export this one.
  class RemoteEnvironmentAuthorization extends Context.Service<
    RemoteEnvironmentAuthorization,
    {
      readonly authorizeDpopHttp: (input: {
        readonly expectedEnvironmentId: AuthorizedHttp["environmentId"];
      }) => Effect.Effect<AuthorizedHttp>;
    }
    // @effect-diagnostics-next-line deterministicKeys:off
  >()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mergeAll(
        rpc.layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
        Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
          thumbprint: Effect.succeed("thumbprint"),
          createProof: () => Effect.succeed("proof"),
        }),
        Layer.succeed(RemoteEnvironmentAuthorization, {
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

it.each([{ cpu: null, accelerated: 2.1 }, { cpu: 5, accelerated: null }, { accelerated: 2.1 }])(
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
        await expect.element(screen.getByText(cpuBenchmark)).toBeVisible();
        await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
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
        await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
        await expect.element(streaming).toBeDisabled();
        await expect.element(streaming).not.toBeChecked();
        await expect
          .element(screen.getByText("This model doesn’t support native streaming."))
          .toBeVisible();
        prepared = local;
        await screen.rerender(panel());
        await expect.element(screen.getByText(cpuBenchmark)).toBeVisible();
        await userEvent.click(screen.getByRole("button", { name: "Advanced", exact: true }));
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
              languages: ["en", "fr"],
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
          preparing: false,
          blocksSubmission: false,
          freezesEditor: false,
          start: async () => {
            input.commitDraft(transcript, { start: transcript.length, end: transcript.length });
          },
          submitAfterDictation: () => {},
          stop: async () => {},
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
          const download = screen.getByRole("button", { name: "Download", exact: true });
          await expect.element(download).toBeVisible();
          expect(testModel.query()).toBeNull();
          expect(screen.getByRole("button", { name: "Set up voice input" }).query()).toBeNull();
          await userEvent.click(download);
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
        },
      );
    },
  );
});

it.each([
  { tier: "cpu", legacy: false },
  { tier: "accelerated", legacy: false },
  { tier: "cpu", legacy: true },
] as const)(
  "loads relay models using the server tier $tier (legacy: $legacy)",
  async ({ tier, legacy }) => {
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
      benchmarkTier: tier,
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
    const { benchmarkTier: _tier, ...legacyStatus } = status;
    const models = [model, cpuModel];
    const authorizations: Array<string | null> = [];
    const fetch = globalThis.fetch;
    using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      if (url.pathname === "/api/voice/status") {
        authorizations.push(new Headers(init?.headers).get("authorization"));
        return Promise.resolve(
          Response.json(legacy ? { ...legacyStatus, acceleration: "cpu", gpuDevices: [] } : status),
        );
      }
      if (url.pathname === "/api/voice/models")
        return Promise.resolve(
          Response.json({
            models: legacy
              ? models.map(({ benchmark, ...entry }) => ({
                  ...entry,
                  benchmark: {
                    accuracy: benchmark.accuracy,
                    secondsPer30s: benchmark.secondsPer30s.accelerated,
                  },
                }))
              : models,
          }),
        );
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
    const region = screen.getByRole("region", { name: "Transcription models" });
    await vi.waitFor(() => expect(region.element().textContent).toContain("CPU pick"));
    if (legacy) {
      expect(region.element().textContent).toContain("update server for this benchmark");
      expect(region.element().textContent).not.toContain("Recommended");
    } else {
      const winner = tier === "cpu" ? "CPU pick" : "GPU pick";
      await vi.waitFor(() =>
        expect(region.element().firstElementChild?.textContent).toContain(winner + "Recommended"),
      );
      expect(region.element().textContent).toContain("Speed: 1 s / 30 s");
    }
  },
);

it("caps progress while downloading, recovers from a failed poll, and reports a failed initial load", async () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("voice-progress"),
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
    active: false,
    state: "downloading",
    downloaded: 100,
  };
  const status = {
    supported: true,
    state: "missing-model",
    modelId: model.id,
    model: model.name,
    size: model.size,
    supportsStreaming: false,
    supportsTranslation: false,
    acceleration: "cpu",
    benchmarkTier: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
  };
  const unavailable = () => new Response(null, { status: 503 });
  const installed = deferred<Response>();
  const readModels = vi
    .fn(async (_withBenchmarks: boolean) => unavailable())
    .mockResolvedValueOnce(Response.json({ models: [model] }))
    .mockResolvedValueOnce(unavailable())
    .mockImplementationOnce(() => installed.promise);
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname === "/api/voice/status") return Promise.resolve(Response.json(status));
    if (url.pathname === "/api/voice/models") return readModels(url.searchParams.has("benchmarks"));
    return fetch(input, init);
  });
  using notify = vi.spyOn(toastManager, "add").mockReturnValue("test");
  await vi.mocked(useVoiceTranscriptionDestination).withImplementation(
    () => ({ environmentId: target.environmentId, label: target.label, grantId: "test", prepared }),
    async () => {
      const panel = (key: string) => (
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <VoiceSettingsPanel key={key} />
        </SettingsScopeProvider>
      );
      await using screen = await render(panel("first"));
      const progress = screen.getByRole("progressbar", { name: "Tiny download progress" });
      await expect.element(progress).toHaveAttribute("aria-valuenow", "99");
      expect(progress.element().querySelector("div")?.style.width).toBe("99%");
      installed.resolve(Response.json({ models: [{ ...model, state: "installed" }] }));
      await expect.element(screen.getByRole("button", { name: "Use model" })).toBeVisible();
      expect(readModels.mock.calls.map(([withBenchmarks]) => withBenchmarks)).toEqual([
        true,
        false,
        false,
      ]);
      expect(notify).not.toHaveBeenCalled();
      await screen.rerender(panel("reopened"));
      await vi.waitFor(() =>
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({ title: "Could not load transcription models" }),
        ),
      );
    },
  );
});

it("holds the Language row while the model status loads, and drops it if loading fails", async () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("voice-language-loading"),
    label: "Test environment",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = { ...target, target, socketUrl: target.wsBaseUrl, httpAuthorization: null };
  const status = {
    supported: true,
    state: "ready",
    modelId: "tiny",
    model: "Tiny",
    size: 100,
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: true,
    acceleration: "cpu",
    benchmarkTier: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
  };
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  let requests = 0;
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname === "/api/voice/status") return pending[requests++]!.promise;
    if (url.pathname === "/api/voice/models") return Promise.resolve(Response.json({ models: [] }));
    return fetch(input, init);
  });
  using _notify = vi.spyOn(toastManager, "add").mockReturnValue("test");
  await vi.mocked(useVoiceTranscriptionDestination).withImplementation(
    () => ({ environmentId: target.environmentId, label: target.label, grantId: "test", prepared }),
    async () => {
      const panel = (key: string) => (
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <VoiceSettingsPanel key={key} />
        </SettingsScopeProvider>
      );
      await using screen = await render(panel("first"));
      const checking = screen.getByText("Checking which languages the model supports…");
      await expect.element(checking).toBeVisible();
      pending[0]!.resolve(Response.json(status));
      await expect
        .element(screen.getByRole("combobox", { name: "Transcription language" }))
        .toBeVisible();
      await expect.element(checking).not.toBeInTheDocument();

      await screen.rerender(panel("reopened"));
      await expect.element(checking).toBeVisible();
      pending[1]!.resolve(new Response(null, { status: 503 }));
      await expect.element(checking).not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("combobox", { name: "Transcription language" }))
        .not.toBeInTheDocument();
    },
  );
});

it.each([
  ["speech-models", "voice-transcription-destination"],
  ["speech-hardware", "voice-transcription-destination"],
  ["speech-streaming", "voice-transcription-destination"],
  ["transcription-test", "voice-transcription-destination"],
  ["speech-correction-word", "speech-post-processing"],
  ["speech-post-processing-model", "speech-post-processing"],
])(
  "searching for disabled %s focuses its opt-in without enabling it",
  async (target, prerequisite) => {
    chooseAudioDestination(null);
    chooseTranscriptCleanup(false);
    await using screen = await render(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <VoiceSettingsPanel />
      </SettingsScopeProvider>,
      { router: `/#${target}` },
    );
    await vi.waitFor(() => expect(document.activeElement?.id).toBe(prerequisite));
    await expect
      .element(screen.getByRole("combobox", { name: "Transcribe with" }))
      .toHaveTextContent("Off");
    await expect
      .element(screen.getByRole("switch", { name: "Clean up transcripts" }))
      .not.toBeChecked();
  },
);

it("tells an unchosen destination apart from a saved Off", async () => {
  using cleanup = new DisposableStack();
  cleanup.defer(() => chooseAudioDestination(null));
  window.localStorage.removeItem("t3code:voice-audio-grant:v1");
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  const destination = screen.getByRole("combobox", { name: "Transcribe with" });
  await expect.element(destination).not.toHaveTextContent("Off");
  await userEvent.click(destination);
  await userEvent.click(screen.getByRole("option", { name: "Off" }));
  await vi.waitFor(() =>
    expect(window.localStorage.getItem("t3code:voice-audio-grant:v1")).toBe('"off"'),
  );
  await expect.element(destination).toHaveTextContent("Off");
});

it("keeps a missing destination selected without claiming it cannot transcribe", async () => {
  __setClientSettingsForTests(getClientSettings());
  using cleanup = new DisposableStack();
  cleanup.defer(() => chooseAudioDestination(null));
  chooseAudioDestination({ kind: "environment", environmentId: EnvironmentId.make("missing") });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await expect
    .element(screen.getByRole("combobox", { name: "Transcribe with" }))
    .toHaveTextContent("Chosen environment (unavailable)");
  await expect.element(screen.getByText(/can’t transcribe audio/)).not.toBeInTheDocument();
});

it("does not offer silence filtering for OpenRouter, which uploads the recording as it is", async () => {
  __setClientSettingsForTests(getClientSettings());
  using cleanup = new DisposableStack();
  cleanup.defer(() => chooseAudioDestination(null));
  chooseAudioDestination({
    kind: "cloud",
    environmentId: EnvironmentId.make("missing"),
    provider: "openrouter",
    model: "acme/transcribe-1",
  });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  await expect.element(screen.getByRole("switch", { name: "Silence filtering" })).toBeDisabled();
  await expect.element(screen.getByText("Not available with OpenRouter.")).toBeVisible();
});

it("shows the model's effective language and restores the saved preference when supported again", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, speechLanguage: "fr" });
  await using screen = await render(<SpeechLanguageSelect model={{ languages: ["en"] }} />);
  const picker = screen.getByRole("combobox", { name: "Transcription language" });
  await expect.element(picker).toHaveTextContent("English (French unavailable)");
  await screen.rerender(
    <SpeechLanguageSelect model={{ languages: ["en", "de"], supportsLanguageDetection: true }} />,
  );
  await expect.element(picker).toHaveTextContent("Auto-detect (French unavailable)");
  await screen.rerender(<SpeechLanguageSelect model={{ languages: ["en", "fr"] }} />);
  await expect.element(picker).toHaveTextContent("French");
  expect(getClientSettings().speechLanguage).toBe("fr");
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

it("keeps a dictionary term and alias draft on the Enter that confirms an IME candidate", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({
    ...previous,
    speechCustomWords: [{ term: "日本語", aliases: [] }],
  });
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  const composingEnter = () =>
    new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
  const term = screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" });
  await userEvent.fill(term, "にほん");
  term.element().dispatchEvent(composingEnter());
  await expect.element(term).toHaveValue("にほん");
  await userEvent.click(screen.getByRole("button", { name: "Add an alias for 日本語" }));
  const alias = screen.getByRole("textbox", { name: "Alias for 日本語" });
  await userEvent.fill(alias, "にほん");
  alias.element().dispatchEvent(composingEnter());
  expect(getClientSettings().speechCustomWords).toEqual([{ term: "日本語", aliases: [] }]);
  await expect.element(alias).toHaveValue("にほん");
});

it("cancels an alias draft on Esc without closing Settings", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({
    ...previous,
    speechCustomWords: [{ term: "Kubernetes", aliases: [] }],
  });
  await using screen = await render(
    <AppRouteModal label="Settings">
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <VoiceSettingsPanel />
      </SettingsScopeProvider>
    </AppRouteModal>,
    { router: "/settings/voice" },
  );
  const settings = screen.getByRole("dialog", { name: "Settings" });
  const addAlias = screen.getByRole("button", { name: "Add an alias for Kubernetes" });
  await expect.element(addAlias).toBeVisible();
  (addAlias.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const alias = screen.getByRole("textbox", { name: "Alias for Kubernetes" });
  await expect.element(alias).toHaveFocus();
  await userEvent.keyboard("cooper");

  await userEvent.keyboard("{Escape}");

  await expect.element(alias).not.toBeInTheDocument();
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(settings).toHaveFocus();
  expect(getClientSettings().speechCustomWords).toEqual([{ term: "Kubernetes", aliases: [] }]);

  await userEvent.keyboard("{Escape}");

  await expect.element(settings).not.toBeInTheDocument();
});

it("clears the transcription model search on Esc without closing Settings", async () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("voice-search-escape"),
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
    recommended: true,
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    active: false,
    state: "downloadable",
  };
  const status = {
    supported: true,
    state: "missing-model",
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
  await vi.mocked(useVoiceTranscriptionDestination).withImplementation(
    () => ({ environmentId: target.environmentId, label: target.label, grantId: "test", prepared }),
    async () => {
      await using screen = await render(
        <AppRouteModal label="Settings">
          <SettingsScopeProvider search={{}} onChange={() => {}}>
            <VoiceSettingsPanel />
          </SettingsScopeProvider>
        </AppRouteModal>,
        { router: "/settings/voice" },
      );
      const settings = screen.getByRole("dialog", { name: "Settings" });
      const search = screen.getByRole("searchbox", { name: "Search transcription models" });
      await expect.element(search).toBeVisible();

      await userEvent.fill(search, "tiny");
      for (const composition of [
        { key: "Escape", isComposing: true, keyCode: 27 },
        { key: "Escape", isComposing: false, keyCode: 229 },
      ]) {
        // Safari ends the composition just before the Escape keydown.
        await act(() => {
          search.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
          search
            .element()
            .dispatchEvent(
              new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true }),
            );
        });
        await expect.element(search).toHaveValue("tiny");
        await expect.element(settings).toHaveAttribute("data-open");
      }

      await userEvent.keyboard("{Escape}");
      await expect.element(search).toHaveValue("");
      await expect.element(search).toHaveFocus();
      // Holding Escape repeats the keydown, which must not also close Settings.
      await act(() => {
        search.element().dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            repeat: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await expect.element(settings).toHaveAttribute("data-open");

      await userEvent.keyboard("{Escape}");
      await expect.element(settings).not.toBeInTheDocument();
    },
  );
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
  const list = screen.getByRole("list", { name: "Microphones, preferred first" });
  await expect.poll(saved).toEqual(["Blue Yeti", "System default", "AirPods Pro"]);
  const row = (index: number) => list.getByRole("listitem").nth(index);
  await expect.element(row(0)).toHaveTextContent("1Blue YetiIn use");
  expect(await chooseRecordingMicrophone()).toBe("yeti");

  devices.mockResolvedValue([airpods]);
  await userEvent.click(screen.getByRole("button", { name: "Refresh microphones" }));
  await expect.element(row(0)).toHaveTextContent("1Blue YetiNot connected");
  await expect.element(row(1)).toHaveTextContent("2System defaultIn use");
  expect(await chooseRecordingMicrophone()).toBe("");

  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  expect(saved()).toEqual(["AirPods Pro", "Blue Yeti", "System default"]);
  await expect.element(screen.getByRole("button", { name: "Move AirPods Pro up" })).toBeDisabled();
  expect(await chooseRecordingMicrophone()).toBe("airpods");

  await userEvent.click(screen.getByRole("button", { name: "Forget Blue Yeti" }));
  expect(saved()).toEqual(["AirPods Pro", "System default"]);
  await expect
    .element(screen.getByRole("button", { name: "Forget System default" }))
    .not.toBeInTheDocument();
});

it("keeps a newer microphone list when an older refresh finishes last", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, voiceMicrophone: "usb", voiceMicrophones: [] });
  const input = (deviceId: string, label: string) =>
    ({ deviceId, label, groupId: deviceId, kind: "audioinput" }) as MediaDeviceInfo;
  const usb = input("usb", "USB microphone");
  const internal = input("internal", "Internal microphone");
  using devices = vi
    .spyOn(navigator.mediaDevices, "enumerateDevices")
    .mockResolvedValue([usb, internal]);
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VoiceSettingsPanel />
    </SettingsScopeProvider>,
  );
  const row = screen
    .getByRole("list", { name: "Microphones, preferred first" })
    .getByRole("listitem")
    .nth(0);
  await expect.element(row).toHaveTextContent("1USB microphoneIn use");

  const olderScan = Promise.withResolvers<MediaDeviceInfo[]>();
  devices.mockReturnValueOnce(olderScan.promise);
  await userEvent.click(screen.getByRole("button", { name: "Refresh microphones" }));
  devices.mockResolvedValue([internal]);
  navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  await expect.element(row).toHaveTextContent("1USB microphoneNot connected");

  await act(async () => olderScan.resolve([usb, internal]));
  expect(row.element()).toHaveTextContent("1USB microphoneNot connected");
});

it("finds French in the voice language filter with decomposed accents", async () => {
  const target = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("voice-language-nfd"),
    label: "Test environment",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = { ...target, target, socketUrl: target.wsBaseUrl, httpAuthorization: null };
  const model: EnvironmentSpeechModel = {
    id: "multilingual",
    name: "Multilingual",
    description: "",
    size: 100,
    languages: ["en", "fr", "de"],
    accuracy: 1,
    speed: 1,
    recommended: true,
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    active: false,
    state: "downloadable",
  };
  const status = {
    supported: true,
    state: "missing-model",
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
    { locale: "fr" },
  );
  const languages = screen.getByRole("button", { name: /^Filtrer par langue/ });
  await userEvent.click(languages);
  const languageSearch = screen.getByPlaceholder("Rechercher une langue");
  const french = screen.getByRole("menuitemcheckbox", { name: "français", exact: true });
  await userEvent.fill(languageSearch, "fran\u00e7ais");
  await expect.element(french).toBeVisible();
  await userEvent.fill(languageSearch, "franc\u0327ais");
  await expect.element(french).toBeVisible();
  await userEvent.fill(languageSearch, "fr");
  await expect.element(french).toBeVisible();
});
