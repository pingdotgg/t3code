/** Fork websocket handlers and the server-lifetime services they share across connections. */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { localDomainHandlers } from "../localDomainsWs.ts";
import * as BoardService from "../projectBoard/BoardService.ts";
import { makeBoardRpcHandlers } from "../projectBoard/boardRpcHandlers.ts";
import { makeMegathreadUsageRpcHandlers } from "../projectBoard/megathreadUsage.ts";
import { makeProjectActivityRpcHandlers } from "../projectBoard/projectActivity.ts";
import * as WorkModeService from "../workMode/WorkModeService.ts";
import { makeWorkModeRpcHandlers } from "../workMode/workModeRpcHandlers.ts";

/** Spread into `ServerWsRpcGroup.of` in ws.ts. */
export const makeForkWsRpcHandlers = Effect.gen(function* () {
  const board = yield* BoardService.BoardService;
  const workModes = yield* WorkModeService.WorkModeService;
  const sql = yield* SqlClient.SqlClient;
  const domainHandlers = yield* localDomainHandlers;
  return {
    ...domainHandlers,
    ...makeBoardRpcHandlers(board),
    ...makeProjectActivityRpcHandlers(sql, board),
    ...makeMegathreadUsageRpcHandlers(sql),
    ...makeWorkModeRpcHandlers(workModes),
  };
});

/** Captures the server's instances so every connection shares them instead of building its own. */
export const captureForkWsServices = Effect.gen(function* () {
  const board = yield* BoardService.BoardService;
  const workModes = yield* WorkModeService.WorkModeService;
  return Layer.mergeAll(
    Layer.succeed(BoardService.BoardService, board),
    Layer.succeed(WorkModeService.WorkModeService, workModes),
  );
});
