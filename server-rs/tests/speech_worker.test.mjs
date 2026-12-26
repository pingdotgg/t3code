import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('../src/speech_worker.mjs', import.meta.url));
const speechModule = new URL('./fixtures/mock_speech.mjs', import.meta.url).href;

function run(config, samples, acceleration = 'auto') {
  const dir = mkdtempSync(join(tmpdir(), 'speech-test-'));
  try {
    const path = join(dir, 'model.json');
    writeFileSync(path, JSON.stringify(config));
    const result = spawnSync(process.execPath, [worker], {
      input: JSON.stringify({ path, acceleration, pcm: Buffer.alloc(samples * 4).toString('base64'), options: {language:'en', task:'translate', vocabulary:['word']} }),
      env: {...process.env, T3_SPEECH_MODULE: speechModule},
      encoding: 'utf8', maxBuffer: 10_000_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).text;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
test('chunks bounded models and normalizes options', () => {
  assert.equal(run({maxAudioMs: 2000}, 20000), 'auto:16000 auto:4000');
});
test('splits rejected long form chunks recursively', () => {
  assert.equal(run({longForm:true, rejectAbove:5000}, 16000), 'auto:4000 auto:4000 auto:4000 auto:4000');
});
test('replays the entire recording on CPU after auto inference failure', () => {
  assert.equal(run({maxAudioMs:2000, failAuto:true}, 20000), 'cpu:16000 cpu:4000');
});

function stream(config, commands) {
  const messages = [{kind: 'load', path: JSON.stringify(config)}, ...commands];
  const result = spawnSync(process.execPath, [worker, '--stream'], {
    input: messages.map(msg => JSON.stringify(msg) + '\n').join(''),
    env: {...process.env, T3_SPEECH_MODULE: speechModule},
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const [loaded, ...replies] = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(loaded.ok, true);
  return replies;
}
const begin = { kind: 'begin', options: { language: 'en' } };
const feed = samples => ({kind: 'feed', pcm: Buffer.alloc(samples * 4).toString('base64')});
const finish = { kind: 'finish' };

test('previews are optional but revisions and finalized native text are not', () => {
  const config = {streaming: true, noPreviews: true};
  assert.deepEqual(stream(config, [{...begin, partialText: false}, feed(1), feed(3), finish]), [
    {ok: true}, {ok: true, revision: 1, text: null}, {ok: true, revision: 2, text: null},
    {ok: true, text: 'um code x 4:0:0'},
  ]);
  assert.deepEqual(stream({streaming: true, legacy: true}, [begin, feed(5), finish]), [
    {ok: true}, {ok: true, revision: 1, text: {committed: 'code x ', tentative: 'today'}},
    {ok: true, text: 'legacy:5'},
  ]);
});

test('native windows finalize in order, keep the preview prefix and reset between recordings', () => {
  const frames = Array(150).fill(feed(32000));
  const replies = stream({streaming: true}, [begin, ...frames, feed(5), finish, begin, feed(1), finish]);
  assert.deepEqual(replies.at(-5), {
    ok: true, revision: 151, text: {committed: 'um code x 4800000:0:0 code x ', tentative: 'today'},
  });
  assert.equal(replies.at(-4).text, 'um code x 4800000:0:0 um code x 5:0:0');
  assert.equal(replies.at(-2).revision, 1);
  assert.equal(replies.at(-1).text, 'um code x 1:0:0');
});

test('buffered models consume bounded stable windows once, even across frame boundaries', () => {
  for (const longForm of [true, false]) {
    const config = {longForm, maxAudioMs: 2000, windowLimit: 16000};
    const commands = [begin, feed(8000), feed(32000), feed(8001), finish];
    const replies = stream(config, commands);
    assert.deepEqual(replies.map(reply => reply.text), [
      undefined, null, {committed: 'auto:16000 auto:16000', tentative: ''},
      {committed: 'auto:16000 auto:16000 auto:16000', tentative: ''},
      'auto:16000 auto:16000 auto:16000 auto:1',
    ]);
    const muted = stream(config, [{...begin, partialText: false}, ...commands.slice(1)]);
    assert.deepEqual(muted.slice(1, -1).map(r => r.text), [null, null, null]);
    assert.deepEqual(muted.at(-1), replies.at(-1));
  }
});

test('fails closed on excessive output and invalid chunk sizes', () => {
  const config = {streaming: true, outputLength: 100001};
  for (const input of [[begin, feed(1), finish], [begin, feed(0)], [begin, feed(32001)]]) {
    assert.equal(stream(config, input).at(-1).ok, false);
  }
});
