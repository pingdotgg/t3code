// The part of a procedure's `ctx.http` the module calls, so tests can pass a
// fake.
import { TimeDuration } from "spacetimedb";

export type Http = {
  fetch(
    url: string,
    init: { method: string; headers: Record<string, string>; body: string; timeout: TimeDuration },
  ): { status: number; text(): string; headers?: { get(name: string): string | null } };
};

export const TIMEOUT = TimeDuration.fromMillis(10_000);
