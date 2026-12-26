// Run native inference in a disposable process so a stuck native call can be killed.
import { once } from 'node:events';
const speech = await import(process.env.T3_SPEECH_MODULE || 'transcribe-cpp');

async function load(path, backend) {
  let placement = { backend };
  if (backend.startsWith('gpu:')) {
    const device = speech.getAvailableBackends().find(item =>
      (item.deviceType === 'gpu' || item.deviceType === 'igpu') &&
      JSON.stringify([item.kind, item.deviceId ?? item.name]) === backend.slice(4));
    if (!device) throw new Error('Selected GPU is unavailable');
    placement = { device };
  }
  return speech.TranscribeModel.load(path, placement);
}

function nativeOptions(model, rawOptions) {
  const options = { ...rawOptions };
  if (!model.capabilities?.supportsTranslate) { delete options.task; delete options.targetLanguage; }
  if (typeof model.supports === 'function' && !model.supports('vocabulary')) delete options.vocabulary;
  if (options.language) {
    const requested = options.language.toLowerCase().replaceAll('_', '-');
    const languages = model.capabilities?.languages || [];
    const match = languages.find(lang => lang.toLowerCase().replaceAll('_', '-') === requested)
      || (!requested.includes('-') && languages.find(lang => lang.toLowerCase().replaceAll('_', '-').split('-')[0] === requested));
    if (match) options.language = match;
    // Pass unmatched languages through; native models can support languages not advertised.
  }
  return options;
}

function decodePcmBase64(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length % 4 !== 0) throw new Error('Invalid PCM length');
  const pcm = new Float32Array(bytes.length / 4);
  for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readFloatLE(i * 4);
  return pcm;
}

async function filterSilenceWithVad(pcm, vadPath) {
  if (!vadPath || typeof speech.TranscribeModel?.load !== 'function') return pcm;
  let vadModel;
  let vad;
  try {
    vadModel = await speech.TranscribeModel.load(vadPath, { backend: 'cpu' });
    if (typeof vadModel.createVadSession !== 'function') return pcm;
    vad = vadModel.createVadSession({ nThreads: 1 });
    await vad.streamReset();
    const frame = 512;
    const kept = [];
    for (let offset = 0; offset + frame <= pcm.length; offset += frame) {
      const slice = pcm.subarray(offset, offset + frame);
      const res = await vad.streamFeed(slice);
      if ((res?.probs?.[0] ?? 1) >= 0.3) kept.push(slice);
    }
    const rem = pcm.length % frame;
    if (rem > 0) kept.push(pcm.subarray(pcm.length - rem));
    const total = kept.reduce((sum, part) => sum + part.length, 0);
    const out = new Float32Array(total);
    let pos = 0;
    for (const part of kept) { out.set(part, pos); pos += part.length; }
    return out;
  } catch {
    return pcm;
  } finally {
    try { vad?.dispose?.(); } catch {}
    try { vadModel?.dispose?.(); } catch {}
  }
}

function offlineWindowSamples(model) {
  const maxAudioMs = model.capabilities?.maxAudioMs ?? 0;
  return Math.min(640000, maxAudioMs > 0 ? Math.max(1, Math.floor(maxAudioMs * 8)) : 640000);
}

async function transcribe(model, pcm, rawOptions) {
  const options = nativeOptions(model, rawOptions);
  // Some models reject inputs below their advertised maximum. Split those errors
  // recursively, preserving order and avoiding an unbounded retry loop.
  async function run(chunk) {
    try { return (await model.transcribe(chunk, options)).text.trim(); }
    catch (error) {
      if (chunk.length <= 4000 || !['OutputTruncated', 'InputTooLong'].includes(error?.constructor?.name)) throw error;
      const middle = Math.floor(chunk.length / 2);
      return [await run(chunk.subarray(0, middle)), await run(chunk.subarray(middle))].filter(Boolean).join(' ');
    }
  }
  if (typeof model.supports === 'function' && model.supports('long_form')) return run(pcm);
  const maximum = offlineWindowSamples(model);
  const texts = [];
  for (let start = 0; start < pcm.length; start += maximum) texts.push(await run(pcm.subarray(start, start + maximum)));
  return texts.filter(Boolean).join(' ').trim();
}

async function runSingleShot() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  const input = JSON.parse(data);
  let model;
  let cpu = input.acceleration === 'cpu';
  try { model = await load(input.path, input.acceleration); }
  catch (error) {
    if (input.acceleration !== 'auto') throw error;
    model = await load(input.path, 'cpu');
    cpu = true;
  }
  if (input.pcm !== undefined) {
    let pcm = decodePcmBase64(input.pcm);
    if (input.filterSilence && input.vadPath) {
      pcm = await filterSilenceWithVad(pcm, input.vadPath);
    }
    let text;
    try { text = await transcribe(model, pcm, input.options); }
    catch (error) {
      if (input.acceleration !== 'auto' || cpu) throw error;
      model = await load(input.path, 'cpu');
      text = await transcribe(model, pcm, input.options);
    }
    process.stdout.write(JSON.stringify({ text }));
  } else process.stdout.write('{}');
}

