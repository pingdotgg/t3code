import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { createHttpServer } from "../src/httpServer.ts";
import { JobStore } from "../src/jobStore.ts";
import { ProgressTracker } from "../src/progress.ts";

const token = "link-token";
const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-http-"));
const store = new JobStore(root);
await store.load();
let created = 0;
let warmed = 0;
const liveChunks = new Map<string, string>();
const endedLive: string[] = [];
const livePath = (id: string) => NodePath.join(root, `live-${id}.aac`);
let progressTime = 0;
const progress = new ProgressTracker({ now: () => progressTime });
const httpTime = 1_000_000;
const server = createHttpServer({
  store,
  now: () => httpTime,
  progress,
  token,
  environmentId: "env-1",
  onJobCreated: () => (created += 1),
  warm: () => (warmed += 1),
  cloudGrant: async (label) => ({
    url: `https://cloud.example/d/token-for-${label}`,
    expiresAt: 42,
  }),
  live: {
    append: async (id, offset, bytes) => {
      const current = liveChunks.get(id) ?? "";
      if (offset !== current.length) {
        return { accepted: false, received: current.length, text: "" };
      }
      const next = current + Buffer.from(bytes).toString("utf8");
      liveChunks.set(id, next);
      await NodeFSP.writeFile(livePath(id), next);
      return { accepted: true, received: next.length, text: `heard ${next}` };
    },
    recorded: (id) => {
      const audio = liveChunks.get(id);
      return audio === undefined ? null : { path: livePath(id), received: audio.length };
    },
    end: async (id) => void endedLive.push(id),
  },
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
NodeTest.after(() => server.close());

const auth = { authorization: `Bearer ${token}` };
const body = (audio: string, meta: object = { mode: "send", threadId: "t", language: "de" }) =>
  `${JSON.stringify(meta)}\n${audio}`;

NodeTest.test("names the speaker the phone set", async () => {
  const upload = (id: string, meta: object) =>
    fetch(`${base}/v1/jobs/${id}`, { method: "PUT", headers: auth, body: body("audio", meta) });
  const meta = { mode: "send", threadId: "t", language: "de" };
  const cases = [
    ["speaker-phone", { ...meta, speaker: " Gerrit " }, "Gerrit"],
    ["speaker-bad-name", { ...meta, speaker: "Ger]rit" }, undefined],
    ["speaker-unnamed", meta, undefined],
  ] as const;
  for (const [id, sent, expected] of cases) {
    const response = await upload(id, sent);
    NodeAssert.equal(((await response.json()) as { speaker: unknown }).speaker, expected ?? null);
    NodeAssert.equal(store.get(id)?.speaker, expected);
  }
  await Promise.all(cases.map(([id]) => store.remove(id)));
});

NodeTest.test("hands the phone a cloud token through this host", async () => {
  const response = await fetch(`${base}/v1/cloud`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ label: "Nils" }),
  });
  NodeAssert.equal(response.status, 200);
  NodeAssert.deepEqual(await response.json(), {
    url: "https://cloud.example/d/token-for-Nils",
    expiresAt: 42,
  });
  const unauthorized = await fetch(`${base}/v1/cloud`, { method: "POST" });
  NodeAssert.equal(unauthorized.status, 401);
});

NodeTest.test("rejects requests without a valid token", async () => {
  NodeAssert.equal((await fetch(`${base}/v1/info`)).status, 401);
  const wrong = await fetch(`${base}/v1/info`, { headers: { authorization: "Bearer nope" } });
  NodeAssert.equal(wrong.status, 401);
  const upload = await fetch(`${base}/v1/jobs/job-00001`, { method: "PUT", body: body("a") });
  NodeAssert.equal(upload.status, 401);
  NodeAssert.equal(store.get("job-00001"), undefined);
});

NodeTest.test("reports the environment it belongs to", async () => {
  const response = await fetch(`${base}/v1/info`, { headers: auth });
  NodeAssert.deepEqual(await response.json(), { environmentId: "env-1" });
});

