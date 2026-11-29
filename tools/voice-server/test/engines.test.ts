import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import type { Config } from "../src/config.ts";
import {
  CLOUD_RETRIES,
  CloudEngine,
  CloudRefusedError,
  cloudTimeoutMillis,
  type Engine,
  engineOrder,
  isTransientCloudFailure,
  recognizeInOrder,
  type RecognizeRequest,
} from "../src/engines.ts";
import { readVocabulary, vocabularyPath } from "../src/vocabulary.ts";
import { VocabularyClient, VocabularyConflictError } from "../src/vocabularySync.ts";

const request = (overrides: Partial<RecognizeRequest> = {}): RecognizeRequest => ({
  wav: "unused.wav",
  language: "de",
  prompt: "",
  audioSeconds: 10,
  timeoutMillis: 120_000,
  ...overrides,
});

const engine = (name: Engine["name"], answer: () => Promise<string>): Engine => ({
  name,
  recognize: async () => ({ text: await answer(), segments: [] }),
});

NodeTest.test("cloud is the default engine and local the fallback", () => {
  NodeAssert.deepEqual(engineOrder({} as Config), ["cloud", "local"]);
  NodeAssert.deepEqual(engineOrder({ engines: ["local"] } as unknown as Config), ["local"]);
});

NodeTest.test("a failing engine hands the recording to the next", async () => {
  const logs: string[] = [];
  const started: string[] = [];
  const result = await recognizeInOrder(
    [
      engine("cloud", async () => {
        throw new CloudRefusedError("cap-reached", 429);
      }),
      engine("local", async () => " hallo"),
    ],
    request(),
    (line) => logs.push(line),
    (name) => started.push(name),
  );
  NodeAssert.equal(result.engine, "local");
  NodeAssert.equal(result.text, " hallo");
  NodeAssert.match(logs[0] ?? "", /cloud failed/);
  // The progress bar hears of every engine that takes over.
  NodeAssert.deepEqual(started, ["cloud", "local"]);
});

NodeTest.test("the job fails only when every engine failed", async () => {
  await NodeAssert.rejects(
    recognizeInOrder(
      [
        engine("cloud", async () => {
          throw new Error("offline");
        }),
        engine("local", async () => {
          throw new Error("no model");
        }),
      ],
      request(),
      () => {},
    ),
    /cloud: Error: offline; local: Error: no model/,
  );
});

NodeTest.test("a hung cloud call does not hold back the local fallback for long", () => {
  NodeAssert.equal(cloudTimeoutMillis(request({ audioSeconds: 10 })), 17_500);
  NodeAssert.equal(
    cloudTimeoutMillis(request({ audioSeconds: 600, timeoutMillis: 100_000 })),
    100_000,
  );
});

NodeTest.test("only failures the next call may not repeat count as transient", () => {
  NodeAssert.equal(isTransientCloudFailure(new CloudRefusedError("ai-failed", 502)), true);
  NodeAssert.equal(isTransientCloudFailure(new CloudRefusedError("unknown", 500)), true);
  NodeAssert.equal(isTransientCloudFailure(new CloudRefusedError("ai-unavailable", 503)), false);
  NodeAssert.equal(isTransientCloudFailure(new CloudRefusedError("cap-reached", 429)), false);
  NodeAssert.equal(isTransientCloudFailure(new CloudRefusedError("unauthorized", 401)), false);
  NodeAssert.equal(isTransientCloudFailure(new CloudRefusedError("audio", 400)), false);
  NodeAssert.equal(
    isTransientCloudFailure(new DOMException("The operation timed out.", "TimeoutError")),
    true,
  );
  NodeAssert.equal(isTransientCloudFailure(new TypeError("fetch failed")), true);
  NodeAssert.equal(isTransientCloudFailure(new TypeError("x is not a function")), false);
});

type Seen = { method: string; url: string; authorization: string; body: string };

