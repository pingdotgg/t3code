let speech;
let model;
let threads;
let vadModel;
let vad;
let session;
let offlineSession;
let stream;
let audio;
let options;
let nativeStreaming;
let rehears;
let live;
let useVad;
let filtering;
let scored;
let revision;
let texts;
let heardAudio;
const warnVad = () =>
  console.warn(
    "Silero silence filtering unavailable; preserving raw recording and using bounded ASR chunks.",
  );
// Rehearing gives live text even to a model that has no stream of its own.
const streams = () => rehears !== undefined || model.capabilities.supportsStreaming;
const resetAsr = () => {
  if (stream) stream.reset();
  if (session) session.dispose();
  if (offlineSession) offlineSession.dispose();
  stream = session = offlineSession = live = undefined;
};
// Chinese and Japanese put no spaces between words, and the decoder's word list then drops
// characters or returns a whole sentence as one word.
const spaceless = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
class SpacelessText extends Error {}
const hear = async (pcm) => {
  let result;
  try {
    result = await session.run(pcm, { ...options, timestamps: "word" });
  } catch (error) {
    // A pass cut off at the output limit still heard the words before it. The next one starts over.
    if (!error?.partialResult) throw error;
    result = error.partialResult;
  }
  if (spaceless.test(result.text)) throw new SpacelessText();
  return result.words;
};
// Gives such a recording the pause-by-pause path of a model that never streams, from its start.
const stopRehearing = (error) => {
  if (!(error instanceof SpacelessText)) throw error;
  resetAsr();
  nativeStreaming = false;
};
const newAudio = (filterSilence) =>
  createSpeechAudio({
    frameSamples: 512,
    filterSilence,
    nativeStreaming: nativeStreaming && !rehears,
    longForm: model.supports("long_form"),
    maxAudioMs: model.capabilities.maxAudioMs,
  });
