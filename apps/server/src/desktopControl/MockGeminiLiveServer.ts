// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- a real node:http server with a WebSocket upgrade, run by tests and by hand.
// Stands in for TruSphere's voice routes and Google's Gemini Live socket on one loopback port.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeWS from "@effect/platform-node/NodeWS";

export interface MockVoiceUsageRecord {
  readonly sessionId: string;
  readonly body: Record<string, unknown>;
}

export interface MockGeminiLiveHandle {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly usageReports: MockVoiceUsageRecord[];
  readonly receivedFrames: Array<Record<string, unknown>>;
  readonly close: () => Promise<void>;
}

export interface MockGeminiLiveOptions {
  /** Whether availability returns allowed: true (default true). */
  readonly allowed?: boolean;
  /** Optional custom handler for incoming WebSocket frames. */
  readonly onWsMessage?: (frame: Record<string, unknown>, ws: NodeWS.WebSocket) => void;
}

/** Generate a short 24 kHz 16-bit PCM sine beep so real speaker playback can be heard in manual tests. */
function synthesizeTonePcm24k(durationMs = 180, freqHz = 520): string {
  const sampleRate = 24_000;
  const count = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i += 1) {
    const env = Math.sin((Math.PI * i) / count);
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 6000 * env);
    buf.writeInt16LE(sample, i * 2);
  }
  return buf.toString("base64");
}

export async function startMockGeminiLiveServer(
  options: MockGeminiLiveOptions = {},
): Promise<MockGeminiLiveHandle> {
  const allowed = options.allowed ?? true;
  const usageReports: MockVoiceUsageRecord[] = [];
  const receivedFrames: Array<Record<string, unknown>> = [];
  let sessionSeq = 1;

  const server = NodeHttp.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const port = (server.address() as NodeNet.AddressInfo).port;
      const wsEndpoint = `ws://127.0.0.1:${port}/ws/BidiGenerateContentConstrained`;

      if (req.method === "GET" && url.pathname === "/api/v1/trucode/voice/availability") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: allowed
              ? {
                  allowed: true,
                  providers: [
                    {
                      provider: "gemini_live",
                      label: "Google Gemini Live",
                      defaultModel: "gemini-live-1",
                      allowedModels: ["gemini-live-1", "gemini-4-live"],
                      authMode: "ephemeral_token",
                      maxSessionSeconds: 900,
                      privacyNotice:
                        "Audio is sent to Google (Paid Tier) only while listening. No screen video is sent.",
                      userMonthlyLimitCents: 2000,
                      userSpentCents: 12,
                    },
                  ],
                }
              : { allowed: false, reason: "feature_disabled", providers: [] },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/v1/trucode/voice/sessions") {
        if (!allowed) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: false,
              code: "VOICE_NOT_ALLOWED",
              error: "Live voice is not enabled for your account",
            }),
          );
          return;
        }
        const sessionId = `mock-vs-${sessionSeq++}`;
        const model = typeof body.model === "string" ? body.model : "gemini-live-1";
        const now = Date.now();
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              sessionId,
              provider: "gemini_live",
              model,
              authMode: "ephemeral_token",
              endpoint: wsEndpoint,
              token: `auth_tokens/mock_${sessionId}`,
              expiresAt: new Date(now + 15 * 60_000).toISOString(),
              newSessionExpiresAt: new Date(now + 60_000).toISOString(),
              maxDurationSeconds: 900,
              setup: {
                model: `models/${model}`,
                generationConfig: { responseModalities: ["AUDIO"] },
                tools: [
                  {
                    functionDeclarations: [
                      {
                        name: "handoff_to_agent",
                        description: "Pass real work to Tandem agent.",
                        parameters: {
                          type: "OBJECT",
                          properties: {
                            request: { type: "STRING" },
                            user_verbatim: { type: "STRING" },
                          },
                          required: ["request", "user_verbatim"],
                        },
                      },
                    ],
                  },
                ],
                inputAudioTranscription: {},
                outputAudioTranscription: {},
              },
              privacyNotice:
                "Audio is sent to Google (Paid Tier) only while listening. No screen video is sent.",
            },
          }),
        );
        return;
      }

      const usageMatch = /^\/api\/v1\/trucode\/voice\/sessions\/([^/]+)\/usage$/.exec(url.pathname);
      if (req.method === "POST" && usageMatch) {
        const sessionId = decodeURIComponent(usageMatch[1]!);
        usageReports.push({ sessionId, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              sessionId,
              status: body.closed ? "closed" : "active",
              durationSeconds: typeof body.durationSeconds === "number" ? body.durationSeconds : 0,
              estimatedCostCents: 1,
              estimatedCostMicros: 5000,
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  const wss = new NodeWS.WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/ws/BidiGenerateContentConstrained") {
      socket.destroy();
      return;
    }
    const authHeader = req.headers.authorization ?? "";
    const queryToken = url.searchParams.get("access_token") ?? "";
    const token = authHeader.startsWith("Token ") ? authHeader.slice(6) : queryToken;
    if (!token.startsWith("auth_tokens/mock_")) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (raw) => {
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        } catch {
          return;
        }
        receivedFrames.push(frame);
        if (options.onWsMessage) {
          options.onWsMessage(frame, ws);
          return;
        }
        if ("setup" in frame) {
          ws.send(JSON.stringify({ setupComplete: {} }));
          return;
        }
        if ("toolResponse" in frame) {
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: "Done. Tandem handled it." },
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/pcm;rate=24000",
                        data: synthesizeTonePcm24k(),
                      },
                    },
                  ],
                },
                turnComplete: true,
              },
              usageMetadata: {
                promptTokenCount: 1500,
                cachedContentTokenCount: 1000,
                responseTokenCount: 400,
              },
            }),
          );
          return;
        }
        if ("clientContent" in frame) {
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: "Speaking reply." },
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/pcm;rate=24000",
                        data: synthesizeTonePcm24k(),
                      },
                    },
                  ],
                },
                turnComplete: true,
              },
            }),
          );
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as NodeNet.AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws/BidiGenerateContentConstrained`,
    usageReports,
    receivedFrames,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.close();
        wss.close(() => server.close(() => resolve()));
      }),
  };
}