async function fakeWorker(
  t: NodeTest.TestContext,
  answer: (seen: Seen) => { status: number; body: unknown },
) {
  const seen: Seen[] = [];
  const server = NodeHttp.createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming) body += String(chunk);
    const entry = {
      method: incoming.method ?? "",
      url: incoming.url ?? "",
      authorization: incoming.headers.authorization ?? "",
      body,
    };
    seen.push(entry);
    const { status, body: reply } = answer(entry);
    outgoing.writeHead(status, { "content-type": "application/json" });
    outgoing.end(JSON.stringify(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-cloud-"));
  const tokenFile = NodePath.join(home, "token");
  await NodeFSP.writeFile(tokenFile, "host-token\n");
  const { port } = server.address() as { port: number };
  return { seen, home, cloud: { url: `http://127.0.0.1:${port}`, tokenFile } };
}

/** Stands in for ffmpeg: writes the "encoded" file the engine then uploads. */
const fakeFfmpeg = async (_command: string, args: ReadonlyArray<string>) => {
  await NodeFSP.writeFile(args.at(-1) ?? "", "opus");
  return { stdout: "" };
};

NodeTest.test(
  "the cloud engine sends Opus, the prompt and the length with the host token",
  async (t) => {
    const { seen, home, cloud } = await fakeWorker(t, () => ({
      status: 200,
      body: { text: "x", segments: [{ start: 0, end: 1, text: " Hallo", avg_logprob: -0.1 }] },
    }));
    const config = { ffmpeg: "ffmpeg", cloud } as unknown as Config;
    const wav = NodePath.join(home, "a.wav");
    const result = await new CloudEngine(config, fakeFfmpeg).recognize(
      request({ wav, prompt: "Über Pidohr.", audioSeconds: 12.5 }),
    );
    NodeAssert.equal(result.text, " Hallo");
    NodeAssert.equal(seen[0]?.authorization, "Bearer host-token");
    NodeAssert.deepEqual(JSON.parse(seen[0]?.body ?? "{}"), {
      audio: Buffer.from("opus").toString("base64"),
      seconds: 12.5,
      language: "de",
      prompt: "Über Pidohr.",
    });
    // The encoded copy is private audio too and must not stay behind.
    await NodeAssert.rejects(NodeFSP.stat(`${wav}.ogg`));
  },
);

NodeTest.test(
  "a transient Workers AI failure is tried again before the next engine takes over",
  async (t) => {
    const { seen, home, cloud } = await fakeWorker(t, () =>
      seen.length === 1
        ? { status: 502, body: { error: "ai-failed", detail: "InferenceUpstreamError" } }
        : { status: 200, body: { segments: [{ start: 0, end: 1, text: " Hallo" }] } },
    );
    const logs: string[] = [];
    const cloudEngine = new CloudEngine(
      { ffmpeg: "ffmpeg", cloud } as unknown as Config,
      fakeFfmpeg,
      Date.now,
      (line) => logs.push(line),
    );
    const result = await cloudEngine.recognize(request({ wav: NodePath.join(home, "a.wav") }));
    NodeAssert.equal(result.text, " Hallo");
    NodeAssert.equal(seen.length, 2);
    NodeAssert.equal(seen[0]?.body, seen[1]?.body);
    NodeAssert.match(
      logs[0] ?? "",
      /cloud attempt 1 failed.*502 ai-failed: InferenceUpstreamError/,
    );
  },
);

NodeTest.test(
  "a cloud failure that persists goes to the next engine with its detail",
  async (t) => {
    const { seen, home, cloud } = await fakeWorker(t, () => ({
      status: 502,
      body: { error: "ai-failed", detail: "InferenceUpstreamError" },
    }));
    const cloudEngine = new CloudEngine(
      { ffmpeg: "ffmpeg", cloud } as unknown as Config,
      fakeFfmpeg,
    );
    await NodeAssert.rejects(
      cloudEngine.recognize(request({ wav: NodePath.join(home, "a.wav") })),
      /502 ai-failed: InferenceUpstreamError/,
    );
    NodeAssert.equal(seen.length, 1 + CLOUD_RETRIES);
  },
);

NodeTest.test("an answer the Worker means is not tried again", async (t) => {
  const { seen, home, cloud } = await fakeWorker(t, () => ({
    status: 503,
    body: { error: "ai-unavailable" },
  }));
  const cloudEngine = new CloudEngine({ ffmpeg: "ffmpeg", cloud } as unknown as Config, fakeFfmpeg);
  await NodeAssert.rejects(
    cloudEngine.recognize(request({ wav: NodePath.join(home, "a.wav") })),
    CloudRefusedError,
  );
  NodeAssert.equal(seen.length, 1);
});

NodeTest.test(
  "after the cap is reached the cloud is skipped for the rest of the UTC day",
  async (t) => {
    const { seen, home, cloud } = await fakeWorker(t, () => ({
      status: 429,
      body: { error: "cap-reached" },
    }));
    let now = Date.UTC(2026, 10, 28, 20);
    const cloudEngine = new CloudEngine(
      { ffmpeg: "ffmpeg", cloud } as unknown as Config,
      fakeFfmpeg,
      () => now,
    );
    const wav = NodePath.join(home, "a.wav");
    await NodeAssert.rejects(cloudEngine.recognize(request({ wav })), CloudRefusedError);
    await NodeAssert.rejects(cloudEngine.recognize(request({ wav })), CloudRefusedError);
    NodeAssert.equal(seen.length, 1);
    now = Date.UTC(2026, 10, 29, 0, 1);
    await NodeAssert.rejects(cloudEngine.recognize(request({ wav })), CloudRefusedError);
    NodeAssert.equal(seen.length, 2);
  },
);

NodeTest.test(
  "the shared vocabulary is cached here and pushed on top of its revision",
  async (t) => {
    let shared = {
      prompt: "Über Pidohr.",
      corrections: { Pidohr: ["Pidor"] },
      revision: 3,
      savedAt: 1,
      author: "Nils",
    };
    const { home, cloud } = await fakeWorker(t, (seen) => {
      if (seen.method === "GET") return { status: 200, body: shared };
      const body = JSON.parse(seen.body) as typeof shared & { baseRevision: number };
      if (body.baseRevision !== shared.revision) return { status: 409, body: shared };
      shared = {
        ...shared,
        prompt: body.prompt,
        corrections: body.corrections,
        revision: shared.revision + 1,
      };
      return { status: 200, body: shared };
    });
    process.env.T3_VOICE_HOME = home;
    t.after(() => delete process.env.T3_VOICE_HOME);
    const client = new VocabularyClient(cloud);

    NodeAssert.equal(await client.pull(), true);
    NodeAssert.deepEqual(readVocabulary(), {
      prompt: "Über Pidohr.",
      corrections: { Pidohr: ["Pidor"] },
      revision: 3,
    });
    NodeAssert.equal(await client.pull(), false);

    const local = readVocabulary();
    await NodeFSP.writeFile(
      vocabularyPath(),
      JSON.stringify({ ...local, prompt: "Über Pidohr und dialed." }),
    );
    NodeAssert.equal((await client.push("Nils")).revision, 4);
    NodeAssert.equal(readVocabulary().revision, 4);

    // Another host saved in between: the push is refused instead of overwriting its words.
    shared = { ...shared, revision: 5 };
    await NodeAssert.rejects(client.push("Nils"), VocabularyConflictError);
  },
);

NodeTest.test("a host keeps its own file while nobody saved a shared vocabulary", async (t) => {
  const { home, cloud } = await fakeWorker(t, () => ({
    status: 200,
    body: { prompt: "", corrections: {}, revision: 0, savedAt: 0, author: "" },
  }));
  process.env.T3_VOICE_HOME = home;
  t.after(() => delete process.env.T3_VOICE_HOME);
  await NodeFSP.writeFile(
    vocabularyPath(),
    JSON.stringify({ prompt: "Eigenes.", corrections: {} }),
  );
  NodeAssert.equal(await new VocabularyClient(cloud).pull(), false);
  NodeAssert.equal(readVocabulary().prompt, "Eigenes.");
});
