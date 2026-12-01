import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export type JobMode = "draft" | "send";

/**
 * queued -> transcribing -> (draft) done
 *                        -> (send)  sending -> done
 * failed keeps the audio so a retry can never lose it.
 */
export type JobStatus = "queued" | "transcribing" | "sending" | "done" | "failed";

export type JobMeta = {
  readonly mode: JobMode;
  readonly threadId: string;
  readonly language: string;
  /** Draft text typed before the recording; sent ahead of the transcript. */
  readonly prefixText: string;
  /** Goes to the running agent at once instead of queueing behind it. */
  readonly steer?: boolean;
};

/** Where a job handed over by the phone goes. */
export type SendTarget = Required<Pick<JobMeta, "threadId" | "prefixText" | "steer">>;

export type Job = JobMeta & {
  readonly id: string;
  /** The name set on the phone, else the one its token was paired with. Missing when neither. */
  readonly speaker?: string;
  readonly status: JobStatus;
  readonly transcript: string | null;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly lastError: string | null;
  /** Failed for a reason another voice server may not have; the phone then moves the recording. */
  readonly elsewhere?: boolean;
  /** Set by a retry: the speaker wants the words even where whisper was guessing. */
  readonly acceptUnclear?: boolean;
  /** True once a send started, so a restart checks the thread before sending again. */
  readonly sendStarted: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly acknowledgedAt: number | null;
};

const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export const isValidJobId = (id: string): boolean => JOB_ID_PATTERN.test(id);

/** One directory per job: audio plus job.json, both replaced atomically. */
export class JobStore {
  private readonly root: string;
  private readonly jobs = new Map<string, Job>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.root = root;
  }

  async load(): Promise<void> {
    await NodeFSP.mkdir(this.root, { recursive: true });
    for (const entry of await NodeFSP.readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const job = await this.readJob(entry.name);
      if (job) this.jobs.set(job.id, job);
    }
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  all(): ReadonlyArray<Job> {
    return [...this.jobs.values()];
  }

  /** Jobs ahead of this one, for "still queued" feedback. */
  queuePosition(id: string): number {
    const job = this.jobs.get(id);
    if (!job || job.status !== "queued") return 0;
    return this.all().filter(
      (other) =>
        (other.status === "queued" || other.status === "transcribing") &&
        other.createdAt < job.createdAt,
    ).length;
  }

  audioPath(id: string): string {
    return NodePath.join(this.root, id, "audio.aac");
  }

  workPath(id: string, name: string): string {
    return NodePath.join(this.root, id, name);
  }

  async partialAudioPath(id: string): Promise<string> {
    await NodeFSP.mkdir(NodePath.join(this.root, id), { recursive: true });
    return NodePath.join(this.root, id, `upload-${NodeCrypto.randomUUID()}.part`);
  }

  /** Creates the job only after the audio is on disk; the caller then acknowledges the upload. */
  async create(
    id: string,
    meta: JobMeta,
    partialAudioPath: string,
    now: number,
    speaker?: string,
  ): Promise<Job> {
    const existing = this.jobs.get(id);
    if (existing) {
      await NodeFSP.rm(partialAudioPath, { force: true });
      return existing;
    }
    await NodeFSP.rename(partialAudioPath, this.audioPath(id));
    const job: Job = {
      ...meta,
      id,
      ...(speaker ? { speaker } : {}),
      status: "queued",
      transcript: null,
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      sendStarted: false,
      createdAt: now,
      updatedAt: now,
      acknowledgedAt: null,
    };
    await this.persist(job);
    return job;
  }

  /** One write at a time: the worker and a phone's claim must not overwrite each other. */
  update(
    id: string,
    patch: Partial<Job> | ((current: Job) => Partial<Job>),
    now: number,
  ): Promise<Job> {
    const write = async () => {
      const current = this.jobs.get(id);
      if (!current) throw new Error(`Unknown job ${id}`);
      const changes = typeof patch === "function" ? patch(current) : patch;
      const next: Job = { ...current, ...changes, updatedAt: now };
      await this.persist(next);
      return next;
    };
    const result = this.writes.then(write, write);
    this.writes = result.catch(() => {});
    return result;
  }

  /** The phone takes over sending; false once this service started on it or gave up. */
  async claim(id: string, now: number): Promise<boolean> {
    const job = await this.update(
      id,
      ({ status }) => (status === "queued" || status === "transcribing" ? { mode: "draft" } : {}),
      now,
    );
    return job.mode === "draft";
  }

  /**
   * The phone hands a dictation or a changed steer choice to this service, so it no longer has
   * to stay awake to deliver it. Null once sending started: the target can no longer change.
   */
  async handOver(id: string, target: SendTarget, now: number): Promise<Job | null> {
    let accepted = false;
    const job = await this.update(
      id,
      (current) => {
        if (
          current.status === "sending" ||
          (current.status === "done" && current.mode === "send")
        ) {
          return {};
        }
        accepted = true;
        // A dictation already transcribed for the draft is sent right away.
        const due = current.status === "done" && Boolean(current.transcript);
        return { ...target, mode: "send", ...(due ? { status: "sending" as const } : {}) };
      },
      now,
    );
    return accepted ? job : null;
  }

  async remove(id: string): Promise<void> {
    this.jobs.delete(id);
    await NodeFSP.rm(NodePath.join(this.root, id), { recursive: true, force: true });
  }

  private async persist(job: Job): Promise<void> {
    const target = NodePath.join(this.root, job.id, "job.json");
    const temporary = `${target}.${NodeCrypto.randomUUID()}.tmp`;
    const handle = await NodeFSP.open(temporary, "w");
    try {
      await handle.writeFile(JSON.stringify(job));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(temporary, target);
    this.jobs.set(job.id, job);
  }

  private async readJob(id: string): Promise<Job | null> {
    try {
      return JSON.parse(
        await NodeFSP.readFile(NodePath.join(this.root, id, "job.json"), "utf8"),
      ) as Job;
    } catch {
      // No job.json: an upload that never finished. The phone still holds the audio and retries.
      return null;
    }
  }
}
