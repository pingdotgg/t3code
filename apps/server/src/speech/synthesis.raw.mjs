const { createRequire, findPackageJSON } = await import("node:module");
const { readFileSync } = await import("node:fs");
const { dirname, join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const clips = new Map();
const packageJson = (name) => {
  const path = findPackageJSON(name, baseUrl);
  if (!path) throw new Error("The " + name + " package is unavailable.");
  return path;
};
let model;
let loadOnCpu;
let aligner;
let lame;
const loadKoffi = () => {
  const koffiPath = packageJson("koffi");
  return createRequire(koffiPath)(dirname(koffiPath));
};
let cancelled = false;
const reply = (message) => process.send({ type: "t3-synthesis-reply", ...message });
// lamejs returns Int8Array, which the parent would not recognize as audio bytes.
const chunk = (bytes) => {
  if (bytes.length)
    process.send({
      type: "t3-synthesis-chunk",
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length),
    });
};
process.on("message", async (message) => {
  if (message.kind === "cancel") {
    cancelled = true;
    return;
  }
  try {
    if (message.kind === "loadAligner") {
      aligner = bindAudioCpp(loadKoffi(), message.libraryPath).loadAligner(message.modelPath, {
        backend: message.backend,
        threads: message.threads,
      });
      reply({ ok: true, backend: aligner.backend });
    } else if (message.kind === "align") {
      reply({ ok: true, words: aligner.align(message.request) });
    } else if (message.kind === "load") {
      const koffi = loadKoffi();
      const lamePath = packageJson("@breezystack/lamejs");
      const lameEntry = join(dirname(lamePath), JSON.parse(readFileSync(lamePath, "utf8")).module);
      lame = await import(pathToFileURL(lameEntry).href);
      const library = bindAudioCpp(koffi, message.libraryPath);
      loadOnCpu = () =>
        library.loadSpeechModel(message.modelPath, { backend: "cpu", threads: message.threads });
      model = library.loadSpeechModel(message.modelPath, {
        backend: message.backend,
        threads: message.threads,
      });
      reply({ ok: true, backend: model.backend, languages: model.languages });
    } else if (message.kind === "synthesize") {
      cancelled = false;
      // One encoder across every part keeps the MP3 a single seamless stream.
      let encoder;
      let limiter;
      let format;
      // The line each part of the audio speaks, so its words can be aligned to that text.
      let span;
      const emit = async (samples) => {
        const pcm = pcm16Mono(samples, format.channels);
        if (pcm.length)
          process.send({ type: "t3-synthesis-pcm", pcm, rate: format.sampleRate, span });
        // Encoding a text chunk takes longer than synthesizing it, so send it slice by slice.
        for (let start = 0; start < pcm.length && !cancelled; start += ENCODE_SLICE_SAMPLES) {
          chunk(encoder.encodeBuffer(pcm.subarray(start, start + ENCODE_SLICE_SAMPLES)));
          // Lets IPC deliver the slice, and a cancel arrive, before the next one.
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      const { voiceClip, ...request } = message.request;
      if (voiceClip && !clips.has(voiceClip))
        clips.set(voiceClip, wavAudio(readFileSync(voiceClip)));
      const voiceAudio = voiceClip && clips.get(voiceClip);
      const { lines, ...options } = request;
      const pending = lines.map(({ text, start, end }) => ({ text, span: { start, end } }));
      while (pending.length && !cancelled) {
        const { text, span: line, retried } = pending.shift();
        span = line;
        let spoke = false;
        let stream;
        try {
          stream = model.stream({ ...options, text, ...(voiceAudio && { voiceAudio }) });
          while (!cancelled) {
            const audio = stream.next();
            if (!audio) break;
            spoke = true;
            encoder ??= new lame.Mp3Encoder(1, audio.sampleRate, mp3Kbps(audio.sampleRate));
            format ??= { sampleRate: audio.sampleRate, channels: audio.channels };
            limiter ??= peakLimiter(audio.sampleRate, audio.channels);
            await emit(limiter.limit(audio.samples));
          }
        } catch (error) {
          // A line already partly heard cannot be said again without repeating it.
          if (spoke) throw error;
          // Kitten 2's quantized Vulkan sampler can fail on just one sentence. Retry it
          // once with fresh sampling state, switching off Vulkan for subsequent lines too.
          if (!retried && String(error).includes("Kitten TTS 2 sampler has no finite logits")) {
            if (model.backend === "vulkan") {
              const previous = model;
              model = loadOnCpu();
              previous.dispose();
            }
            pending.unshift({ text, span: line, retried: true });
            continue;
          }
          // Supertonic refuses a character outside its vocabulary, naming it; drop and retry.
          const unknown = /no entry for codepoint (\d+)/.exec(String(error));
          const skipped = unknown && text.replaceAll(String.fromCodePoint(Number(unknown[1])), " ");
          // Kokoro refuses a stretch over its phoneme limit without splitting it itself.
          const halves = /exceeds \d+ symbols/.test(String(error)) && splitAtPunctuation(text);
          if (skipped && skipped !== text) {
            if (skipped.trim()) pending.unshift({ text: skipped, span: line });
          } else if (halves) pending.unshift(...halves.map((half) => ({ text: half, span: line })));
          else throw error;
        } finally {
          stream?.close();
        }
      }
      if (encoder && !cancelled) {
        await emit(limiter.flush());
        chunk(encoder.flush());
      }
      reply({ ok: true });
    }
  } catch (error) {
    reply({
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
});
// Exit teardown under in-flight native inference can crash, so terminate without it.
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
