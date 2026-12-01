import { describe, expect, it } from "vitest";
import { newDeviceToken, parseDeviceLabel, splitDevicePath } from "../src/domain/devices.ts";
import {
  estimatedSeconds,
  isValidJobId,
  parseUploadMeta,
  publicJob,
  splitUpload,
  type CloudJob,
} from "../src/domain/jobs.ts";
import {
  applyCorrections,
  cleanTranscript,
  finishTranscript,
  soundsUnclear,
} from "../src/domain/transcript.ts";

const job = (overrides: Partial<CloudJob> = {}): CloudJob => ({
  id: "voice-1",
  status: "done",
  transcript: "Hallo",
  heldTranscript: null,
  speaker: "Nils",
  lastError: null,
  elsewhere: false,
  audioSeconds: 30,
  startedAt: 1_000,
  ...overrides,
});

describe("device tokens", () => {
  it("reads the token out of the path and keeps the rest for routing", () => {
    const token = newDeviceToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(splitDevicePath(`/d/${token}/v1/jobs/voice-1/ack`)).toEqual({
      token,
      rest: "/v1/jobs/voice-1/ack",
    });
  });
  it("refuses short or missing tokens", () => {
    expect(splitDevicePath("/d/short/v1/info")).toBeNull();
    expect(splitDevicePath("/v1/transcribe")).toBeNull();
  });
  it("keeps a label to one short line", () => {
    expect(parseDeviceLabel({ label: "Nils\nS25" })).toBe("Nils S25");
    expect(parseDeviceLabel(null)).toBe("");
  });
});

describe("uploads", () => {
  it("splits the outbox's metadata line from the audio", () => {
    const meta = JSON.stringify({ mode: "draft", threadId: "", language: "de", speaker: "Nils" });
    const body = new Uint8Array([...new TextEncoder().encode(`${meta}\n`), 1, 2, 3]);
    const upload = splitUpload(body);
    expect(upload?.meta).toEqual({ language: "de", speaker: "Nils" });
    expect([...(upload?.audio ?? [])]).toEqual([1, 2, 3]);
  });
  it("refuses an upload without metadata or audio", () => {
    expect(splitUpload(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(splitUpload(new TextEncoder().encode('{"language":"de"}\n'))).toBeNull();
  });
  it("drops a language whisper does not know and a speaker that would break the marker", () => {
    expect(parseUploadMeta('{"language":"auto","speaker":"Ni]ls\\n"}')).toEqual({
      language: undefined,
      speaker: "Nils",
    });
  });
  it("guesses the length from the phone's 48 kbit/s AAC", () => {
    expect(estimatedSeconds(60_000)).toBe(10);
    expect(estimatedSeconds(10)).toBe(1);
  });
  it("accepts the outbox's ids only", () => {
    expect(isValidJobId("voice-0113edc4-68b8-4558-afbb-61458bee5b79")).toBe(true);
    expect(isValidJobId("../x")).toBe(false);
  });
});

describe("job answers", () => {
  it("answer in the host service's shape, as a draft the phone sends itself", () => {
    expect(publicJob(job(), 2_000)).toEqual({
      id: "voice-1",
      status: "done",
      mode: "draft",
      steer: false,
      transcript: "Hallo",
      queuePosition: null,
      lastError: null,
      attempts: 0,
      retryInSeconds: null,
      speaker: "Nils",
    });
  });
  it("estimate progress while Workers AI runs", () => {
    const answer = publicJob(job({ status: "transcribing", transcript: null }), 4_000);
    expect(answer.progress).toMatchObject({
      stage: "transcribing",
      engine: "cloud",
      audioSeconds: 30,
    });
    expect(answer.progress!.fraction).toBeGreaterThan(0);
    expect(answer.progress!.fraction).toBeLessThan(1);
  });
  it("tell the phone when a host can still do it", () => {
    expect(publicJob(job({ status: "failed", elsewhere: true }), 0)).toMatchObject({
      status: "failed",
      elsewhere: true,
    });
  });
  it("never show held-back unclear words", () => {
    const answer = publicJob(
      job({ status: "failed", transcript: null, heldTranscript: "geraten" }),
      0,
    );
    expect(JSON.stringify(answer)).not.toContain("geraten");
  });
});

describe("transcripts", () => {
  const clear = [{ start: 0, end: 5, text: "Hallo", avg_logprob: -0.2 }];
  const guessed = [
    { start: 0, end: 5, text: "äh", avg_logprob: -0.8 },
    { start: 5, end: 6, text: "so", avg_logprob: -1.2 },
  ];
  it("fix misheard names as whole words only", () => {
    expect(applyCorrections("Die Pidor-App, nicht Pidorx", { Pidohr: ["Pidor"] })).toBe(
      "Die Pidohr-App, nicht Pidorx",
    );
  });
  it("join segment lines and drop noise labels", () => {
    expect(cleanTranscript(" Hallo\n Welt", {})).toBe("Hallo Welt");
    expect(cleanTranscript("* Musik * [Applaus]", {})).toBe("");
  });
  it("hold back mostly guessed words until a retry accepts them", () => {
    expect(soundsUnclear(clear)).toBe(false);
    expect(soundsUnclear(guessed)).toBe(true);
    expect(finishTranscript({ text: "äh so", segments: guessed }, {}, false)).toEqual({
      kind: "unclear",
      text: "äh so",
    });
    expect(finishTranscript({ text: "äh so", segments: guessed }, {}, true).kind).toBe("words");
    expect(finishTranscript({ text: "Hallo", segments: clear }, {}, false)).toEqual({
      kind: "words",
      text: "Hallo",
    });
  });
});
