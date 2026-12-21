import { describe, expect, it, vi } from "vite-plus/test";

import {
  needsPhone,
  VoiceAccessDeniedError,
  VoiceOutbox,
  type VoiceHandoffTarget,
  type VoiceJob,
  type VoiceOutcome,
  type VoiceOutboxDependencies,
  type VoiceOutboxItem,
  type VoiceOutboxStore,
  type VoiceServerClient,
} from "./voiceOutbox";
import { fillVoiceMarker, voiceMarker } from "./voiceMarkers";

function harness(
  options: {
    readonly saved?: ReadonlyArray<VoiceOutboxItem>;
    readonly speaker?: string;
    readonly steersActiveTurn?: VoiceHandoffTarget["steersActiveTurn"];
    readonly now?: () => number;
    readonly awayMsSince?: (since: number) => number;
    readonly availableEnvironments?: () => ReadonlyArray<string>;
  } = {},
) {
  const stored = new Map((options.saved ?? []).map((item) => [item.id, item]));
  const missingAudio = new Set<string>();
  const store: VoiceOutboxStore = {
    list: async () => [...stored.values()],
    save: async (item) => void stored.set(item.id, item),
    remove: async (id) => void stored.delete(id),
    adoptAudio: async (item) => !missingAudio.has(item.sourceUri ?? ""),
  };
  const jobs = new Map<string, VoiceJob>();
  const makeClient = (hostJobs: Map<string, VoiceJob>) => ({
    enqueueUpload: vi.fn<VoiceServerClient["enqueueUpload"]>(),
    fetchJob: vi.fn<VoiceServerClient["fetchJob"]>(async (id) => hostJobs.get(id) ?? null),
    acknowledge: vi.fn<VoiceServerClient["acknowledge"]>(async () => {}),
    retry: vi.fn<VoiceServerClient["retry"]>(async () => {}),
    handOver: vi.fn<VoiceServerClient["handOver"]>(async () => "handed"),
    claim: vi.fn<VoiceServerClient["claim"]>(async () => "claimed"),
  });
  const client = makeClient(jobs);
  /** Further hosts, each with its own jobs; "env" is the host the recordings start on. */
  const hosts = new Map<string, { jobs: Map<string, VoiceJob>; client: typeof client }>();
  const host = (environmentId: string) => {
    if (environmentId === "env") return { jobs, client };
    let found = hosts.get(environmentId);
    if (!found) {
      const hostJobs = new Map<string, VoiceJob>();
      found = { jobs: hostJobs, client: makeClient(hostJobs) };
      hosts.set(environmentId, found);
    }
    return found;
  };
  const sendToThread = vi.fn<VoiceOutboxDependencies["sendToThread"]>(async () => {});
  const drafts = new Map<string, string>();
  // Like the composer: the words take their marker's place, else follow the draft.
  const placeDraft = vi.fn(async (ownerKey: string, id: string, text: string) => {
    const current = drafts.get(ownerKey);
    const filled = current === undefined ? null : fillVoiceMarker(current, id, text);
    if (filled) drafts.set(ownerKey, filled.text);
    else if (text) drafts.set(ownerKey, `${current ?? ""}${text}`);
  });
  let sequence = 0;
  const live = { start: vi.fn(), stop: vi.fn(), getText: () => "gehoert" };
  const heldMessages = {
    release: vi.fn<VoiceOutboxDependencies["heldMessages"]["release"]>(async () => true),
    remove: vi.fn<VoiceOutboxDependencies["heldMessages"]["remove"]>(async () => {}),
    setSteering: vi.fn<VoiceOutboxDependencies["heldMessages"]["setSteering"]>(async () => true),
  };
  const startThread = vi.fn<VoiceOutboxDependencies["startThread"]>();
  const submitDraft = vi.fn<(ownerKey: string) => void>();
  const renewAccess = vi.fn<VoiceOutboxDependencies["renewAccess"]>(async () => {});
  const warmThread = vi.fn<NonNullable<VoiceOutboxDependencies["warmThread"]>>();
  const outcomes: VoiceOutcome[] = [];
  const outbox = new VoiceOutbox({
    store,
    getClient: (environmentId) => host(environmentId ?? "env").client,
    renewAccess,
    placeDraft,
    submitDraft,
    startThread,
    heldMessages,
    live,
    warmThread,
    availableEnvironments: options.availableEnvironments ?? (() => []),
    sendToThread,
    newId: () => `voice-${(sequence += 1)}`,
    language: () => "de",
    speaker: () => options.speaker,
    now: () => options.now?.() ?? sequence,
    ...(options.awayMsSince ? { awayMsSince: options.awayMsSince } : {}),
    reportOutcome: (outcome) => void outcomes.push(outcome),
  });
  let draftText = "typed";
  const handoff = outbox.createHandoff({
    environmentId: "env",
    ownerKey: "owner",
    threadId: "thread",
    sendsThroughDraft: () => false,
    readDraftText: () => draftText,
    clearDraftText: () => {
      draftText = "";
    },
    ...(options.steersActiveTurn ? { steersActiveTurn: options.steersActiveTurn } : {}),
  });
  const finish = async (disposition: "draft" | "send") => {
    handoff.recordingStarted("file:///cache/a.aac");
    handoff.recordingFinished("file:///cache/a.aac", disposition);
    await outbox.poll();
  };
  const done = (transcript: string, job: Partial<VoiceJob> = {}): VoiceJob => ({
    status: "done",
    transcript,
    queuePosition: null,
    lastError: null,
    ...job,
  });
  const queued = (job: Partial<VoiceJob> = {}): VoiceJob => ({
    status: "queued",
    transcript: null,
    queuePosition: 0,
    lastError: null,
    mode: "send",
    steer: false,
    ...job,
  });
  return {
    outbox,
    stored,
    jobs,
    client,
    renewAccess,
    warmThread,
    drafts,
    placeDraft,
    submitDraft,
    startThread,
    heldMessages,
    handoff,
    finish,
    done,
    queued,
    missingAudio,
    readDraftText: () => draftText,
    host,
    sendToThread,
    outcomes,
  };
}

const item = (overrides: Partial<VoiceOutboxItem>): VoiceOutboxItem => ({
  id: "voice-1",
  ownerKey: "owner",
  threadId: "thread",
  mode: "draft",
  submitDraft: false,
  prefixText: "",
  language: "de",
  sourceUri: null,
  phase: "uploading",
  remoteStatus: null,
  queuePosition: null,
  error: null,
  createdAt: 1,
  ...overrides,
});

