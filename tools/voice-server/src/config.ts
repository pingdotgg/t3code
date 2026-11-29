import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export type Config = {
  readonly port: number;
  readonly whisperCli: string;
  readonly whisperCwd: string;
  readonly whisperArgs: ReadonlyArray<string>;
  /** Loopback port of the model server that runs while someone dictates. */
  readonly whisperServerPort?: number;
  /** How long the model stays loaded after the last use. */
  readonly whisperIdleSeconds?: number;
  readonly vadModel?: string;
  readonly model: string;
  readonly ffmpeg: string;
  readonly t3Command: string;
  /** Tried in this order; a failing engine hands the recording to the next. Default: cloud, local. */
  readonly engines?: ReadonlyArray<EngineName>;
  /**
   * false: no preview text while someone records, so whisper runs only as the fallback engine.
   * The preview audio still arrives, so the final upload stays short. Default: true.
   */
  readonly livePreview?: boolean;
  readonly cloud?: CloudConfig;
};

export type EngineName = "cloud" | "local";

export type CloudConfig = {
  /** The gils-voice Worker (tools/voice-server/cloud). */
  readonly url?: string;
  /** Holds the bearer token; the Worker accepts the hosts' gils-hosts token. */
  readonly tokenFile?: string;
};

export const DEFAULT_ENGINES: ReadonlyArray<EngineName> = ["cloud", "local"];
/** The preview needs this host's whisper.cpp, and the config can turn it off. */
export const showsLivePreview = (config: Config, runsWhisper: boolean): boolean =>
  runsWhisper && config.livePreview !== false;

export const DEFAULT_CLOUD_URL = "https://gils-voice.gils.workers.dev";
export const defaultTokenFile = (): string =>
  NodePath.join(NodeOS.homedir(), ".gils-hosts", "token");

/** whisper.cpp's tools sit next to whisper-cli, with its extension (.exe on Windows). */
export const whisperTool = (config: Config, name: string): string =>
  NodePath.join(
    NodePath.dirname(config.whisperCli),
    `${name}${NodePath.extname(config.whisperCli)}`,
  );

export const dataDirectory = (): string =>
  process.env.T3_VOICE_HOME ?? NodePath.join(NodeOS.homedir(), ".t3-voice");

export const configPath = (): string => NodePath.join(dataDirectory(), "config.json");

export async function readConfig(): Promise<Config> {
  return JSON.parse(await NodeFSP.readFile(configPath(), "utf8")) as Config;
}

/** The T3 server on this machine reads this to proxy `/api/voice` here; see VoiceProxy.ts. */
export const linkPath = (): string => NodePath.join(dataDirectory(), "t3-link.json");

export async function writeLink(link: {
  readonly url: string;
  readonly token: string;
  readonly environmentId: string;
}): Promise<void> {
  const temporary = `${linkPath()}.tmp`;
  await NodeFSP.writeFile(temporary, JSON.stringify(link), { mode: 0o600 });
  await NodeFSP.rename(temporary, linkPath());
}