const openAsr = async () => {
  if (nativeStreaming && rehears) {
    // The library allows one run or open stream per model, so live text comes from repeated runs.
    session = model.createSession(rehears);
    live = createLiveTranscript(hear);
  } else if (nativeStreaming) {
    session = model.createSession(threads);
    stream = await session.stream(options);
  }
};
const disposeVad = () => {
  vad?.dispose();
  vadModel?.dispose();
  vad = vadModel = undefined;
};
const loadVad = async (vadPath) => {
  if (vadModel) return;
  vadModel = await speech.TranscribeModel.load(vadPath, { backend: "cpu" });
  if (vadModel.vadInfo.sampleRate !== 16000 || vadModel.vadInfo.frameSamples !== 512)
    throw new Error("Unsupported Silero model frames.");
  vad = vadModel.createVadSession({ nThreads: 1 });
};
const begin = async (message, live) => {
  resetAsr();
  options = message.options;
  filtering = message.filterSilence;
  nativeStreaming = live && streams();
  texts = [];
  scored = revision = 0;
  heardAudio = false;
  useVad =
    Boolean(message.vadPath) &&
    (message.filterSilence ||
      ((!nativeStreaming || rehears !== undefined) && !model.supports("long_form")));
  if (useVad) {
    try {
      await loadVad(message.vadPath);
      await vad.streamReset();
    } catch {
      disposeVad();
      useVad = false;
      warnVad();
    }
  }
  audio = newAudio(useVad && message.filterSilence);
  await openAsr();
};
const transcribe = async (pcm) => {
  try {
    // One session serves every chunk of a recording. model.transcribe would open its own with
    // the library's default thread count.
    offlineSession ??= model.createSession(threads);
    texts.push((await offlineSession.run(pcm, options)).text);
  } catch (error) {
    // A session that failed a run is not trusted with the next one.
    offlineSession?.dispose();
    offlineSession = undefined;
    if (
      (error?.constructor?.name !== "OutputTruncated" &&
        error?.constructor?.name !== "InputTooLong") ||
      pcm.length <= 4000
    )
      throw error;
    const middle = Math.floor(pcm.length / 2);
    await transcribe(pcm.subarray(0, middle));
    await transcribe(pcm.subarray(middle));
  }
};
const decode = async (final) => {
  let preview = null;
  for (const pcm of audio.take(final)) {
    if (!pcm.length) continue;
    heardAudio = true;
    if (nativeStreaming) {
      const update = await stream.feed(pcm);
      if (update.committedChanged || update.tentativeChanged) {
        const text = stream.text;
        preview = { committed: text.committed, tentative: text.tentative };
      }
    } else {
      await transcribe(pcm);
      preview = { committed: texts.join(" ").trim(), tentative: "" };
    }
  }
  return preview;
};
// A detector that fails or is switched off counts everything as speech. With filtering off it
// only finds pauses to split at, and nothing is left out of the live text.
const score = (firstFrame, probs) => {
  audio.score(firstFrame, probs);
  live?.score(filtering ? probs : probs.map(() => 1));
};
const feed = async (pcm, final = false) => {
  if (pcm) {
    audio.append(pcm);
    live?.append(pcm);
  }
  try {
    if (useVad) {
      if (pcm) {
        const result = await vad.streamFeed(pcm);
        score(result.firstFrame, result.probs);
        if (result.firstFrame + result.probs.length !== Math.floor(audio.samples() / 512))
          throw new Error("Incomplete Silero frames.");
      }
      if (final) {
        const result = await vad.streamFlush();
        score(result.firstFrame, result.probs);
        if (result.firstFrame + result.probs.length !== Math.ceil(audio.samples() / 512))
          throw new Error("Incomplete Silero tail.");
      }
    } else {
      const count = final ? Math.ceil(audio.samples() / 512) : Math.floor(audio.samples() / 512);
      score(scored, new Array(count - scored).fill(1));
      scored = count;
    }
  } catch {
    // Replay on optional VAD failure, including audio it had withheld; ASR errors stay separate.
    const raw = audio.audio();
    useVad = false;
    warnVad();
    resetAsr();
    texts = [];
    heardAudio = false;
    audio = newAudio(false);
    audio.append(raw);
    scored = final ? Math.ceil(raw.length / 512) : Math.floor(raw.length / 512);
    await openAsr();
    live?.append(raw);
    score(0, new Array(scored).fill(1));
  }
  if (live) {
    if (final) return null;
    try {
      return await live.preview();
    } catch (error) {
      stopRehearing(error);
    }
  }
  return await decode(final);
};
process.on("message", async (message) => {
  try {
    if (message.kind === "load") {
      speech = await loadSpeechModule(message.moduleUrl);
      const { TranscribeModel, getAvailableBackends } = speech;
      const device = message.acceleration.startsWith("gpu:")
        ? getAvailableBackends().find(
            (item) =>
              (item.deviceType === "gpu" || item.deviceType === "igpu") &&
              JSON.stringify([item.kind, item.deviceId ?? item.name]) ===
                message.acceleration.slice(4),
          )
        : undefined;
      if (message.acceleration.startsWith("gpu:") && !device)
        throw new Error("The selected speech GPU is unavailable.");
      model = await TranscribeModel.load(
        message.path,
        device ? { device } : { backend: message.acceleration },
      );
      threads = { nThreads: message.nThreads };
      // Hearing the phrase again on every update needs a dedicated GPU, word times and a model
      // fast enough to repeat itself; anything else keeps its own stream or waits for a pause.
      // The GPU does the work, so a few threads are as fast as many and leave cores for agents.
      rehears =
        model.device?.deviceType === "gpu" &&
        ((model.capabilities.supportsStreaming && model.accepts?.({ kind: "parakeet_buffered" })) ||
          model.arch === "cohere_v2")
          ? { nThreads: Math.min(4, message.nThreads) }
          : undefined;
      if (rehears) {
        // The driver compiles its pipelines on the first run of each size class, for up to 20
        // seconds each until it has cached them. These lengths reach every class a live pass can
        // use: 32, 64 and 128 frames (2.54, 5.1 and 10.2 s) have their own.
        const warm = model.createSession(rehears);
        for (const seconds of [0.4, 2, 2.54, 4, 5.1, 8, 10.2])
          await warm
            .run(new Float32Array(Math.round(seconds * 16000)), { timestamps: "word" })
            .catch(() => undefined);
        warm.dispose();
      }
      // Loading Silero with the model keeps the first recording from waiting on it.
      if (message.vadPath) await loadVad(message.vadPath).catch(disposeVad);
      process.send({
        type: "t3-speech-reply",
        ok: true,
        backend: model.backend,
        languages: model.capabilities.languages,
        supportsStreaming: streams(),
        supportsLongForm: model.supports("long_form"),
        rehears: rehears !== undefined,
        supportsTranslation: model.capabilities.supportsTranslate,
        supportsVocabulary: model.supports("vocabulary"),
      });
    } else if (message.kind === "begin") {
      await begin(message, true);
      process.send({ type: "t3-speech-reply", ok: true });
    } else if (message.kind === "feed") {
      const preview = await feed(message.pcm);
      process.send({ type: "t3-speech-reply", ok: true, revision: ++revision, preview });
    } else if (message.kind === "finish") {
      await feed(undefined, true);
      if (stream && heardAudio) await stream.finalize();
      let text;
      if (live) {
        try {
          text = await live.finish();
        } catch (error) {
          stopRehearing(error);
          await decode(true);
        }
      }
      text ??= nativeStreaming ? (heardAudio ? stream.text.full : "") : texts.join(" ").trim();
      resetAsr();
      audio = undefined;
      process.send({ type: "t3-speech-reply", ok: true, text });
    } else if (message.kind === "reset") {
      resetAsr();
      if (vad) await vad.streamReset();
      audio = undefined;
      process.send({ type: "t3-speech-reply", ok: true });
    } else if (message.kind === "transcribe") {
      let text;
      try {
        await begin(message, false);
        await feed(message.pcm, true);
        text = texts.join(" ").trim();
      } finally {
        // The offline session lives for this batch only; a loaded model can idle for minutes.
        resetAsr();
        audio = undefined;
      }
      process.send({ type: "t3-speech-reply", ok: true, text });
    }
  } catch (error) {
    process.send({
      type: "t3-speech-reply",
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
});
// Exit teardown under in-flight native inference segfaults, so terminate without it.
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
