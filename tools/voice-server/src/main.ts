import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { decodeToWav, isSilent, run, T3CliSender, WhisperTranscriber } from "./adapters.ts";
import { dataDirectory, readConfig, showsLivePreview, writeLink } from "./config.ts";
import { CloudEngine, type Engine, engineOrder, LocalEngine } from "./engines.ts";
import { requestCloudGrant } from "./cloudGrant.ts";
import { createHttpServer } from "./httpServer.ts";
import { JobStore } from "./jobStore.ts";
import { LiveTranscriber } from "./live.ts";
import { ProgressTracker } from "./progress.ts";
import { correctTranscript, readVocabulary } from "./vocabulary.ts";
import { VocabularyClient, VocabularyConflictError } from "./vocabularySync.ts";
import { closeLeftoverProcess, WhisperServer } from "./whisperServer.ts";
import { Worker } from "./worker.ts";

const LIVE_RECOGNIZE_TIMEOUT_MILLIS = 30_000;
const LIVE_PURGE_INTERVAL_MILLIS = 60_000;
const VOCABULARY_PULL_INTERVAL_MILLIS = 5 * 60_000;

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

async function serve(): Promise<void> {
  const config = await readConfig();
  const environmentId = (
    await NodeFSP.readFile(
      NodePath.join(NodeOS.homedir(), ".t3", "userdata", "environment-id"),
      "utf8",
    )
  ).trim();
  // New per start: only the T3 server reads the link file, and it reads it per request.
  const token = NodeCrypto.randomBytes(32).toString("base64url");
  const store = new JobStore(NodePath.join(dataDirectory(), "jobs"));
  await store.load();
  const whisperPidFile = NodePath.join(dataDirectory(), "whisper.pid");
  await closeLeftoverProcess(whisperPidFile, "whisper-server");
  const whisper = new WhisperServer(config, whisperPidFile, log);
  const engines = engineOrder(config).map((name): Engine =>
    name === "cloud"
      ? new CloudEngine(config, run, Date.now, log)
      : new LocalEngine(config, whisper, run, log),
  );
  log(`engines: ${engines.map((engine) => engine.name).join(", ")}`);
  // Without the local engine this host never starts whisper-server: weak hosts are cloud only.
  const runsWhisper = engines.some((engine) => engine.name === "local");
  const previews = showsLivePreview(config, runsWhisper);
  if (runsWhisper && !previews) log("live preview off (livePreview: false)");
  const vocabulary = new VocabularyClient(config.cloud);
  const pullVocabulary = () =>
    vocabulary.pull().then(
      (changed) => changed && log(`vocabulary updated to revision ${readVocabulary().revision}`),
      (error: unknown) => log(`vocabulary pull failed, keeping the cached copy: ${String(error)}`),
    );
  await pullVocabulary();
  setInterval(() => void pullVocabulary(), VOCABULARY_PULL_INTERVAL_MILLIS).unref();
  const progress = new ProgressTracker({ file: NodePath.join(dataDirectory(), "speed.json") });
  await progress.load();
  const worker = new Worker({
    store,
    transcriber: new WhisperTranscriber(config, store, engines, log, progress),
    sender: new T3CliSender(config),
    log,
  });
  await worker.recover();
  worker.start();

  // The preview runs a growing window again and again: on Workers AI that would cost several
  // times the recording, so it stays on this host's whisper.cpp, and a cloud-only host has none.
  const live = new LiveTranscriber({
    directory: NodePath.join(dataDirectory(), "live"),
    decode: async (audio, wav, startSeconds) => {
      await decodeToWav(config, audio, wav, startSeconds);
    },
    isSilent: (wav) => isSilent(config, wav),
    recognize: previews
      ? (wav, language) =>
          whisper.recognize(wav, language, {
            timeoutMillis: LIVE_RECOGNIZE_TIMEOUT_MILLIS,
            preview: true,
          })
      : null,
    isBusy: () =>
      store.all().some((job) => job.status === "queued" || job.status === "transcribing"),
    correct: correctTranscript,
    log,
  });
  await live.reset();
  setInterval(() => void live.purgeIdle(), LIVE_PURGE_INTERVAL_MILLIS).unref();

  const server = createHttpServer({
    store,
    token,
    environmentId,
    onJobCreated: () => worker.notify(),
    warm: () => {
      if (!previews) return;
      whisper.warm().catch((error: unknown) => log(`warm-up failed: ${String(error)}`));
    },
    live,
    log,
    progress,
    cloudGrant: (label) => requestCloudGrant(config.cloud, label),
  });
  server.requestTimeout = 0;
  server.listen(config.port, "127.0.0.1", () => {
    log(`listening on 127.0.0.1:${config.port}`);
    void writeLink({ url: `http://127.0.0.1:${config.port}`, token, environmentId }).catch(
      (error: unknown) => log(`writing the T3 link failed: ${String(error)}`),
    );
  });

  const shutdown = () => {
    server.close();
    whisper.stop();
    void worker.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/** `vocabulary pull|push|show`: the voice-vocabulary skill edits the shared copy with these. */
async function vocabularyCommand(action: string | undefined, author: string): Promise<void> {
  const config = await readConfig().catch(() => ({ cloud: undefined }));
  const client = new VocabularyClient(config.cloud);
  if (action === "pull") {
    const changed = await client.pull();
    console.log(
      changed ? `pulled revision ${readVocabulary().revision}` : "already on the shared revision",
    );
    return;
  }
  if (action === "push") {
    try {
      const saved = await client.push(author);
      console.log(`saved revision ${saved.revision}`);
    } catch (error) {
      if (!(error instanceof VocabularyConflictError)) throw error;
      console.error(error.message);
      process.exitCode = 2;
    }
    return;
  }
  if (action === "show") {
    console.log(JSON.stringify(await client.fetchShared(), null, 2));
    return;
  }
  console.error("usage: main.ts vocabulary pull | push [--author <name>] | show");
  process.exitCode = 1;
}

const [command, ...rest] = process.argv.slice(2);
if (command === "vocabulary") {
  const authorAt = rest.indexOf("--author");
  await vocabularyCommand(rest[0], authorAt === -1 ? "" : (rest[authorAt + 1] ?? ""));
} else {
  await serve();
}
