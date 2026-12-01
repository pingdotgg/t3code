import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";

import { writeFileAtomically } from "../../lib/atomic-file";
import { enqueueVoiceUpload } from "../../native/voiceUpload";
import type { VoiceServers } from "./voiceAccess";
import type { VoiceLiveClient } from "./voiceLivePreview";
import {
  VoiceAccessDeniedError,
  type VoiceJob,
  type VoiceProgress,
  type VoiceServerClient,
} from "./voiceOutbox";
import { voiceOutboxAudioFile, voiceOutboxMetaFile } from "./voiceOutboxStore";

/** The one service of app versions before every host had its own; read once to migrate. */
const LEGACY_STORAGE_KEY = "t3code.voice-server";
const VOICE_SERVERS_STORAGE_KEY = "t3code.voice-servers";

/** Reached through the T3 server's `/api/voice` proxy; the URL carries its own access token. */
export type VoiceServerConfig = {
  readonly url: string;
  /** The service sends only into its own environment, the one whose T3 server proxies it. */
  readonly environmentId: string;
};

const isVoiceServerConfig = (value: unknown): value is VoiceServerConfig =>
  typeof value === "object" &&
  value !== null &&
  "url" in value &&
  typeof value.url === "string" &&
  "environmentId" in value &&
  typeof value.environmentId === "string" &&
  // A paired config from before the proxy still holds a device token.
  !("token" in value);

const parse = (stored: string | null): unknown => {
  try {
    return stored ? JSON.parse(stored) : null;
  } catch {
    return null;
  }
};

export type StoredVoiceServers = {
  readonly servers: VoiceServers;
  /** Recordings stored by an older app carry no environment: they belong to this one. */
  readonly legacyEnvironmentId: string | null;
};

export async function readVoiceServers(): Promise<StoredVoiceServers> {
  const [stored, legacy] = await Promise.all([
    SecureStore.getItemAsync(VOICE_SERVERS_STORAGE_KEY),
    SecureStore.getItemAsync(LEGACY_STORAGE_KEY),
  ]);
  const value = parse(stored);
  const list = Array.isArray(value) ? value.filter(isVoiceServerConfig) : [];
  const legacyConfig = parse(legacy);
  const legacyServer = isVoiceServerConfig(legacyConfig) ? legacyConfig : null;
  if (stored === null && legacyServer) list.push(legacyServer);
  return {
    servers: new Map(list.map((server) => [server.environmentId, server.url])),
    legacyEnvironmentId: legacyServer?.environmentId ?? null,
  };
}

/** The background upload reads the URL from this file, so a renewed one reaches queued work. */
const voiceEndpointFile = (environmentId: string) =>
  new File(Paths.document, `voice-endpoint-${encodeURIComponent(environmentId)}`);
/** Uploads queued by an older app read this one. */
const legacyVoiceEndpointFile = () => new File(Paths.document, "voice-endpoint");

/** Files first, then the list: a cold start never names a service whose endpoint is missing. */
export async function writeVoiceServers(
  servers: VoiceServers,
  previous: VoiceServers,
  legacyEnvironmentId: string | null,
): Promise<void> {
  for (const [environmentId, url] of servers) {
    if (previous.get(environmentId) === url) continue;
    await writeFileAtomically(voiceEndpointFile(environmentId), url);
    if (environmentId === legacyEnvironmentId) {
      await writeFileAtomically(legacyVoiceEndpointFile(), url);
    }
  }
  const list = [...servers].map(([environmentId, url]) => ({ environmentId, url }));
  await SecureStore.setItemAsync(VOICE_SERVERS_STORAGE_KEY, JSON.stringify(list));
  // A removed service keeps its endpoint file: uploads queued for it retry once it is back.
}

const CLOUD_EXPIRY_STORAGE_KEY = "t3code.voice-cloud-expires-at";

export async function readCloudExpiry(): Promise<number | null> {
  const value = Number(await SecureStore.getItemAsync(CLOUD_EXPIRY_STORAGE_KEY));
  return Number.isFinite(value) && value > 0 ? value : null;
}

