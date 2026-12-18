import type { Connect, Plugin } from "vite-plus";

import { bindGithubThread, readGithubColumn } from "./deskGithub.ts";
import { bindL3Thread, readL3Column } from "./deskL3.ts";
import {
  addPrompt,
  addWatch,
  dropWatch,
  readDailyTasks,
  readMeetings,
  readPrompts,
  readUpdates,
  readWatches,
} from "./deskMore.ts";
import {
  changeSlackFeedback,
  recentSlackFeedback,
  changeSlackReaction,
  bindSlackThread,
  readSlackCards,
  readSlackColumn,
  readSlackTranscript,
  refreshSlackWatch,
  sendSlackReply,
} from "./deskSlack.ts";
import { bindTelegramThread, readTelegramColumn } from "./deskTelegram.ts";

const readBody = (req: Connect.IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const routes = {
  "/desk-api/slack": { read: readSlackCards, bind: bindSlackThread },
  "/desk-api/l3": { read: readL3Column, bind: bindL3Thread },
  "/desk-api/github": { read: readGithubColumn, bind: bindGithubThread },
  "/desk-api/telegram": { read: readTelegramColumn, bind: bindTelegramThread },
} as const;

export const deskSlackPlugin = (): Plugin => ({
  name: "desk-slack",
  configureServer(server) {
    if (server.httpServer && server.config.mode === "development") {
      const timer = setInterval(refreshSlackWatch, 60000);
      timer.unref();
      server.httpServer.once("close", () => clearInterval(timer));
    }
    const handle: Connect.NextHandleFunction = async (req, res, next) => {
      const url = req.url?.split("?")[0];
      if (
        url === "/desk-api/slack/reply" ||
        url === "/desk-api/slack/reaction" ||
        url === "/desk-api/slack/feedback"
      ) {
        res.setHeader("cache-control", "no-store");
        const origin = req.headers.origin;
        const address = req.socket.remoteAddress;
        const local =
          address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
        if (
          !local ||
          req.method !== "POST" ||
          !origin ||
          !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin) ||
          new URL(origin).host !== req.headers.host ||
          req.headers["sec-fetch-site"] !== "same-origin" ||
          req.headers["x-desk-thread"] !== "1"
        ) {
          res.statusCode = 403;
          res.end();
          return;
        }
        const contentType = req.headers["content-type"];
        const length = Number(req.headers["content-length"]);
        if (
          !contentType?.startsWith("multipart/form-data;") ||
          !Number.isSafeInteger(length) ||
          length < 1 ||
          length > (url === "/desk-api/slack/reply" ? 26 * 1024 * 1024 : 8192)
        ) {
          res.statusCode = 400;
          res.end();
          return;
        }
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = new Response(new Uint8Array(Buffer.concat(chunks)), {
            headers: { "Content-Type": contentType },
          });
          const form = await body.formData();
          if (url === "/desk-api/slack/feedback") {
            const feedback = changeSlackFeedback(form);
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(feedback));
            return;
          }
          if (url === "/desk-api/slack/reaction") {
            const reactions = await changeSlackReaction(form);
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(reactions));
            return;
          }
          await sendSlackReply(form);
          res.statusCode = 204;
        } catch {
          res.statusCode = url === "/desk-api/slack/feedback" ? 409 : 502;
        }
        res.end();
        return;
      }
      if (url === "/desk-api/slack/thread" || url === "/desk-api/slack/review") {
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-type", "application/json");
        if (
          req.method !== "GET" ||
          req.headers["sec-fetch-site"] !== "same-origin" ||
          req.headers["x-desk-thread"] !== "1"
        ) {
          res.statusCode = 403;
          res.end("{}");
          return;
        }
        try {
          if (url === "/desk-api/slack/review") {
            res.end(JSON.stringify(recentSlackFeedback()));
            return;
          }
          const params = new URLSearchParams(req.url?.split("?")[1]);
          res.end(
            JSON.stringify(
              await readSlackTranscript(params.get("id") ?? "", params.get("mode") ?? ""),
            ),
          );
        } catch {
          res.statusCode = 502;
          res.end(JSON.stringify({ message: "Could not load the Slack thread." }));
        }
        return;
      }
      if (url === "/desk-api/watch" && req.method === "POST") {
        const raw = JSON.parse(await readBody(req)) as { title?: string; id?: string };
        if (raw.id) dropWatch(raw.id);
        else if (raw.title?.trim()) addWatch(raw.title.trim());
        res.statusCode = 204;
        res.end();
        return;
      }
      if (url === "/desk-api/prompt" && req.method === "POST") {
        const raw = JSON.parse(await readBody(req)) as { text?: string };
        if (raw.text?.trim()) addPrompt(raw.text.trim());
        res.statusCode = 204;
        res.end();
        return;
      }
      if (url === "/desk-api/board" && req.method === "GET") {
        const [l3, slack, github, telegram, tasks, meetings, updates] = await Promise.all([
          readL3Column().catch((error: Error) => ({
            state: "error" as const,
            message: error.message,
          })),
          readSlackColumn().catch((error: Error) => ({
            state: "error" as const,
            message: error.message,
          })),
          readGithubColumn().catch((error: Error) => ({
            state: "error" as const,
            message: error.message,
          })),
          readTelegramColumn().catch((error: Error) => ({
            state: "error" as const,
            message: error.message,
          })),
          readDailyTasks().catch(() => []),
          readMeetings().catch(() => []),
          readUpdates().catch(() => []),
        ]);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            l3,
            slack,
            github,
            telegram,
            watches: readWatches(),
            prompts: readPrompts(),
            tasks,
            meetings,
            updates,
          }),
        );
        return;
      }
      const route = url ? routes[url as keyof typeof routes] : undefined;
      if (!route) {
        next();
        return;
      }
      try {
        if (req.method === "POST") {
          const raw = JSON.parse(await readBody(req)) as {
            threadId?: string;
            environmentId?: string;
            suggested?: string;
            suggestionFor?: string;
          };
          if (!raw.threadId || !raw.environmentId) {
            res.statusCode = 400;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ state: "error", message: "Missing thread." }));
            return;
          }
          route.bind({
            threadId: raw.threadId,
            environmentId: raw.environmentId,
            ...(raw.suggestionFor ? { suggestionFor: raw.suggestionFor } : {}),
            ...(raw.suggested === undefined ? {} : { suggested: raw.suggested }),
          });
          res.statusCode = 204;
          res.end();
          return;
        }
        if (url === "/desk-api/slack") {
          res.setHeader("cache-control", "no-store");
          if (req.headers["sec-fetch-site"] !== "same-origin") {
            res.statusCode = 403;
            res.end();
            return;
          }
        }
        const body = await route.read();
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      } catch (error) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            state: "error",
            message: error instanceof Error ? error.message : "The column could not be read.",
          }),
        );
      }
    };
    server.middlewares.use((req, res, next) => {
      void Promise.resolve(handle(req, res, next)).catch(next);
    });
  },
});