describe("VoiceOutbox", () => {
  it("starts the thread's agent session as soon as the recording starts", () => {
    const h = harness();
    h.handoff.recordingStarted("file:///cache/a.aac");
    expect(h.warmThread).toHaveBeenCalledWith("env", "thread");

    const newChat = h.outbox.createHandoff({
      environmentId: "env",
      ownerKey: "new-chat",
      threadId: null,
      sendsThroughDraft: () => false,
      readDraftText: () => "",
      clearDraftText: () => {},
    });
    newChat.recordingStarted("file:///cache/b.aac");
    expect(h.warmThread).toHaveBeenCalledTimes(1);
  });

  it("stores typed text with a sent recording before clearing the draft", async () => {
    const h = harness();
    await h.finish("send");
    expect(h.stored.get("voice-1")).toMatchObject({
      mode: "send",
      prefixText: "typed",
      phase: "uploading",
      sourceUri: null,
    });
    expect(h.readDraftText()).toBe("");
    expect(h.client.enqueueUpload).toHaveBeenCalled();
  });

  it("forgets a sent recording only after the server finished it", async () => {
    const h = harness();
    await h.finish("send");
    h.jobs.set("voice-1", { ...h.done(""), status: "transcribing" });
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("processing");

    h.jobs.set("voice-1", h.done("hallo"));
    await h.outbox.poll();
    expect(h.stored.size).toBe(0);
    expect(h.placeDraft).not.toHaveBeenCalled();
  });

  it("a voice message in a new chat lands in the draft, then asks the composer to send", async () => {
    const h = harness();
    const handoff = h.outbox.createHandoff({
      environmentId: "env",
      ownerKey: "new-chat",
      threadId: null,
      sendsThroughDraft: () => false,
      readDraftText: () => "typed",
      clearDraftText: () => {
        throw new Error("the draft stays until the composer sends it");
      },
    });
    handoff.recordingStarted("file:///cache/a.aac");
    handoff.recordingFinished("file:///cache/a.aac", "send");
    await h.outbox.poll();
    h.jobs.set("voice-1", { ...h.done(""), status: "transcribing" });
    await h.outbox.poll();
    expect(h.submitDraft).not.toHaveBeenCalled();

    h.jobs.set("voice-1", h.done("hallo"));
    await h.outbox.poll();
    expect(h.drafts.get("new-chat")).toBe("hallo");
    expect(h.submitDraft).toHaveBeenCalledWith("new-chat");
  });

  describe("a recording sent from a new chat", () => {
    const held = {
      environmentId: "env",
      threadId: "new-thread",
      messageId: "message",
      draftKey: "new-chat",
      sendsAlone: false,
    };
    const sendFromNewChat = async (speaker?: string) => {
      const h = harness(speaker === undefined ? {} : { speaker });
      const handoff = h.outbox.createHandoff({
        environmentId: "env",
        ownerKey: "new-chat",
        threadId: null,
        sendsThroughDraft: () => false,
        readDraftText: () => "",
        clearDraftText: () => {},
      });
      handoff.recordingStarted("file:///cache/a.aac");
      handoff.recordingFinished("file:///cache/a.aac", "send");
      await h.outbox.poll();
      return h;
    };
    const holdIt = async (prefixText = "", speaker?: string) => {
      const h = await sendFromNewChat(speaker);
      const enqueue = vi.fn(async () => {});
      const hold = () =>
        h.outbox.holdThreadMessage("voice-1", held, "thread-key", prefixText, enqueue);
      expect(await hold()).toBe(true);
      return { ...h, enqueue };
    };

    it("keeps polling sent recordings that need the phone after the app was put away, not dictation", async () => {
      vi.useFakeTimers();
      try {
        const h = await holdIt();
        h.outbox.setForeground(false);
        h.client.fetchJob.mockClear();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.client.fetchJob).toHaveBeenCalledWith("voice-1");

        const other = await sendFromNewChat();
        other.outbox.setForeground(true);
        other.outbox.setForeground(false);
        other.client.fetchJob.mockClear();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(other.client.fetchJob).not.toHaveBeenCalled();

        const sent = harness();
        await sent.finish("send");
        sent.outbox.setForeground(false);
        sent.client.fetchJob.mockClear();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(sent.client.fetchJob).toHaveBeenCalledWith("voice-1");
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks the screen to open the chat, with the words heard so far", async () => {
      const h = await sendFromNewChat();
      expect(h.startThread).toHaveBeenCalledWith("new-chat", "voice-1", "gehoert");
    });

    it("releases the message with the transcript instead of touching a draft", async () => {
      const h = await holdIt("typed");
      expect(h.stored.get("voice-1")).toMatchObject({ ownerKey: "thread-key", heldMessage: held });
      h.jobs.set("voice-1", h.done("hallo"));
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledWith(
        held,
        "[Voice message]\n\ntyped\n\nhallo",
      );
      expect(h.placeDraft).not.toHaveBeenCalled();
      expect(h.submitDraft).not.toHaveBeenCalled();
      expect(h.stored.size).toBe(0);
    });

    it("names the speaker the service knows", async () => {
      const h = await holdIt("typed");
      h.jobs.set("voice-1", { ...h.done("hallo"), speaker: "Nils" });
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledWith(
        held,
        "[Voice message from Nils]\n\ntyped\n\nhallo",
      );
    });

    it("names the speaker set on this phone over the one the service paired", async () => {
      const h = await holdIt("typed", "Gerrit");
      h.jobs.set("voice-1", { ...h.done("hallo"), speaker: "Nils" });
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledWith(
        held,
        "[Voice message from Gerrit]\n\ntyped\n\nhallo",
      );
    });

    it("keeps the recording until the release is stored", async () => {
      const h = await holdIt();
      h.heldMessages.release.mockRejectedValueOnce(new Error("disk full"));
      h.jobs.set("voice-1", h.done("hallo"));
      await h.outbox.poll();
      expect(h.client.acknowledge).not.toHaveBeenCalled();
      expect(h.stored.has("voice-1")).toBe(true);
    });

    it("puts the text into the draft when the chat was deleted meanwhile", async () => {
      const h = await holdIt();
      h.heldMessages.release.mockResolvedValueOnce(false);
      h.jobs.set("voice-1", h.done("hallo"));
      await h.outbox.poll();
      expect(h.drafts.get("new-chat")).toBe("hallo");
    });

    it("does not repeat the text when a crash follows the release", async () => {
      const h = await holdIt();
      h.heldMessages.release.mockImplementationOnce(async () => {
        throw new Error("killed");
      });
      h.jobs.set("voice-1", h.done("hallo"));
      await h.outbox.poll();
      h.heldMessages.release.mockResolvedValueOnce(false);
      await h.outbox.poll();
      expect(h.placeDraft).not.toHaveBeenCalled();
      expect(h.stored.size).toBe(0);
    });

    it("sends the typed text or image when the recording held no speech", async () => {
      const h = await sendFromNewChat();
      const alone = { ...held, sendsAlone: true };
      await h.outbox.holdThreadMessage("voice-1", alone, "thread-key", "", async () => {});
      h.jobs.set("voice-1", h.done(""));
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledWith(alone, "");
      expect(h.heldMessages.remove).not.toHaveBeenCalled();
      expect(h.stored.size).toBe(0);
    });

    it("shows silence in the chat, and dismissing it removes the empty chat", async () => {
      const h = await holdIt();
      h.jobs.set("voice-1", h.done(""));
      await h.outbox.poll();
      expect(h.stored.get("voice-1")?.phase).toBe("no-speech");
      await h.outbox.dismiss("voice-1");
      expect(h.heldMessages.remove).toHaveBeenCalledWith(held);
      expect(h.stored.size).toBe(0);
    });

    it("never removes an image with the failed recording it waited for", async () => {
      const h = await sendFromNewChat();
      const alone = { ...held, sendsAlone: true };
      await h.outbox.holdThreadMessage("voice-1", alone, "thread-key", "", async () => {});
      h.jobs.set("voice-1", { ...h.done(""), status: "failed", lastError: "broken" });
      await h.outbox.poll();
      await h.outbox.dismiss("voice-1");
      expect(h.heldMessages.remove).not.toHaveBeenCalled();
      expect(h.heldMessages.release).toHaveBeenCalledWith(alone, "");
    });

    it("refuses a recording that already went through the draft", async () => {
      const h = await sendFromNewChat();
      h.jobs.set("voice-1", h.done("hallo"));
      await h.outbox.poll();
      const enqueue = vi.fn(async () => {});
      expect(await h.outbox.holdThreadMessage("voice-1", held, "thread-key", "", enqueue)).toBe(
        false,
      );
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("stays on the draft path when the message could not be stored", async () => {
      const h = await sendFromNewChat();
      const failing = async () => {
        throw new Error("disk full");
      };
      await expect(
        h.outbox.holdThreadMessage("voice-1", held, "thread-key", "", failing),
      ).rejects.toThrow("disk full");
      expect(h.stored.get("voice-1")).toMatchObject({ ownerKey: "new-chat", submitDraft: true });
    });
  });

  describe("steering a recording the service sends", () => {
    const uploaded = async () => {
      const h = harness();
      await h.finish("send");
      h.jobs.set("voice-1", h.queued());
      await h.outbox.poll();
      return { ...h, saved: () => h.stored.get("voice-1") };
    };

    it("leaves a recording sent while the agent runs to the service, steering", async () => {
      const h = harness({ steersActiveTurn: () => true });
      await h.finish("send");
      expect(h.stored.get("voice-1")).toMatchObject({ mode: "send", steers: true });
      expect(h.client.enqueueUpload).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "send", steers: true }),
      );
      h.jobs.set("voice-1", h.done("Wort", { mode: "send", steer: true }));
      await h.outbox.poll();
      expect(h.heldMessages.release).not.toHaveBeenCalled();
      expect(h.client.handOver).not.toHaveBeenCalled();
      expect(h.stored.size).toBe(0);
    });

    it("tells the service when the user switches it", async () => {
      const h = await uploaded();
      await h.outbox.setSteering("voice-1", true);
      expect(h.client.handOver).toHaveBeenCalledWith("voice-1", {
        threadId: "thread",
        prefixText: "typed",
        steer: true,
      });
      expect(h.saved()).toMatchObject({ mode: "send", steers: true });
      expect(h.saved()?.heldMessage).toBeUndefined();
    });

    it("tells the service again on the next poll when it could not be reached", async () => {
      const h = await uploaded();
      h.client.handOver.mockRejectedValueOnce(new Error("offline"));
      await h.outbox.setSteering("voice-1", true);
      await h.outbox.poll();
      expect(h.client.handOver).toHaveBeenCalledTimes(2);
    });

    it("keeps the service's choice once it started sending", async () => {
      const h = await uploaded();
      h.client.handOver.mockResolvedValueOnce("too-late");
      await h.outbox.setSteering("voice-1", true);
      expect(h.saved()).toMatchObject({ steers: false });
    });

    it("drops a steering message an older app held, so only the service sends it", async () => {
      const held = {
        environmentId: "env",
        threadId: "thread",
        messageId: "message-1",
        draftKey: "owner",
        sendsAlone: false,
        steers: true,
      };
      const h = harness({ saved: [item({ mode: "send", heldMessage: held })] });
      await h.outbox.recover();
      await h.outbox.poll();
      expect(h.heldMessages.remove).toHaveBeenCalledWith(held);
      expect(h.stored.get("voice-1")).toMatchObject({ mode: "send", steers: true });
      expect(h.stored.get("voice-1")?.heldMessage).toBeUndefined();
    });
  });

  describe("several dictations sent as one message", () => {
    const held = {
      environmentId: "env",
      threadId: "thread",
      messageId: "message",
      draftKey: "owner",
      sendsAlone: true,
    };
    const dictate = async (h: ReturnType<typeof harness>, uri: string) => {
      h.handoff.recordingStarted(uri);
      h.handoff.recordingFinished(uri, "draft");
      await h.outbox.poll();
    };

    it("sends the words in the order spoken, whichever arrives first", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      await dictate(h, "file:///cache/b.aac");
      expect(h.outbox.pendingDraftItemIds("owner")).toEqual(["voice-1", "voice-2"]);
      await expect(
        h.outbox.holdThreadMessage("voice-2", held, "owner", "typed", async () => {}, ["voice-1"]),
      ).resolves.toBe(true);
      expect(h.outbox.pendingDraftItemIds("owner")).toEqual([]);
      expect(h.stored.get("voice-1")?.joinedTo).toBe("voice-2");

      h.jobs.set("voice-2", h.done("zweitens"));
      await h.outbox.poll();
      expect(h.heldMessages.release).not.toHaveBeenCalled();
      const asked = () => h.client.fetchJob.mock.calls.filter(([id]) => id === "voice-2").length;
      const before = asked();
      await h.outbox.poll();
      // The waiting message asks its host nothing more.
      expect(asked()).toBe(before);

      h.jobs.set("voice-1", h.done("erstens"));
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledExactlyOnceWith(
        held,
        "[Voice message]\n\ntyped\n\nerstens\n\nzweitens",
      );
      expect(h.placeDraft).not.toHaveBeenCalled();
      expect(h.stored.size).toBe(0);
    });

    it("sends once the last earlier dictation is in, and skips one without speech", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      await dictate(h, "file:///cache/b.aac");
      await dictate(h, "file:///cache/c.aac");
      await h.outbox.holdThreadMessage("voice-3", held, "owner", "", async () => {}, [
        "voice-1",
        "voice-2",
      ]);
      h.jobs.set("voice-1", h.done("eins"));
      h.jobs.set("voice-2", h.done(""));
      await h.outbox.poll();
      expect(h.heldMessages.release).not.toHaveBeenCalled();
      h.jobs.set("voice-3", h.done("drei"));
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledExactlyOnceWith(
        held,
        "[Voice message]\n\neins\n\ndrei",
      );
    });

    it("refuses when an earlier dictation already reached the draft", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      await dictate(h, "file:///cache/b.aac");
      h.jobs.set("voice-1", h.done("erstens"));
      await h.outbox.poll();
      await expect(
        h.outbox.holdThreadMessage("voice-2", held, "owner", "", async () => {}, ["voice-1"]),
      ).resolves.toBe(false);
      expect(h.stored.get("voice-2")?.heldMessage).toBeUndefined();
    });

    it("takes the words of a dismissed earlier dictation into the message", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      await dictate(h, "file:///cache/b.aac");
      await h.outbox.holdThreadMessage("voice-2", held, "owner", "", async () => {}, ["voice-1"]);
      h.jobs.set("voice-1", { ...h.done(null as never), status: "failed", lastError: "boom" });
      h.jobs.set("voice-2", h.done("zweitens"));
      await h.outbox.poll();
      expect(h.stored.get("voice-1")?.phase).toBe("failed");
      await h.outbox.dismiss("voice-1");
      expect(h.heldMessages.release).toHaveBeenCalledExactlyOnceWith(
        held,
        "[Voice message]\n\ngehoert\n\nzweitens",
      );
      expect(h.placeDraft).not.toHaveBeenCalled();
    });

    it("puts each dictation's words where its marker stands in the message", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      await dictate(h, "file:///cache/b.aac");
      const typed = `Erst ${voiceMarker("voice-1")}, dann ${voiceMarker("voice-2", "zwei")} fertig`;
      await h.outbox.holdThreadMessage("voice-2", held, "owner", typed, async () => {}, [
        "voice-1",
      ]);
      h.jobs.set("voice-1", h.done("erstens"));
      h.jobs.set("voice-2", h.done("zweitens"));
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledExactlyOnceWith(
        held,
        "[Voice message]\n\nErst erstens, dann zweitens fertig",
      );
    });

    it("keeps an earlier dictation's words when the message's own one is dismissed", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      await dictate(h, "file:///cache/b.aac");
      const typed = `Erst ${voiceMarker("voice-1")}, dann ${voiceMarker("voice-2")}`;
      const onlyVoice = { ...held, sendsAlone: false };
      await h.outbox.holdThreadMessage("voice-2", onlyVoice, "owner", typed, async () => {}, [
        "voice-1",
      ]);
      h.jobs.set("voice-1", h.done("erstens"));
      await h.outbox.poll();
      expect(h.stored.has("voice-1")).toBe(false);
      await h.outbox.dismiss("voice-2");
      expect(h.heldMessages.remove).toHaveBeenCalledExactlyOnceWith(onlyVoice);
      // Its own upload is given up, preview included, as the dismiss dialog says.
      expect(h.drafts.get("owner")).toBe("Erst erstens, dann");
    });

    it("lets the phone rest while the message waits on a failed earlier dictation", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      await dictate(h, "file:///cache/b.aac");
      await h.outbox.holdThreadMessage("voice-2", held, "owner", "", async () => {}, ["voice-1"]);
      h.jobs.set("voice-1", { ...h.done(null as never), status: "failed", lastError: "boom" });
      h.jobs.set("voice-2", h.done("zweitens"));
      await h.outbox.poll();
      const items = [...h.stored.values()];
      expect(h.stored.get("voice-2")?.transcript).toBe("zweitens");
      // Only the user can settle it, so no notification should claim it is still transcribing.
      expect(needsPhone(h.stored.get("voice-2")!, items)).toBe(false);
      expect(needsPhone(h.stored.get("voice-2")!)).toBe(true);
    });

    it("sends a message whose last earlier dictation landed just before a crash", async () => {
      const h = harness({
        saved: [
          item({
            id: "voice-2",
            phase: "processing",
            transcript: "zweitens",
            prefixText: "typed",
            heldMessage: held,
            earlierIds: ["voice-1"],
            earlierWords: { "voice-1": "erstens" },
          }),
        ],
      });
      await h.outbox.recover();
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledExactlyOnceWith(
        held,
        "[Voice message]\n\ntyped\n\nerstens\n\nzweitens",
      );
      expect(h.stored.size).toBe(0);
    });

    it("a recording sent while an earlier dictation is on its way waits for the composer", async () => {
      const h = harness();
      await dictate(h, "file:///cache/a.aac");
      h.handoff.recordingStarted("file:///cache/b.aac");
      h.handoff.recordingFinished("file:///cache/b.aac", "send");
      await h.outbox.poll();
      expect(h.stored.get("voice-2")).toMatchObject({ mode: "draft", submitDraft: false });
      expect(h.readDraftText()).toBe("typed");
      expect(h.submitDraft).toHaveBeenCalledExactlyOnceWith("owner");
      expect(h.outbox.pendingDraftItemIds("owner")).toEqual(["voice-1", "voice-2"]);
    });
  });

  describe("a message sent while its dictation is transcribing", () => {
    const held = {
      environmentId: "env",
      threadId: "thread",
      messageId: "message",
      draftKey: "owner",
      sendsAlone: true,
    };

    it("finds the recording and waits for its words", async () => {
      const h = harness();
      await h.finish("draft");
      expect(h.outbox.pendingDraftItemIds("owner")).toEqual(["voice-1"]);
      await h.outbox.holdThreadMessage("voice-1", held, "owner", "typed", async () => {});
      expect(h.outbox.pendingDraftItemIds("owner")).toEqual([]);
      h.jobs.set("voice-1", h.done("hallo"));
      await h.outbox.poll();
      expect(h.heldMessages.release).toHaveBeenCalledWith(
        held,
        "[Voice message]\n\ntyped\n\nhallo",
      );
      expect(h.placeDraft).not.toHaveBeenCalled();
    });

    it("hands the dictation to the service, which sends it", async () => {
      const h = harness();
      await h.finish("draft");
      h.jobs.set("voice-1", h.queued({ status: "transcribing", mode: "draft" }));
      await h.outbox.poll();
      const target = {
        ownerKey: "thread-key",
        threadId: "thread-2",
        prefixText: "typed",
        steers: true,
      };
      await expect(h.outbox.sendThroughService("voice-1", target)).resolves.toBe(true);
      expect(h.client.handOver).toHaveBeenCalledWith("voice-1", {
        threadId: "thread-2",
        prefixText: "typed",
        steer: true,
      });
      expect(h.outbox.pendingDraftItemIds("owner")).toEqual([]);
      expect(needsPhone(h.stored.get("voice-1")!)).toBe(false);
      h.jobs.set("voice-1", h.done("hallo", { mode: "send", steer: true }));
      await h.outbox.poll();
      expect(h.placeDraft).not.toHaveBeenCalled();
      expect(h.heldMessages.release).not.toHaveBeenCalled();
      expect(h.stored.size).toBe(0);
    });

    it("hands it over on the next poll when the upload carried the old target", async () => {
      const h = harness();
      await h.finish("draft");
      const target = { ownerKey: "owner", threadId: "thread", prefixText: "", steers: false };
      await h.outbox.sendThroughService("voice-1", target);
      expect(h.client.handOver).not.toHaveBeenCalled();
      h.jobs.set("voice-1", h.done("hallo", { mode: "draft" }));
      await h.outbox.poll();
      expect(h.client.handOver).toHaveBeenCalledOnce();
      expect(h.placeDraft).not.toHaveBeenCalled();
    });

    it("has nothing to wait for once the words arrived", async () => {
      const h = harness();
      await h.finish("draft");
      h.jobs.set("voice-1", h.done("hallo"));
      await h.outbox.poll();
      expect(h.outbox.pendingDraftItemIds("owner")).toEqual([]);
    });

    it("sends a recording with attachments through the draft, not the service", async () => {
      const h = harness();
      const handoff = h.outbox.createHandoff({
        environmentId: "env",
        ownerKey: "owner",
        threadId: "thread",
        sendsThroughDraft: () => true,
        readDraftText: () => "typed",
        clearDraftText: () => {
          throw new Error("the composer sends the draft");
        },
      });
      handoff.recordingStarted("file:///cache/a.aac");
      handoff.recordingFinished("file:///cache/a.aac", "send");
      await h.outbox.poll();
      expect(h.stored.get("voice-1")).toMatchObject({ mode: "draft", submitDraft: true });
      expect(h.startThread).toHaveBeenCalledWith("owner", "voice-1", "gehoert");
    });
  });

  describe("a dictation's marker in the draft", () => {
    const dictateAt = (h: ReturnType<typeof harness>, before: string, after: string) => {
      const handoff = h.outbox.createHandoff({
        environmentId: "env",
        ownerKey: "owner",
        threadId: "thread",
        sendsThroughDraft: () => false,
        readDraftText: () => h.drafts.get("owner") ?? "",
        clearDraftText: () => void h.drafts.set("owner", ""),
        placeMarker: (marker) => void h.drafts.set("owner", `${before}${marker}${after}`),
      });
      handoff.recordingStarted("file:///cache/a.aac");
      handoff.recordingFinished("file:///cache/a.aac", "draft");
    };

    it("marks where the words go at once, and puts them there", async () => {
      const h = harness();
      dictateAt(h, "Hallo ", " Welt");
      await h.outbox.poll();
      expect(h.drafts.get("owner")).toBe(`Hallo ${voiceMarker("voice-1", "gehoert")} Welt`);
      h.jobs.set("voice-1", h.done("schoene"));
      await h.outbox.poll();
      expect(h.drafts.get("owner")).toBe("Hallo schoene Welt");
    });

    it("takes the marker out when the recording held no speech", async () => {
      const h = harness();
      dictateAt(h, "Hallo ", " Welt");
      h.jobs.set("voice-1", h.done(""));
      await h.outbox.poll();
      expect(h.drafts.get("owner")).toBe("Hallo Welt");
    });

    it("sends typed text without the markers of other dictations", async () => {
      const h = harness();
      h.drafts.set("owner", `typed ${voiceMarker("voice-0")}`);
      const handoff = h.outbox.createHandoff({
        environmentId: "env",
        ownerKey: "owner",
        threadId: "thread",
        sendsThroughDraft: () => false,
        readDraftText: () => h.drafts.get("owner") ?? "",
        clearDraftText: () => void h.drafts.set("owner", ""),
      });
      handoff.recordingStarted("file:///cache/a.aac");
      handoff.recordingFinished("file:///cache/a.aac", "send");
      await h.outbox.poll();
      expect(h.stored.get("voice-1")).toMatchObject({ mode: "send", prefixText: "typed" });
    });
  });

  it("keeps the item when the draft could not take the text", async () => {
    const h = harness();
    await h.finish("draft");
    h.jobs.set("voice-1", h.done("hallo"));
    h.placeDraft.mockRejectedValueOnce(new Error("storage busy"));
    await h.outbox.poll();
    expect(h.stored.has("voice-1")).toBe(true);
    expect(h.client.acknowledge).not.toHaveBeenCalled();

    await h.outbox.poll();
    expect(h.drafts.get("owner")).toBe("hallo");
    expect(h.stored.size).toBe(0);
  });

  it("turns a recording cut off by a crash into a draft job", async () => {
    const h = harness({
      saved: [item({ phase: "recording", mode: "send", sourceUri: "file:///cache/a.aac" })],
    });
    await h.outbox.recover();
    expect(h.stored.get("voice-1")).toMatchObject({ mode: "draft", phase: "uploading" });
    expect(h.client.enqueueUpload).toHaveBeenCalledTimes(2);
  });

  it("uploads again when the server does not know a processed recording", async () => {
    const h = harness({ saved: [item({ phase: "processing" })] });
    await h.outbox.recover();
    await h.outbox.poll();
    expect(h.client.enqueueUpload).toHaveBeenCalled();
    expect(h.stored.get("voice-1")?.phase).toBe("uploading");
  });

  it("returns typed text to the draft when a sent recording held no speech", async () => {
    const h = harness();
    await h.finish("send");
    h.jobs.set("voice-1", h.done("  "));
    await h.outbox.poll();
    expect(h.drafts.get("owner")).toBe("typed");
    expect(h.stored.get("voice-1")).toMatchObject({ phase: "no-speech", prefixText: "" });
  });

  it("keeps a failed recording until it is retried or dismissed", async () => {
    const h = harness();
    await h.finish("send");
    h.jobs.set("voice-1", { ...h.done(""), status: "failed", lastError: "gpu" });
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({ phase: "failed", error: "gpu" });

    await h.outbox.retry("voice-1");
    expect(h.client.retry).toHaveBeenCalledWith("voice-1");
    expect(h.stored.get("voice-1")?.phase).toBe("processing");

    await h.outbox.poll();
    await h.outbox.dismiss("voice-1");
    expect(h.drafts.get("owner")).toBe("typed\n\ngehoert");
    expect(h.stored.size).toBe(0);
  });

  it("discards a recording the service still processes, without touching the draft", async () => {
    const h = harness();
    await h.finish("send");
    h.jobs.set("voice-1", h.queued({ status: "transcribing" }));
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("processing");

    await h.outbox.discard("voice-1");
    expect(h.client.acknowledge).toHaveBeenCalledWith("voice-1");
    expect(h.stored.size).toBe(0);
    expect(h.drafts.get("owner")).toBeUndefined();
  });

  it("says when a delivery the chat refused tries again, and tries now on request", async () => {
    const h = harness();
    await h.finish("send");
    h.jobs.set("voice-1", {
      ...h.queued({ status: "sending", transcript: "hallo" }),
      attempts: 3,
      retryInSeconds: 90,
      lastError: "server down",
    });
    await h.outbox.poll();
    expect(h.outbox.getProgress("voice-1")).toEqual({
      stage: "delivery-retry",
      retryInSeconds: 90,
    });

    await h.outbox.retry("voice-1");
    expect(h.client.retry).toHaveBeenCalledWith("voice-1");
    expect(h.outbox.getProgress("voice-1")).toBeNull();
    expect(h.stored.get("voice-1")?.phase).toBe("processing");
  });

  it("sends the words itself when the service gave up delivering them", async () => {
    const h = harness({ speaker: "Gerrit" });
    await h.finish("send");
    h.jobs.set("voice-1", {
      ...h.done("hallo"),
      status: "failed",
      lastError: "Could not deliver to the chat: This service cannot address the chat's thread id.",
    });
    await h.outbox.poll();
    expect(h.sendToThread).toHaveBeenCalledWith({
      id: "voice-1",
      environmentId: "env",
      threadId: "thread",
      text: "[Voice message from Gerrit]\n\ntyped\n\nhallo",
      steers: false,
    });
    expect(h.client.acknowledge).toHaveBeenCalledWith("voice-1");
    expect(h.stored.size).toBe(0);
  });

  it("keeps undelivered words when this phone cannot queue them either, and retries from here", async () => {
    const h = harness();
    await h.finish("send");
    h.sendToThread.mockRejectedValueOnce(new Error("storage full"));
    h.jobs.set("voice-1", {
      ...h.done("hallo"),
      status: "failed",
      lastError: "Could not deliver to the chat: server down",
    });
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({
      phase: "failed",
      transcript: "hallo",
      error: "This phone could not queue the words: storage full",
    });

    await h.outbox.retry("voice-1");
    expect(h.client.retry).not.toHaveBeenCalled();
    expect(h.sendToThread).toHaveBeenCalledTimes(2);
    expect(h.stored.size).toBe(0);
  });

  it("puts undelivered words into the draft on dismiss", async () => {
    const h = harness();
    await h.finish("send");
    h.sendToThread.mockRejectedValueOnce(new Error("storage full"));
    h.jobs.set("voice-1", { ...h.done("hallo"), status: "failed", lastError: "x" });
    await h.outbox.poll();

    await h.outbox.dismiss("voice-1");
    expect(h.drafts.get("owner")).toBe("typed\n\nhallo");
    expect(h.client.acknowledge).toHaveBeenCalledWith("voice-1");
    expect(h.stored.size).toBe(0);
  });

  it("moves the live words of a recording whose service is out of reach into the draft", async () => {
    const h = harness();
    h.handoff.recordingStarted("file:///cache/a.aac");
    h.handoff.recordingFinished("file:///cache/a.aac", "send");
    h.jobs.set("voice-1", h.queued({ status: "sending", transcript: "hallo" }));
    await h.outbox.poll();
    await h.outbox.dismiss("voice-1");
    expect(h.stored.size).toBe(1);

    h.client.fetchJob.mockRejectedValue(new Error("offline"));
    await h.outbox.poll();
    expect(h.outbox.getProgress("voice-1")).toEqual({ stage: "unreachable" });
    await h.outbox.dismiss("voice-1");
    expect(h.drafts.get("owner")).toBe("typed\n\ngehoert");
    expect(h.stored.size).toBe(0);
  });

  it("fails an upload the service never takes, then uploads it again on retry", async () => {
    let clock = 0;
    const h = harness({ now: () => clock });
    await h.finish("send");
    clock = 4 * 60_000;
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("uploading");

    clock = 6 * 60_000;
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({ phase: "failed", prefixText: "typed" });
    expect(needsPhone(h.stored.get("voice-1")!)).toBe(false);

    h.client.enqueueUpload.mockClear();
    await h.outbox.retry("voice-1");
    expect(h.client.retry).not.toHaveBeenCalled();
    expect(h.client.enqueueUpload).toHaveBeenCalledOnce();
    expect(h.stored.get("voice-1")).toMatchObject({ phase: "uploading", error: null });
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("uploading");
  });

  it("renews a refused voice URL and carries on with the recording", async () => {
    let clock = 0;
    const saved = item({ phase: "processing", remoteStatus: "transcribing", environmentId: "env" });
    const h = harness({ saved: [saved], now: () => clock });
    let renewed = false;
    h.renewAccess.mockImplementation(async () => {
      renewed = true;
    });
    h.client.fetchJob.mockImplementation(async (id) => {
      if (!renewed) throw new VoiceAccessDeniedError({});
      return h.jobs.get(id) ?? null;
    });
    await h.outbox.recover();
    await h.outbox.poll();
    expect(h.renewAccess).toHaveBeenCalledExactlyOnceWith("env");
    expect(h.stored.get("voice-1")?.phase).toBe("processing");

    h.jobs.set("voice-1", h.done("hallo"));
    clock = 1_000;
    await h.outbox.poll();
    expect(h.drafts.get("owner")).toBe("hallo");
    expect(h.stored.has("voice-1")).toBe(false);
  });

  it("re-sends an upload the server refused once its URL is renewed", async () => {
    const h = harness({ saved: [item({ environmentId: "env" })] });
    h.client.fetchJob.mockRejectedValueOnce(new VoiceAccessDeniedError({}));
    await h.outbox.recover();
    await h.outbox.poll();
    expect(h.renewAccess).toHaveBeenCalledOnce();
    h.client.enqueueUpload.mockClear();
    await h.outbox.poll();
    expect(h.client.enqueueUpload).toHaveBeenCalledOnce();
    expect(h.stored.get("voice-1")?.phase).toBe("uploading");
  });

  it("fails a recording whose URL stays refused, keeping it for retry", async () => {
    let clock = 0;
    const saved = item({ phase: "processing", remoteStatus: "transcribing", environmentId: "env" });
    const h = harness({ saved: [saved], now: () => clock });
    h.client.fetchJob.mockRejectedValue(new VoiceAccessDeniedError({}));
    await h.outbox.recover();
    for (; clock <= 120_000; clock += 1_000) await h.outbox.poll();
    // Backoff: 2, 4, 8, 16, 32 s apart, not once a second.
    expect(h.renewAccess).toHaveBeenCalledTimes(5);
    expect(h.stored.get("voice-1")).toMatchObject({
      phase: "failed",
      accessLost: true,
      remoteStatus: "transcribing",
    });
    expect(h.outbox.getProgress("voice-1")).toBeNull();

    h.client.fetchJob.mockReset();
    h.client.fetchJob.mockResolvedValue(h.queued({ status: "transcribing" }));
    await h.outbox.retry("voice-1");
    expect(h.client.retry).not.toHaveBeenCalled();
    expect(h.stored.get("voice-1")).toMatchObject({ phase: "processing", error: null });
    expect(h.stored.get("voice-1")?.accessLost).toBeUndefined();
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("processing");
  });

  it("fails a stalled upload whose host answers with something that is not a job", async () => {
    let clock = 0;
    const h = harness({ saved: [item({ createdAt: 0 })], now: () => clock });
    h.client.fetchJob.mockRejectedValue(new SyntaxError("Unexpected token '<'"));
    await h.outbox.recover();
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("uploading");
    expect(h.outbox.getProgress("voice-1")).toEqual({ stage: "unreachable" });

    clock = 6 * 60_000;
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("failed");
  });

  it("keeps a slow upload going while its bytes still arrive", async () => {
    let clock = 0;
    const h = harness({ saved: [item({ createdAt: 0 })], now: () => clock });
    let received = 0.1;
    h.client.fetchJob.mockImplementation(async () => ({
      status: "receiving",
      progress: { stage: "uploading", fraction: received },
    }));
    await h.outbox.recover();
    await h.outbox.poll();
    expect(h.outbox.getProgress("voice-1")).toEqual({ stage: "uploading", fraction: 0.1 });

    for (clock = 60_000; clock <= 12 * 60_000; clock += 60_000) {
      received += 0.05;
      await h.outbox.poll();
    }
    expect(h.stored.get("voice-1")?.phase).toBe("uploading");
    const progress = h.outbox.getProgress("voice-1");
    expect(progress?.stage === "uploading" ? progress.fraction : null).toBeCloseTo(0.7);

    // Once the bytes stop, the stall rule applies again.
    h.client.fetchJob.mockResolvedValue(null);
    clock += 6 * 60_000;
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("failed");
    expect(h.outbox.getProgress("voice-1")).toBeNull();
  });

  it("follows the transcription estimate and forgets it with the recording", async () => {
    const h = harness();
    await h.finish("draft");
    const progress = {
      stage: "transcribing",
      fraction: 0.5,
      remainingSeconds: 3,
      engine: "cloud",
      audioSeconds: 20,
    } as const;
    h.jobs.set("voice-1", h.queued({ status: "transcribing", mode: "draft", progress }));
    const changes = vi.fn();
    h.outbox.subscribeProgress(changes);
    await h.outbox.poll();
    expect(h.outbox.getProgress("voice-1")).toEqual(progress);
    expect(changes).toHaveBeenCalledOnce();
    // The same report again changes nothing, so no status renders again.
    await h.outbox.poll();
    expect(changes).toHaveBeenCalledOnce();

    h.jobs.set("voice-1", h.done("hallo"));
    await h.outbox.poll();
    expect(h.stored.size).toBe(0);
    expect(h.outbox.getProgress("voice-1")).toBeNull();
  });

  it("lets a dictation be given up while it transcribes, with its words heard so far", async () => {
    const h = harness();
    await h.finish("draft");
    h.jobs.set("voice-1", h.queued({ status: "transcribing", mode: "draft" }));
    await h.outbox.poll();
    await h.outbox.dismiss("voice-1");
    expect(h.drafts.get("owner")).toBe("gehoert");
    expect(h.client.claim).not.toHaveBeenCalled();
    expect(h.stored.size).toBe(0);
  });

  it("keeps the service from sending a recording given up while it transcribes", async () => {
    const h = harness();
    await h.finish("send");
    h.jobs.set("voice-1", h.queued({ status: "transcribing" }));
    await h.outbox.poll();
    await h.outbox.dismiss("voice-1");
    expect(h.client.claim).toHaveBeenCalledWith("voice-1");
    expect(h.drafts.get("owner")).toBe("typed\n\ngehoert");
    expect(h.stored.size).toBe(0);
  });

  it("keeps a recording the service started sending when it is given up too late", async () => {
    const h = harness();
    await h.finish("send");
    h.jobs.set("voice-1", h.queued({ status: "transcribing" }));
    await h.outbox.poll();
    h.client.claim.mockResolvedValueOnce("too-late");
    await h.outbox.dismiss("voice-1");
    expect(h.drafts.get("owner")).toBeUndefined();
    expect(h.stored.size).toBe(1);
  });

  it("returns the words of a held message's recording to the chat's draft", async () => {
    const held = {
      environmentId: "env",
      threadId: "thread",
      messageId: "m",
      draftKey: "thread-draft",
      sendsAlone: false,
    };
    const h = harness({
      saved: [
        item({
          phase: "processing",
          remoteStatus: "transcribing",
          environmentId: "env",
          heldMessage: held,
          prefixText: "typed",
          previewText: "gehoert",
        }),
      ],
    });
    await h.outbox.recover();
    await h.outbox.dismiss("voice-1");
    expect(h.heldMessages.remove).toHaveBeenCalledWith(held);
    expect(h.drafts.get("thread-draft")).toBe("typed\n\ngehoert");
  });

  it("lets a recording be given up while it uploads", async () => {
    const h = harness();
    await h.finish("send");
    expect(h.stored.get("voice-1")?.phase).toBe("uploading");
    await h.outbox.dismiss("voice-1");
    expect(h.stored.size).toBe(0);
    expect(h.drafts.get("owner")).toBe("typed");
  });

  it("reports a recording whose file is gone and keeps the typed text", async () => {
    const h = harness();
    h.missingAudio.add("file:///cache/a.aac");
    await h.finish("send");
    expect(h.stored.get("voice-1")).toMatchObject({ phase: "failed", prefixText: "typed" });
    expect(h.client.enqueueUpload).not.toHaveBeenCalled();
  });

  it("removes a cancelled recording", async () => {
    const h = harness();
    h.handoff.recordingStarted("file:///cache/a.aac");
    h.handoff.recordingDiscarded("file:///cache/a.aac");
    await h.outbox.poll();
    expect(h.stored.size).toBe(0);
  });

  it("sends nothing for a draft without a thread", async () => {
    const h = harness();
    const handoff = h.outbox.createHandoff({
      environmentId: "env",
      ownerKey: "new-task",
      threadId: null,
      sendsThroughDraft: () => false,
      readDraftText: () => "typed",
      clearDraftText: () => {
        throw new Error("the draft must stay");
      },
    });
    handoff.recordingStarted("file:///cache/a.aac");
    handoff.recordingFinished("file:///cache/a.aac", "send");
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.mode).toBe("draft");
  });
});