NodeTest.test(
  "stores the audio before acknowledging and accepts a repeated upload once",
  async () => {
    const first = await fetch(`${base}/v1/jobs/job-00002`, {
      method: "PUT",
      headers: auth,
      body: body("audio-bytes"),
    });
    NodeAssert.equal(first.status, 201);
    NodeAssert.equal(await NodeFSP.readFile(store.audioPath("job-00002"), "utf8"), "audio-bytes");

    const before = created;
    const repeated = await fetch(`${base}/v1/jobs/job-00002`, {
      method: "PUT",
      headers: auth,
      body: body("other"),
    });
    NodeAssert.equal(repeated.status, 200);
    NodeAssert.equal(created, before);
    NodeAssert.equal(await NodeFSP.readFile(store.audioPath("job-00002"), "utf8"), "audio-bytes");
  },
);

NodeTest.test("rejects invalid metadata and path-like ids", async () => {
  const invalid = await fetch(`${base}/v1/jobs/job-00003`, {
    method: "PUT",
    headers: auth,
    body: body("x", { mode: "delete", threadId: "t" }),
  });
  NodeAssert.equal(invalid.status, 400);
  NodeAssert.equal(store.get("job-00003"), undefined);
  const noThread = await fetch(`${base}/v1/jobs/job-00003`, {
    method: "PUT",
    headers: auth,
    body: body("x", { mode: "send", threadId: "" }),
  });
  NodeAssert.equal(noThread.status, 400);
  const newTaskDraft = await fetch(`${base}/v1/jobs/job-00009`, {
    method: "PUT",
    headers: auth,
    body: body("x", { mode: "draft", threadId: "" }),
  });
  NodeAssert.equal(newTaskDraft.status, 201);
  const traversal = await fetch(`${base}/v1/jobs/..%2F..%2Fetc`, { headers: auth });
  NodeAssert.equal(traversal.status, 404);
});

NodeTest.test("reports status and accepts the phone's acknowledgement", async () => {
  const status = await fetch(`${base}/v1/jobs/job-00002`, { headers: auth });
  NodeAssert.equal(((await status.json()) as { status: string }).status, "queued");
  const ack = await fetch(`${base}/v1/jobs/job-00002/ack`, { method: "POST", headers: auth });
  NodeAssert.equal(ack.status, 200);
  NodeAssert.notEqual(store.get("job-00002")?.acknowledgedAt, null);
});

NodeTest.test("lets the phone take over sending until the service started on it", async () => {
  const claim = (id: string) =>
    fetch(`${base}/v1/jobs/${id}/claim`, { method: "POST", headers: auth });
  NodeAssert.equal((await claim("job-unknown")).status, 404);
  NodeAssert.equal((await claim("job-00002")).status, 200);
  NodeAssert.equal(store.get("job-00002")?.mode, "draft");
  await store.update("job-00002", { mode: "send", status: "sending" }, 1);
  NodeAssert.equal((await claim("job-00002")).status, 409);
  NodeAssert.equal(store.get("job-00002")?.mode, "send");
});

NodeTest.test("takes over sending a job until it is sent", async () => {
  const send = (id: string, target: object) =>
    fetch(`${base}/v1/jobs/${id}/send`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(target),
    });
  const target = { threadId: "thread-9", prefixText: "", steer: true };
  NodeAssert.equal((await send("job-unknown", target)).status, 404);
  NodeAssert.equal((await send("job-00002", { threadId: "thread-9" })).status, 400);
  await store.update("job-00002", { mode: "draft", status: "queued" }, 1);
  const handed = await send("job-00002", target);
  NodeAssert.equal(handed.status, 200);
  NodeAssert.deepEqual(((await handed.json()) as { mode: string; steer: boolean }).steer, true);
  NodeAssert.equal(store.get("job-00002")?.threadId, "thread-9");
  await store.update("job-00002", { status: "sending" }, 1);
  NodeAssert.equal((await send("job-00002", { ...target, steer: false })).status, 409);
});