// Keep the old five-minute bound on any one native session. A model may retain
// audio internally even though we never keep a replay log in the worker.
const nativeWindowSamples = 16000 * 5 * 60;
// Even fully JSON-escaped this fits the server's 1 MiB worker reply limit.
const maxTranscriptLength = 100000;

async function beginRecording(model, msg) {
  const options = nativeOptions(model, msg.options || {});
  const partialText = msg.partialText !== false;
  const native = model.capabilities?.supportsStreaming && typeof model.createSession === 'function';
  // Offline models, including long_form models, only see complete, bounded
  // windows and one final tail. Don't re-decode the recording on every feed.
  const pending = native ? null : new Float32Array(offlineWindowSamples(model));
  let count = 0;
  let revision = 0;
  let completed = '';
  let session;
  let stream;

  function append(text) {
    const part = text.trim();
    if (part) completed = completed ? `${completed} ${part}` : part;
    if (completed.length > maxTranscriptLength) throw new Error('Speech transcript too large');
  }

  async function openNative() {
    session = model.createSession();
    stream = await session.stream(options);
  }

  function dispose() {
    try { stream?.reset?.(); } finally { session?.dispose?.(); }
    stream = session = undefined;
  }

  async function flush() {
    if (!count) return;
    if (native) {
      if (typeof stream.finalize === 'function') {
        await stream.finalize();
        append(stream.text.full);
      } else {
        // Older R3 runtimes return the final transcript from finish().
        const result = await stream.finish();
        append(typeof result === 'string' ? result :
          result?.text ?? stream.text?.full ?? stream.text?.committed);
      }
    } else {
      let pcm = pending.subarray(0, count);
      if (msg.filterSilence && msg.vadPath) pcm = await filterSilenceWithVad(pcm, msg.vadPath);
      if (pcm.length) append(await transcribe(model, pcm, options));
    }
    count = 0;
  }

  if (native) await openNative();
  return {
    dispose,
    async feed(pcm) {
      // A 64,000 byte wire frame can hold up to two seconds of PCM16.
      if (!pcm.length || pcm.length > 32000) throw new Error('Invalid speech chunk');
      let text = null;
      if (native) {
        const rotate = count + pcm.length > nativeWindowSamples;
        if (rotate) {
          await flush();
          dispose();
          await openNative();
        }
        const update = await stream.feed(pcm);
        count += pcm.length;
        if (partialText && (rotate || update?.committedChanged || update?.tentativeChanged)) {
          const { committed = '', tentative = '' } = stream.text;
          const prefix = completed ? `${completed} ` : '';
          if (prefix.length + committed.length + tentative.length > maxTranscriptLength)
            throw new Error('Speech transcript too large');
          text = { committed: prefix + committed, tentative };
        }
      } else {
        const before = completed.length;
        for (let offset = 0; offset < pcm.length;) {
          const size = Math.min(pending.length - count, pcm.length - offset);
          pending.set(pcm.subarray(offset, offset + size), count);
          count += size;
          offset += size;
          if (count === pending.length) await flush();
        }
        if (partialText && completed.length !== before) text = { committed: completed, tentative: '' };
      }
      return { ok: true, revision: ++revision, text };
    },
    async finish() {
      await flush();
      return { ok: true, text: completed };
    },
  };
}

async function runStreamMode() {
  let model;
  let recording;
  async function handle(msg) {
    switch (msg.kind) {
      case 'load': {
        const acceleration = msg.acceleration || 'auto';
        try { model = await load(msg.path, acceleration); }
        catch (error) {
          if (acceleration !== 'auto') throw error;
          model = await load(msg.path, 'cpu');
        }
        return { ok: true, backend: model.backend || 'cpu', supportsStreaming: Boolean(model.capabilities?.supportsStreaming) };
      }
      case 'begin':
        recording?.dispose();
        recording = await beginRecording(model, msg);
        return { ok: true };
      case 'feed':
        return recording.feed(decodePcmBase64(msg.pcm));
      case 'finish': {
        const result = await recording.finish();
        recording.dispose();
        recording = undefined;
        return result;
      }
      default: throw new Error('Unknown worker command');
    }
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  try {
    for await (const chunk of process.stdin) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        if (idx > 300000) throw new Error('Worker command too large');
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const reply = await handle(JSON.parse(line));
        if (!process.stdout.write(JSON.stringify(reply) + '\n')) await once(process.stdout, 'drain');
      }
      if (buffer.length > 300000) throw new Error('Worker command too large');
    }
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(error) }) + '\n');
  } finally {
    recording?.dispose();
  }
}

try {
  if (process.argv.includes('--stream')) {
    await runStreamMode();
  } else {
    await runSingleShot();
  }
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