describe("VoiceOutbox outcomes for problem analytics", () => {
  const record = async (h: ReturnType<typeof harness>, setClock: (at: number) => void) => {
    setClock(1_000);
    h.handoff.recordingStarted("file:///cache/a.aac");
    // Runs the queued start before the clock moves on.
    await h.outbox.poll();
    setClock(5_000);
    h.handoff.recordingFinished("file:///cache/a.aac", "send");
    await h.outbox.poll();
  };

  it("reports how long the words took after a 4 s recording, and whether that was slow", async () => {
    let clock = 0;
    const h = harness({ now: () => clock });
    await record(h, (at) => (clock = at));
    h.jobs.set("voice-1", h.done("hallo"));
    clock = 35_000;
    await h.outbox.poll();
    expect(h.outcomes).toEqual([
      { kind: "done", ms: 30_000, audioMs: 4_000, slow: true, handedOver: false },
    ]);
  });

  it("does not call words slow that were picked up once the app came back", async () => {
    let clock = 0;
    const h = harness({ now: () => clock, awayMsSince: (since) => (since === 5_000 ? 25_000 : 0) });
    await record(h, (at) => (clock = at));
    h.jobs.set("voice-1", h.done("hallo"));
    clock = 35_000;
    await h.outbox.poll();
    expect(h.outcomes).toEqual([
      { kind: "done", ms: 30_000, audioMs: 4_000, slow: false, handedOver: false },
    ]);
  });

  it("reports a recording without speech and a failed transcription, never their words", async () => {
    let clock = 0;
    const quiet = harness({ now: () => clock });
    await record(quiet, (at) => (clock = at));
    quiet.jobs.set("voice-1", quiet.done(" "));
    await quiet.outbox.poll();
    expect(quiet.outcomes).toEqual([{ kind: "no-speech", audioMs: 4_000 }]);

    const failing = harness({ now: () => clock });
    await record(failing, (at) => (clock = at));
    failing.jobs.set("voice-1", { ...failing.done(""), status: "failed", lastError: "gpu" });
    clock = 9_000;
    await failing.outbox.poll();
    expect(failing.outcomes).toEqual([
      { kind: "failed", stage: "processing", reason: "error", audioMs: 4_000 },
    ]);
  });

  it("reports an upload the service never takes as stalled", async () => {
    let clock = 0;
    const h = harness({ now: () => clock });
    await record(h, (at) => (clock = at));
    clock = 6 * 60_000 + 5_000;
    await h.outbox.poll();
    expect(h.outcomes).toEqual([
      { kind: "failed", stage: "upload", reason: "stalled", audioMs: 4_000 },
    ]);
  });
});