NodeTest.test(
  "a delivery that keeps failing says when it retries, and can try again now",
  async () => {
    const upload = await fetch(`${base}/v1/jobs/job-deliver1`, {
      method: "PUT",
      headers: auth,
      body: body("audio"),
    });
    NodeAssert.equal(upload.status, 201);
    const retry = () =>
      fetch(`${base}/v1/jobs/job-deliver1/retry`, { method: "POST", headers: auth });
    const read = async () =>
      (await (await fetch(`${base}/v1/jobs/job-deliver1`, { headers: auth })).json()) as {
        status: string;
        attempts: number;
        retryInSeconds: number | null;
        lastError: string | null;
      };
    // Transcribing is not done yet: nothing to deliver, so nothing to retry.
    NodeAssert.equal((await retry()).status, 405);

    await store.update(
      "job-deliver1",
      {
        status: "sending",
        transcript: "hallo",
        attempts: 3,
        lastError: "server down",
        nextAttemptAt: httpTime + 90_000,
      },
      1,
    );
    const waiting = await read();
    NodeAssert.equal(waiting.attempts, 3);
    NodeAssert.equal(waiting.retryInSeconds, 90);
    const createdBefore = created;
    NodeAssert.equal((await retry()).status, 200);
    NodeAssert.equal(created, createdBefore + 1);
    const now = await read();
    NodeAssert.deepEqual(
      [now.status, now.attempts, now.retryInSeconds, now.lastError],
      ["sending", 0, null, null],
    );

    // Given up: the retry delivers the kept words instead of transcribing again.
    await store.update("job-deliver1", { status: "failed", lastError: "Could not deliver" }, 1);
    NodeAssert.equal((await retry()).status, 200);
    NodeAssert.equal(store.get("job-deliver1")?.status, "sending");
    NodeAssert.equal(store.get("job-deliver1")?.transcript, "hallo");
  },
);

NodeTest.test("streams live audio and tells a phone that lost track where to resume", async () => {
  const live = (id: string, offset: number, audio: string, headers: object = auth) =>
    fetch(`${base}/v1/live/${id}?offset=${offset}&language=de`, {
      method: "PUT",
      headers: { ...headers },
      body: audio,
    });
  NodeAssert.equal((await live("job-00010", 0, "ab", {})).status, 401);
  const warmedBefore = warmed;
  const first = await live("job-00010", 0, "ab");
  NodeAssert.equal(warmed, warmedBefore + 1);
  NodeAssert.deepEqual(await first.json(), { received: 2, text: "heard ab" });
  const lost = await live("job-00010", 9, "zz");
  NodeAssert.equal(lost.status, 409);
  NodeAssert.equal(((await lost.json()) as { received: number }).received, 2);
  NodeAssert.equal((await live("..%2Fup", 0, "x")).status, 404);
  NodeAssert.equal((await live("job-00010", -1, "x")).status, 400);

  const upload = await fetch(`${base}/v1/jobs/job-00010`, {
    method: "PUT",
    headers: auth,
    body: body("audio"),
  });
  NodeAssert.equal(upload.status, 201);
  NodeAssert.ok(endedLive.includes("job-00010"));
  NodeAssert.equal((await live("job-00010", 2, "late")).status, 410);
});

