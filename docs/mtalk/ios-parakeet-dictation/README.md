# On-Device Parakeet Dictation on iOS + Always-Visible Mic

> **Status:** Planned and signed off (2026-12-04). Build in progress on branch `feat/ios-parakeet-dictation`, based on `sync/upstream-2026-12-04`. See [§8 Build record](#8-build-record).

## 1. Problem & Goal

Two frictions in mobile dictation:

1. **The phone can only use Apple's speech engine.** On iOS, "This device" means Apple `SpeechAnalyzer` (iOS 26+). Parakeet is available only by sending audio to a paired Mac, which needs a connection. On iOS 18–25 there is no on-device dictation at all.
2. **The mic button disappears.** It is removed (not dimmed) whenever dictation is not usable at that instant, with no explanation. See [§3](#3-how-it-works-today).

**Goal:** On an iPhone, you can dictate into mTalk with Parakeet running on the phone itself (FluidAudio / CoreML), and the mic button is always there in every text box that supports dictation.

**Out of scope:** live words while speaking, background model downloads, any change to Android's speech engine, Mac/web dictation, and upstream's GGUF model picker (t3code#42400).

## 2. Upstream Prior Art

Searched `pingdotgg/t3code` PRs, issues and discussions for on-device dictation and Parakeet work (2026-12-04).

| Item                                                                                                  | Status                                                    | Relevance                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#42400](https://github.com/pingdotgg/t3code/pull/42400) feat(mobile): add on-device dictation models on iOS | Open, +1859/−143, conflicting, no maintainer review       | Same goal with a different engine: a `transcribe.cpp` xcframework running GGUF models (Parakeet included), picked per device. **Not adopted** (see §4), but we reuse its preference key `deviceVoiceModelId` and its `extraPods` registration approach so a later sync has less to reconcile. |
| [Ideas #42360](https://github.com/pingdotgg/t3code/discussions/42360)                                 | Open discussion                                           | Ideas thread on on-device dictation models. No maintainer decision.                                                                                                                                                                                                                                                    |

Nothing upstream addresses the disappearing mic.

## 3. How It Works Today

**Engines.** `voiceGrantAtom` chooses the destination: null means on-device, otherwise a paired Mac or a cloud provider. On-device is Apple `SpeechAnalyzer` + `SpeechTranscriber` on iOS 26+ (file-based: text arrives after ✓) and ML Kit GenAI on Android. The Mac route uploads PCM to the server, which runs `transcribe-cpp` (Parakeet included).

**Why the mic disappears.** `ComposerDictationStartAction` returns `null` when `isAvailable` is false, and `isAvailable` is false when:

1. Voice is set to a Mac or cloud provider that is not usable right now (not connected, no transcription capability, missing scope, no longer paired). `voiceRouteAtom` deliberately never falls back.
2. The app just launched: the saved grant and the on-device probe have not resolved yet.
3. Nothing on the device can transcribe (iOS 18–25, or Android without Google speech).
4. A dictation is running in another composer.

`ScheduledTaskPromptField` and the Retry button in `GlobalVoiceInputControl` have their own hide checks on the same flag.

## 4. Options Considered

| Option                                                    | Verdict                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Keep Apple Speech only**                             | Rejected. No Parakeet without a Mac connection; nothing on iOS 18–25.                                                                                                                                                                                                   |
| **B. Port upstream #42400 (`transcribe.cpp`, GGUF)**      | Rejected. Closest to upstream and would make a later sync easy, but the PR is unreviewed and conflicting, and its engine is untested on our devices.                                                                               |
| **C. FluidAudio 0.15.8 (CoreML / Neural Engine)** ✅      | Chosen. The engine already proven on real iPhones in mWhisper (Mark's iOS dictation app), Apache-2.0, no analytics, and its model management has known, measured limits (§7). Cost: a fork-only native dependency, and two "This device" pickers to reconcile if #42400 merges. |
| **D. Fix the mic by falling back to on-device silently**  | Rejected (decision D1). The engine would change without the user choosing it.                                                                                                                                                                                           |

## 5. Decisions

All five signed off on 2026-12-04, each as the pick.

- **D1 — chosen Mac can't be used.** Mic stays and a tap explains. It never falls back to on-device by itself. (Alternative: automatic fallback.)
- **D2 — downloads.** The app must stay open during the download; an interrupted download shows Resume and Remove. (Alternative: background download as mWhisper does, about 400 more lines.)
- **D3 — models.** Parakeet v3 only. (Alternative: also offer English-only v2.)
- **D4 — Android mic.** Android gets the always-visible mic too. (Alternative: iOS only.)
- **D5 — older devices.** Full speed on iPhone 13 or newer, or any device with 6 GB or more; CPU-only on other 4 GB devices; not offered under 4 GB. (Alternatives: also offer it on 3 GB devices as mWhisper does without having measured it, or a plain iPhone 13+ floor.)

## 6. What Users Will Hit

`When`: this build / no change / later / never. `Who`: user asked / agent chose / already existed. `Type`: decision (D-numbered) or consequence.

### Outcome A — Parakeet runs on the phone

**Choosing and downloading**

| #   | Action / case | What happens | When | Who | Type | Why |
| --- | ------------- | ------------ | ---- | --- | ---- | --- |
| A1 | Settings → Voice with "This device" selected | A new section "Method on this device" lists **Apple Speech** and **Parakeet v3** | this build | user asked | consequence | Mirrors the existing "Method on <environment>" section |
| A2 | Default method | Apple Speech, on new and existing installs. Parakeet is opt-in | this build | agent chose | consequence | Parakeet needs a download first |
| A3 | Tap Download on the Parakeet row | A confirm states the size (about 480 MB). The row shows download percent and Cancel, then "Preparing…" while the phone readies the model once (about 15–20 s), then Parakeet becomes the selected method. It keeps going if you leave Settings but stay in mTalk | this build | agent chose | consequence | Model is too big to ship in the app; the confirm also covers cellular |
| A4 | Cancel during download or preparing | Back to "not downloaded"; the partial files are deleted | this build | agent chose | consequence | Cancel must give the storage back |
| A5 | Leave the app, lose network, or the app is killed mid-download or while preparing | It stops; the row shows "Download incomplete" with Resume and Remove, also on the next launch. Resume continues from the files already fetched | this build | agent chose | **D2** | FluidAudio's downloader only runs while the app is open; it resumes per file |
| A6 | Not enough free storage | Download fails with a message that says so | this build | agent chose | consequence | — |
| A7 | Older devices | iPhone 13 or newer, or any device with 6 GB or more: full speed. Other 4 GB devices (iPhone 11, iPhone 12, iPad Air 4): Parakeet runs on the CPU, slower. Under 4 GB (iPhone XR, SE 2, older iPads): row is disabled with "Needs a newer device" | this build | agent chose | **D5** | Follows what mWhisper measured: Neural Engine on A15 with 4 GB works, an older 4 GB chip was killed on the Neural Engine and fine on CPU, 3 GB was never measured |
| A8 | iOS 18–25, where Apple Speech dictation does not exist | The Apple Speech row is shown disabled with "Needs iOS 26". Parakeet works once downloaded, so these devices can dictate on-device for the first time | this build | agent chose | consequence | FluidAudio needs iOS 17; Apple Speech needs iOS 26 |
| A9 | Remove the download (with confirm) | Frees about 480 MB. If Parakeet was selected, the method goes back to Apple Speech (on iOS 18–25 that means the mic explains, see B3) | this build | agent chose | consequence | Every way in needs a way out |
| A10 | Method choice across devices | Saved on this device only; not synced. After restoring a backup to a new phone the choice comes along but the model does not, so the first mic tap asks you to download it (A19) | this build | agent chose | consequence | The download is per device |
| A11 | iCloud / device backups | The model is excluded from backups | this build | agent chose | consequence | 480 MB that can be downloaded again |

**Dictating**

| #   | Action / case | What happens | When | Who | Type | Why |
| --- | ------------- | ------------ | ---- | --- | ---- | --- |
| A12 | Tap the mic with Parakeet selected | Recording starts at once; the model loads in the background while you speak; text lands in the draft when you tap ✓. Audio never leaves the phone | this build | user asked | consequence | Same flow as Apple Speech today, different engine |
| A13 | Words while still speaking | None; text appears after ✓, same as Apple Speech on the phone today | later | agent chose | consequence | Streaming needs a different FluidAudio model and recorder path |
| A14 | Languages | 25 European languages, detected automatically. No Chinese, Japanese, Korean, Arabic, Hindi; use Apple Speech for those | this build | agent chose | **D3** | That is what Parakeet v3 covers |
| A15 | Spacing when text is inserted next to existing words | Uses the first of your phone's languages that Parakeet supports (English otherwise), so Greek and Cyrillic get spaces too | this build | agent chose | consequence | Parakeet does not report which language it heard |
| A16 | Tap ✓ almost immediately, or record silence | "No speech was detected", as today | this build | agent chose | consequence | FluidAudio throws an English SDK error on very short clips; that is mapped to the existing message |
| A17 | The model fails to load while you are still speaking | Recording continues; the error appears when you tap ✓ | this build | agent chose | consequence | Today a load error mid-recording throws the recording away |
| A18 | Parakeet fails after ✓ | Error with Retry; you record again (the audio is not kept), same as Apple Speech today | no change | already existed | consequence | Keeping the audio for retry is a separate change |
| A19 | Parakeet selected but its files are gone or damaged | Mic stays. Missing files: tapping shows "Download Parakeet in Settings → Voice". Damaged files are only found on load, so that message comes at ✓ and that one recording is lost; the row then shows "not downloaded". It never downloads by itself and never quietly uses Apple Speech | this build | agent chose | consequence | You always know which engine wrote the text and when 480 MB moves |
| A20 | Change the method, or a download finishes, while a dictation is running | The running dictation finishes with the engine it started with; the next tap uses the new choice straight away | this build | agent chose | consequence | Both engines are on the phone, so nothing needs cancelling |
| A20b | Remove Parakeet while it is recording or transcribing | That dictation is cancelled, then the files are removed | this build | agent chose | consequence | Files cannot be deleted under a running model |
| A21 | Leave the app after ✓, while Parakeet is transcribing | Transcription finishes in the background and the text is in the draft when you return. If iOS suspends the app first, you get the error in A18 | this build | agent chose | consequence | Today's flow also lets transcription continue |
| A22 | Leave the app while idle, or iOS warns about memory | Parakeet is unloaded once no dictation is using it; it loads again on the next mic tap | this build | agent chose | consequence | Keeps mTalk from being killed in the background |
| A23 | Leave the thread mid-dictation, finish from the floating control, or the draft changed meanwhile | As today: the floating control finishes it; a changed or deleted draft rejects the text with a message | no change | already existed | consequence | Engine-independent |
| A24 | Cancel a long transcription and tap the mic again at once | May briefly say the previous dictation is still finishing, as today | no change | already existed | consequence | Parakeet cannot stop mid-chunk |
| A25 | Recording over 5 minutes | Stops at 5 minutes, as today | no change | already existed | consequence | Existing limit |
| A26 | "Transcribe on" set to a Mac or a cloud provider | Unchanged: that choice wins and the device method is not used | no change | already existed | consequence | Existing routing |
| A27 | Custom dictionary, filler removal, silence filtering | Not applied on the phone, same as Apple Speech today | no change | already existed | consequence | Those run on the Mac server only |

**Everything else**

| #   | Action / case | What happens | When | Who | Type | Why |
| --- | ------------- | ------------ | ---- | --- | ---- | --- |
| A28 | Network use | One download from huggingface.co when you tap Download; nothing else, ever. No analytics in FluidAudio | this build | agent chose | consequence | Keeps the zero-telemetry rule |
| A29 | Getting the feature | Needs a new app install (`vp run update:ios`); cannot arrive as an over-the-air update | this build | agent chose | consequence | New native code |
| A30 | iPad | Same as iPhone, subject to A7 | this build | agent chose | consequence | Same app |
| A31 | Android | No change; keeps Google's on-device speech | never | agent chose | consequence | FluidAudio is Apple-only |
| A32 | Mac and web | No change; the Mac already runs Parakeet through the server | no change | already existed | consequence | — |
| A33 | Upstream's own on-device models PR (#42400, GGUF) | Not adopted. If upstream merges it, a later sync has to reconcile two "This device" pickers | later | user asked | consequence | FluidAudio is the engine already tested on real devices |
| A34 | English-only Parakeet v2 | Not offered | later | agent chose | **D3** | One model keeps the UI to a single row |

### Outcome B — the mic never disappears

Today the mic is removed (not dimmed) in the cases B1–B4. All are fixed.

| #   | Action / case | What happens | When | Who | Type | Why |
| --- | ------------- | ------------ | ---- | --- | ---- | --- |
| B1 | "Transcribe on" is a Mac or cloud provider and it cannot be used right now: not connected, connected but without transcription or permission, or no longer paired | Mic stays. Tapping names the reason ("Voice is set to <Mac>, which isn't connected" / "…can't transcribe right now" / "…is no longer paired") and points to Settings → Voice. It does not switch to on-device by itself | this build | user asked | **D1** | Today the mic vanishes with no explanation |
| B2 | App just opened; saved choices and the on-device check have not loaded yet | Mic is there at once. A tap waits for them, then uses the right destination. It never records on-device first and then cancels | this build | user asked | consequence | Today the mic is absent until the check settles |
| B2b | Tap the mic when voice can't be used (B1, B3, A19) and microphone permission was never granted | You get the reason first; the permission prompt only appears when dictation can actually start | this build | agent chose | consequence | Today's flow asks for permission before checking the engine |
| B3 | Nothing on this device can transcribe (iOS 18–25 or unsupported hardware with no Parakeet download; Android without Google speech) | Mic stays; tapping explains why and points to Settings → Voice. The "needs iOS 26" wording is updated to mention Parakeet on iOS | this build | user asked | consequence | Today the mic is never shown |
| B4 | A dictation is running in another thread or text box | Mic is shown dimmed and does nothing | this build | user asked | consequence | One microphone, one dictation at a time |
| B5 | Apple Speech does not support your language | As today: mic is shown and a tap reports it | no change | already existed | consequence | Already a tap-time error |
| B6 | Recording in this text box | Row flips to the waveform with ✓ and ✕, as today | no change | already existed | consequence | — |
| B7 | Composer locked (sending, saving) | Mic dimmed, as today | no change | already existed | consequence | — |
| B8 | Microphone permission denied | Mic stays; tap offers "Open microphone settings", as today | no change | already existed | consequence | — |
| B9 | "Points to Settings → Voice" in B1, B3, A19 | The message says where to go; there is no button that jumps there | later | agent chose | consequence | The error row only knows "retry" and "open iOS Settings" today |
| B10 | Floating dictation control after a "can't be used" error | Retry is shown and checks again, so it works once the Mac is back; otherwise the same message returns. Messages are kept short enough for its single line | this build | agent chose | consequence | Today Retry is hidden in that state |
| B11 | Where it applies | Thread composer, issue comment box, scheduled-task prompt, and the Retry button on the floating dictation control | this build | agent chose | consequence | Each has its own hide check today; all four are changed |
| B12 | Android | Same always-visible mic | this build | agent chose | **D4** | Same shared code |

### Outcome C — written down

| #   | Action / case | What happens | When | Who | Type | Why |
| --- | ------------- | ------------ | ---- | --- | ---- | --- |
| C1 | README | The Goals list gains a line for on-device Parakeet dictation on iOS (README has Goals, no Features list) | this build | user asked | consequence | — |
| C2 | Workstream doc | This file, plus a row in the `docs/mtalk/README.md` index | this build | agent chose | consequence | Repo rule for mTalk workstreams |
| C3 | User doc | `docs/user/voice-input.md` mobile bullet mentions Parakeet on iOS | this build | agent chose | consequence | Existing guidance would be incomplete |
| C4 | Licences | FluidAudio (Apache-2.0) and the Parakeet v3 model (CC-BY-4.0) appear in Settings → About → Open source licenses | this build | agent chose | consequence | Licence terms; needs a CC-BY-4.0 notice added to the licence generator |

## 7. How It Is Built

One change on `feat/ios-parakeet-dictation`, roughly 1,200–1,500 lines including tests and translations.

**Native**

- New `ParakeetEngine.swift` in `apps/mobile/modules/t3-voice-transcription/ios/`, exposed from `T3VoiceTranscriptionModule.swift`: model state, download, cancel, remove, transcribe, and progress events.
- FluidAudio pinned at 0.15.8 through a vendored podspec registered in `apps/mobile/app.config.ts` `extraPods`. CocoaPods trunk stops at 0.7.8. Fallback if the Swift 6 pod will not build under Expo's static frameworks: a Swift Package dependency on the module's pod.
- Model: `FluidInference/parakeet-tdt-0.6b-v3-coreml` (int8 encoder), stored under `AsrModels.defaultCacheDirectory(for: .v3)` and excluded from backup.
- One actor serializes download, load, unload and transcribe; unload waits for a running transcription. The model is unloaded on background or memory warning once idle.

**FluidAudio 0.15.8 facts this design depends on** (checked against the source; they are easy to get wrong):

- `AsrModels.load` and `AsrModels.download` are **not** safe to call directly. `load` downloads missing files and, on a load failure, purges the model directory and downloads again. `download` also compiles on the Neural Engine, which would defeat the CPU-only path.
- Download is `ModelHub.download(_:to:variant:additionalModelNames:config:progressHandler:)`: a pure download with per-file `.partial` resume. The vocabulary file is fetched separately with `ModelHub.fetchFile` and `ModelRegistry.resolveModel` (`ensureVocabularyDownloaded` is internal).
- Load is `AsrModels.loadLocal(from:version: .v3, configuration:…)`: never downloads, never purges, and accepts a `.cpuOnly` configuration.
- `ModelHub.offlineMode` is on at all times except inside the download call, so no other path can reach the network.
- A ready marker is written after download and first load both succeed. "Ready" means marker plus `AsrModels.modelsExist`.
- Transcribe with `AsrManager(config: ASRConfig(parallelChunkConcurrency: 1))`. Audio under 0.3 s throws `ASRError.invalidAudioData`, mapped to the existing "No speech was detected". `cleanup()` during a transcription causes `notInitialized`, hence the single actor.
- The result carries no language, so insertion spacing uses the first preferred phone language Parakeet supports (A15).

**Device rule (D5).** Memory is read in marketed GB, rounded up, because iOS reports about 3.8 GB on a 4 GB phone. Neural Engine when memory ≥ 6 GB, or the chip is A15 or newer with ≥ 4 GB. CPU-only on other devices with ≥ 4 GB. Not offered below 4 GB. Measured basis from mWhisper: A15 with 4 GB runs on the Neural Engine; an A12X with 4 GB was killed at about 2.7 GB on the Neural Engine and ran at 440–510 MB on CPU; first compile took about 17 s on an iPhone 15 Pro Max.

**JS**

- `apps/mobile/src/native/voiceTranscription.ios.ts` picks Apple Speech or Parakeet from a new `deviceVoiceModelId` mobile preference (`apps/mobile/src/persistence/mobile-preferences.ts`), read through an atom derived from `mobilePreferencesAtom` and the native model state rather than the foreground-only permission atom, so a change applies at once. `start` never rejects.
- "Method on this device" in `SettingsVoiceRouteScreen.tsx` renders only when `!grant && !sheetEnvironment`.

**Mic**

- `voiceInputAvailableAtom` goes away. The mobile session waits for the stored grant, preferences and the local probe, then reports a specific "can't be used" reason before `requestPermission` runs. This needs a small optional hook on the shared controller (`packages/client-runtime/src/voice-input/controller.ts`), which today asks for permission before `prepare`.
- `useVoiceInputController` reports "busy elsewhere" as disabled rather than unavailable.
- The hide checks in `ComposerDictationControl.tsx`, `ScheduledTaskPromptField.tsx` and `GlobalVoiceInputControl.tsx` are removed.

### Local proof

1. Mac harness: the same `ParakeetEngine.swift` built for macOS against FluidAudio 0.15.8 transcribes a known spoken fixture and the text is asserted; it also asserts that load with the files removed fails without touching the network.
2. Unit tests for engine selection, preference parsing, each mic state in B1–B4, the launch window in B2, and native error mapping.
3. iOS Simulator (iPhone Duo and iPhone 18 Pro): download → preparing → selected → cancel → remove, and the mic in states B1–B4, with screenshots.
4. Signed install on a physical iPhone with `vp run update:ios`.
5. `vp run check:changed`, `vp run check:mtalk`, `vp run i18n:check`.

**Left to a person:** speaking into the real phone, and how speed and battery feel.

### Plan review

Five models reviewed the plan before sign-off. What they changed:

- The first draft assumed FluidAudio's load never downloads. It does, and it purges on failure; the design now uses the pure-download and local-only calls with offline mode and a ready marker (A3, A5, A19, A28).
- A CPU-only path for older chips became possible once download and load were separated (A7, D5).
- Added cases: cancel aftermath, full disk, backups, method changes mid-dictation, backgrounding during transcription, very short clips, load failure while speaking, spacing for non-Latin scripts, the Apple Speech row on iOS 18–25.
- The mic work covers every reason a chosen Mac can't be used (B1), the launch window (B2), the permission-prompt ordering (B2b), and all four call sites (B11).

## 8. Build Record

Not started. To be filled in as the build lands: what was built, key files, proof results, and follow-ups.