export const writeCloudExpiry = (expiresAt: number) =>
  SecureStore.setItemAsync(CLOUD_EXPIRY_STORAGE_KEY, String(expiresAt));

/**
 * Asks a host's voice service for a cloud token: the URL it answers works like a voice service,
 * with the token in its path. Null from a host whose service is older than the cloud.
 */
export async function requestCloudAccess(
  hostUrl: string,
  label: string,
): Promise<{ readonly url: string; readonly expiresAt: number } | null> {
  const response = await fetchAnswer(`${hostUrl}/v1/cloud`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as {
    readonly url?: unknown;
    readonly expiresAt?: unknown;
  } | null;
  return typeof body?.url === "string" &&
    body.url.startsWith("https://") &&
    typeof body.expiresAt === "number"
    ? { url: body.url, expiresAt: body.expiresAt }
    : null;
}

/** A busy host may take the connection and never answer; the outbox must not wait on it. */
const ANSWER_TIMEOUT_MS = 10_000;

async function fetchAnswer(url: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const refuseDenied = (response: Response): Response => {
  if (response.status === 401) throw new VoiceAccessDeniedError({});
  return response;
};

export function createVoiceServerClient(
  config: VoiceServerConfig,
): VoiceServerClient & VoiceLiveClient {
  const post = async (id: string, action: "ack" | "retry") => {
    const response = refuseDenied(
      await fetchAnswer(`${config.url}/v1/jobs/${id}/${action}`, { method: "POST" }),
    );
    if (!response.ok) throw new Error(`Voice server ${action} failed: ${response.status}`);
  };
  return {
    enqueueUpload: (item) =>
      enqueueVoiceUpload({
        id: item.id,
        audioUri: voiceOutboxAudioFile(item.id).uri,
        metaUri: voiceOutboxMetaFile(item.id).uri,
        endpointUri: voiceEndpointFile(config.environmentId).uri,
        path: `/v1/jobs/${item.id}`,
      }),
    fetchJob: async (id) => {
      const response = refuseDenied(await fetchAnswer(`${config.url}/v1/jobs/${id}`));
      if (response.status === 404) {
        // A service still receiving the upload says how much arrived; older ones say nothing.
        const body = (await response.json().catch(() => null)) as {
          readonly progress?: VoiceProgress;
        } | null;
        return body?.progress?.stage === "uploading"
          ? { status: "receiving", progress: body.progress }
          : null;
      }
      if (!response.ok) throw new Error(`Voice server status failed: ${response.status}`);
      return (await response.json()) as VoiceJob;
    },
    sendLiveAudio: async (id, offset, bytes, language) => {
      const query = new URLSearchParams({ offset: String(offset), language });
      const response = refuseDenied(
        await fetch(`${config.url}/v1/live/${id}?${query.toString()}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: bytes,
        }),
      );
      // 409 carries the position to resume from, so it is an answer like any other.
      if (!response.ok && response.status !== 409) {
        throw new Error(`Voice server live audio failed: ${response.status}`);
      }
      return (await response.json()) as { readonly received: number; readonly text: string };
    },
    handOver: async (id, target) => {
      const response = refuseDenied(
        await fetchAnswer(`${config.url}/v1/jobs/${id}/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(target),
        }),
      );
      if (response.status === 404) return "missing";
      if (response.status === 409) return "too-late";
      if (!response.ok) throw new Error(`Voice server hand-over failed: ${response.status}`);
      return "handed";
    },
    claim: async (id) => {
      const response = refuseDenied(
        await fetchAnswer(`${config.url}/v1/jobs/${id}/claim`, { method: "POST" }),
      );
      if (response.status === 404) return "missing";
      if (response.status === 409) {
        // A failed job sends nothing until someone retries it, so it is as good as claimed.
        const job = (await response.json().catch(() => null)) as VoiceJob | null;
        return job?.status === "failed" ? "claimed" : "too-late";
      }
      if (!response.ok) throw new Error(`Voice server claim failed: ${response.status}`);
      return "claimed";
    },
    acknowledge: (id) => post(id, "ack"),
    retry: (id) => post(id, "retry"),
  };
}
