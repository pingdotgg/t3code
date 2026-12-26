import fs from 'node:fs';
export const TranscribeModel = {
  async load(path, placement) {
    const config = JSON.parse(path.startsWith('{') ? path : fs.readFileSync(path));
    return {
      capabilities: {
        supportsTranslate: false, languages: ['en-US'], maxAudioMs: config.maxAudioMs,
        supportsStreaming: !!config.streaming,
      },
      supports(name) { return name === 'long_form' && !!config.longForm; },
      async transcribe(pcm, options) {
        if (config.failAuto && placement.backend === 'auto') throw new Error('device failure');
        if (config.rejectAbove && pcm.length > config.rejectAbove) throw new (class InputTooLong extends Error {})();
        if (config.windowLimit && pcm.length > config.windowLimit) throw new Error('offline window exceeded');
        if (options.task || options.vocabulary || options.language !== 'en-US') throw new Error('bad options');
        return { text: `${placement.backend}:${pcm.length}` };
      },
      createSession() {
        let samples = 0, first, last, finalized = false;
        return {
          async stream() {
            return {
              async feed(pcm) {
                if (config.stall) await new Promise(resolve => setTimeout(resolve, 60000));
                if (finalized || !(pcm instanceof Float32Array)) throw new Error('bad feed');
                samples += pcm.length;
                if (samples > 16000 * 300) throw new Error('native window exceeded');
                first ??= pcm[0];
                last = pcm.at(-1);
                return { committedChanged: !config.unchanged };
              },
              get text() {
                if (!finalized && config.noPreviews) throw new Error('preview not requested');
                return {
                  committed: 'code x ', tentative: 'today',
                  full: finalized ? (config.outputLength ? 'x'.repeat(config.outputLength) : `um code x ${samples}:${first}:${last}`) : 'not finalized',
                };
              },
              finalize: config.legacy ? undefined : async () => { finalized = true; },
              finish: config.legacy ? async () => ({ text: `legacy:${samples}` }) : undefined,
              reset() {},
            };
          },
          dispose() {},
        };
      },
    };
  },
};
