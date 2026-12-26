/** What a request to Origin's API carries and brings back, whichever way it is sent. */
export interface OriginRequest {
  readonly cwd: string;
  readonly operation: string;
  /** A full `/v1/origin/...` path, query included. */
  readonly path: string;
  readonly method: "GET" | "POST" | "PATCH";
  readonly body?: unknown;
}

/** What was being done. `method` is set when that was a request. */
export type OriginOperation = Pick<OriginRequest, "operation" | "cwd"> &
  Partial<Pick<OriginRequest, "method">>;

export interface OriginResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export const isSuccessStatus = (status: number) => status >= 200 && status < 300;