NodeTest.test("resumes the upload after the audio the live preview already holds", async () => {
  const live = (id: string, audio: string) =>
    fetch(`${base}/v1/live/${id}?offset=0&language=de`, {
      method: "PUT",
      headers: auth,
      body: audio,
    });
  const streamed = (id: string) => fetch(`${base}/v1/live/${id}`, { headers: auth });
  const digest = (audio: string) => NodeCrypto.createHash("sha256").update(audio).digest("hex");
  const upload = (id: string, query: string, audio: string) =>
    fetch(`${base}/v1/jobs/${id}?${query}`, { method: "PUT", headers: auth, body: body(audio) });
  const whole = "hello world";
  const resume = `from=6&size=${whole.length}&sha256=${digest(whole)}`;

  await live("job-00011", "hello ");
  NodeAssert.deepEqual(await (await streamed("job-00011")).json(), { received: 6 });
  NodeAssert.equal((await upload("job-00011", resume, "world")).status, 201);
  NodeAssert.equal(await NodeFSP.readFile(store.audioPath("job-00011"), "utf8"), whole);
  NodeAssert.equal((await streamed("job-00011")).status, 404);

  // The preview heard different bytes: nothing is stored, and the whole recording is welcome.
  await live("job-00012", "hellx ");
  NodeAssert.equal((await upload("job-00012", resume, "world")).status, 409);
  NodeAssert.equal(store.get("job-00012"), undefined);
  NodeAssert.equal((await upload("job-00012", "", whole)).status, 201);
  NodeAssert.equal(await NodeFSP.readFile(store.audioPath("job-00012"), "utf8"), whole);

  NodeAssert.equal((await streamed("job-00013")).status, 404);
  NodeAssert.equal((await upload("job-00013", resume, "world")).status, 409);
  NodeAssert.equal((await upload("job-00013", "from=6", "world")).status, 400);
  NodeAssert.equal(
    (await upload("job-00013", `size=3&sha256=${digest(whole)}`, whole)).status,
    400,
  );
  NodeAssert.equal(store.get("job-00013"), undefined);
});

NodeTest.test("reports how much of an upload arrived while it is still running", async () => {
  const id = "progress-upload";
  const audio = "a".repeat(1_000);
  let push!: (chunk: string | null) => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (chunk) =>
        chunk === null ? controller.close() : controller.enqueue(new TextEncoder().encode(chunk));
    },
  });
  const sha256 = NodeCrypto.createHash("sha256").update(audio).digest("hex");
  const received = Promise.withResolvers<void>();
  const track = progress.uploadProgress.bind(progress);
  progress.uploadProgress = (job, bytes, total) => {
    track(job, bytes, total);
    if (job === id && bytes >= 400) received.resolve();
  };
  const upload = fetch(`${base}/v1/jobs/${id}?from=0&size=${audio.length}&sha256=${sha256}`, {
    method: "PUT",
    headers: auth,
    body: stream,
    duplex: "half",
  } as RequestInit);
  push(
    `${JSON.stringify({ mode: "send", threadId: "t", language: "de" })}\n${audio.slice(0, 400)}`,
  );
  await received.promise;
  progress.uploadProgress = track;
  const response = await fetch(`${base}/v1/jobs/${id}`, { headers: auth });
  NodeAssert.equal(response.status, 404);
  const answer = (await response.json()) as { progress?: unknown };
  NodeAssert.deepEqual(answer.progress, { stage: "uploading", fraction: 0.4 });
  push(audio.slice(400));
  push(null);
  NodeAssert.equal((await upload).status, 201);
  NodeAssert.equal(progress.upload(id), null);
  await store.remove(id);
});

NodeTest.test("reports the estimate of a running transcription", async () => {
  const id = "progress-transcribe";
  await fetch(`${base}/v1/jobs/${id}`, { method: "PUT", headers: auth, body: body("audio") });
  await store.update(id, { status: "transcribing" }, 1);
  progressTime = 0;
  progress.transcriptionStarted(id, 10);
  progress.engineStarted(id, "cloud");
  progressTime = 1_000;
  const response = await fetch(`${base}/v1/jobs/${id}`, { headers: auth });
  const job = (await response.json()) as {
    progress?: { stage: string; engine: string; remainingSeconds: number; fraction: number };
  };
  NodeAssert.equal(job.progress?.stage, "transcribing");
  NodeAssert.equal(job.progress?.engine, "cloud");
  NodeAssert.equal(job.progress?.remainingSeconds, 3);
  NodeAssert.ok((job.progress?.fraction ?? 0) > 0.2);
  await store.update(id, { status: "done" }, 2);
  const done = (await (await fetch(`${base}/v1/jobs/${id}`, { headers: auth })).json()) as object;
  NodeAssert.equal("progress" in done, false);
  progress.transcriptionEnded(id);
  await store.remove(id);
});