describe("VoiceOutbox on a busy host", () => {
  const clock = () => {
    let time = 1_000;
    return { now: () => time, advance: (ms: number) => void (time += ms) };
  };

  it("moves an upload the host never takes to the next host, which only transcribes", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env", "other"] });
    await h.finish("send");
    time.advance(30_000);
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.environmentId).toBe("env");

    time.advance(20_000);
    await h.outbox.poll();
    const moved = h.stored.get("voice-1");
    expect(moved).toMatchObject({
      environmentId: "other",
      threadEnvironmentId: "env",
      mode: "send",
      threadId: "thread",
      phase: "uploading",
      abandonedEnvironmentIds: ["env"],
    });
    expect(needsPhone(moved!)).toBe(true);
    expect(h.host("other").client.enqueueUpload).toHaveBeenCalled();

    // The new host transcribes into a draft; its job mode never makes the phone hand it over.
    h.host("other").jobs.set("voice-1", h.done("hallo", { mode: "draft" }));
    await h.outbox.poll();
    expect(h.host("other").client.handOver).not.toHaveBeenCalled();
    expect(h.sendToThread).toHaveBeenCalledWith({
      id: "voice-1",
      environmentId: "env",
      threadId: "thread",
      text: "[Voice message]\n\ntyped\n\nhallo",
      steers: false,
    });
    expect(h.client.claim).toHaveBeenCalledWith("voice-1");
    expect(h.stored.size).toBe(0);
  });

  it("takes a recording back at once from a host whose transcription failed", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env", "other"] });
    await h.finish("draft");
    h.jobs.set("voice-1", h.queued({ mode: "draft", attempts: 1 }));
    await h.outbox.poll();
    expect(h.client.claim).toHaveBeenCalledWith("voice-1");
    expect(h.stored.get("voice-1")).toMatchObject({ environmentId: "other", phase: "uploading" });

    h.host("other").jobs.set("voice-1", h.done("diktiert", { mode: "draft" }));
    time.advance(1_000);
    await h.outbox.poll();
    expect(h.drafts.get("owner")).toBe("diktiert");
    expect(h.sendToThread).not.toHaveBeenCalled();
  });

  it("leaves a recording with a host that already sends it", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env", "other"] });
    await h.finish("send");
    h.jobs.set("voice-1", h.queued({ attempts: 1 }));
    h.client.claim.mockResolvedValue("too-late");
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.environmentId).toBe("env");
  });

  it("drops the moved copy when the old host sent the message after all", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env", "other"] });
    await h.finish("send");
    h.client.fetchJob.mockRejectedValue(new Error("unreachable"));
    h.client.claim.mockRejectedValue(new Error("unreachable"));
    await h.outbox.poll();
    time.advance(46_000);
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.environmentId).toBe("other");

    h.client.claim.mockResolvedValue("too-late");
    time.advance(11_000);
    h.host("other").jobs.set("voice-1", h.done("hallo", { mode: "draft" }));
    await h.outbox.poll();
    expect(h.sendToThread).not.toHaveBeenCalled();
    expect(h.stored.size).toBe(0);
  });

  it("waits for the host when no other one is connected", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env"] });
    await h.finish("send");
    time.advance(60_000);
    await h.outbox.poll();
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({ environmentId: "env", phase: "uploading" });
  });

  it("fails a transcription that hangs when no other host can take it, and looks again on retry", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env"] });
    await h.finish("draft");
    const progress = {
      stage: "transcribing",
      fraction: 0.96,
      remainingSeconds: 0,
      engine: "local",
      audioSeconds: 20,
    } as const;
    h.jobs.set("voice-1", h.queued({ status: "transcribing", mode: "draft", progress }));
    await h.outbox.poll();
    time.advance(3 * 60_000);
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("processing");

    time.advance(61_000);
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({ phase: "failed", errorFromService: false });

    // The service refuses a retry of a job it still holds; the phone just looks again.
    h.client.retry.mockRejectedValueOnce(new Error("405"));
    await h.outbox.retry("voice-1");
    expect(h.stored.get("voice-1")?.phase).toBe("processing");
    h.jobs.set("voice-1", h.done("endlich", { mode: "draft" }));
    await h.outbox.poll();
    expect(h.drafts.get("owner")).toBe("endlich");
  });

  it("fails a recording queued without any change for long", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env"] });
    await h.finish("draft");
    h.jobs.set("voice-1", h.queued({ mode: "draft", queuePosition: 1 }));
    await h.outbox.poll();
    time.advance(9 * 60_000);
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("processing");
    time.advance(2 * 60_000);
    await h.outbox.poll();
    expect(h.stored.get("voice-1")?.phase).toBe("failed");
  });

  const viaCloud = (h: ReturnType<typeof harness>) =>
    h.outbox.createHandoff({
      environmentId: "cloud",
      threadEnvironmentId: "env",
      ownerKey: "owner",
      threadId: "thread",
      sendsThroughDraft: () => false,
      readDraftText: () => "",
      clearDraftText: () => {},
    });

  it("sends the cloud's words into the thread on its own computer", async () => {
    const h = harness({ availableEnvironments: () => ["env"] });
    const handoff = viaCloud(h);
    handoff.recordingStarted("file:///cache/a.aac");
    handoff.recordingFinished("file:///cache/a.aac", "send");
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({
      environmentId: "cloud",
      threadEnvironmentId: "env",
    });
    expect(h.host("cloud").client.enqueueUpload).toHaveBeenCalled();

    h.host("cloud").jobs.set("voice-1", h.done("hallo", { mode: "draft" }));
    await h.outbox.poll();
    expect(h.sendToThread).toHaveBeenCalledWith({
      id: "voice-1",
      environmentId: "env",
      threadId: "thread",
      text: "[Voice message]\n\nhallo",
      steers: false,
    });
    expect(h.stored.size).toBe(0);
  });

  it("moves a recording the cloud gave up on to a computer at once", async () => {
    const h = harness({ availableEnvironments: () => ["env", "other"] });
    const handoff = viaCloud(h);
    handoff.recordingStarted("file:///cache/a.aac");
    handoff.recordingFinished("file:///cache/a.aac", "send");
    await h.outbox.poll();
    const capReached = { status: "failed", lastError: "Today's minutes are used up." } as const;
    h.host("cloud").jobs.set(
      "voice-1",
      h.queued({ ...capReached, mode: "draft", elsewhere: true }),
    );
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({
      environmentId: "env",
      threadEnvironmentId: "env",
      phase: "uploading",
      triedEnvironmentIds: ["cloud"],
    });
    expect(h.client.enqueueUpload).toHaveBeenCalled();

    // A computer without whisper of its own passes it on too, until one with it is left.
    h.jobs.set("voice-1", h.queued({ ...capReached, mode: "draft", elsewhere: true }));
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({ environmentId: "other", phase: "uploading" });

    h.host("other").jobs.set("voice-1", h.done("vom PC", { mode: "draft" }));
    await h.outbox.poll();
    expect(h.sendToThread).toHaveBeenCalledWith(
      expect.objectContaining({ environmentId: "env", text: "[Voice message]\n\nvom PC" }),
    );
  });

  it("fails a recording the cloud gave up on when no computer is left", async () => {
    const h = harness({ availableEnvironments: () => [] });
    const handoff = viaCloud(h);
    handoff.recordingStarted("file:///cache/a.aac");
    handoff.recordingFinished("file:///cache/a.aac", "draft");
    await h.outbox.poll();
    h.host("cloud").jobs.set(
      "voice-1",
      h.queued({ status: "failed", lastError: "Used up.", mode: "draft", elsewhere: true }),
    );
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({ environmentId: "cloud", phase: "failed" });
  });

  it("gives every host one turn", async () => {
    const time = clock();
    const h = harness({ now: time.now, availableEnvironments: () => ["env", "other"] });
    await h.finish("draft");
    h.jobs.set("voice-1", h.queued({ mode: "draft", attempts: 1 }));
    await h.outbox.poll();
    h.host("other").jobs.set("voice-1", h.queued({ mode: "draft", attempts: 1 }));
    time.advance(1_000);
    await h.outbox.poll();
    expect(h.stored.get("voice-1")).toMatchObject({
      environmentId: "other",
      triedEnvironmentIds: ["env"],
    });
  });
});
