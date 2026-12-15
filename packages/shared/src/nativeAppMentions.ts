import { CuaApplication, EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const PREFIX = "t3-app://v1?";
const isApplication = Schema.is(CuaApplication);
const isEnvironmentId = Schema.is(EnvironmentId);
const LINKS = /\[([^\]\n]{1,200})\]\((t3-app:\/\/v1\?[^\s)]{1,8192})\)/gu;

export function formatNativeAppMention(app: CuaApplication, environmentId: string): string {
  const params = new URLSearchParams({ name: app.name, environment: environmentId });
  if (app.bundleId) params.set("bundleId", app.bundleId);
  if (app.launchPath) params.set("launchPath", app.launchPath);
  const label = app.name.replace(/[[\]\\\r\n]/gu, " ");
  return `[${label}](${PREFIX}${params})`;
}

export function parseNativeAppMention(href: string) {
  if (!href.startsWith(PREFIX) || href.length > 8192) return null;
  const params = new URLSearchParams(href.slice(PREFIX.length));
  const app = {
    name: params.get("name"),
    ...(params.has("bundleId") ? { bundleId: params.get("bundleId") } : {}),
    ...(params.has("launchPath") ? { launchPath: params.get("launchPath") } : {}),
  };
  const environmentId = params.get("environment");
  return isApplication(app) && isEnvironmentId(environmentId) && environmentId.length <= 200
    ? { app, environmentId }
    : null;
}

export function collectNativeAppMentions(text: string) {
  return Array.from(text.matchAll(LINKS)).flatMap((match) => {
    const parsed = parseNativeAppMention(match[2]!);
    return parsed
      ? [
          {
            ...parsed,
            source: match[0],
            href: match[2]!,
            start: match.index,
            end: match.index + match[0].length,
          },
        ]
      : [];
  });
}

/** The thread's own environment and the names of the machines it links to, by environment id. */
export interface NativeAppMentionMachines {
  readonly environmentId: EnvironmentId;
  readonly linked: ReadonlyMap<EnvironmentId, string>;
}

export function mentionsNativeApp(text: string): boolean {
  return text.includes(PREFIX);
}

function nativeAppHint(
  app: CuaApplication,
  environmentId: EnvironmentId,
  machines: NativeAppMentionMachines | undefined,
): string {
  const target = JSON.stringify(app.bundleId ?? app.name);
  if (machines === undefined || environmentId === machines.environmentId) {
    return `${app.name} (desktop app on this computer; use the computer_* tools with app ${target})`;
  }
  const id = JSON.stringify(environmentId);
  const label = machines.linked.get(environmentId);
  return label === undefined
    ? `${app.name} (desktop app on another machine, environmentId ${id}, that this one is not linked to; once linked, use the computer_* tools with that environmentId and app ${target})`
    : `${app.name} (desktop app on ${label.replace(/[()\r\n]/gu, " ")}; use the computer_* tools with environmentId ${id} and app ${target})`;
}

/**
 * Rewrites application links for the provider, leaving the ones inside `code` as written. Without
 * `machines`, every app is taken to be on the thread's own machine.
 */
export function projectNativeAppMentions(
  text: string,
  code: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  machines?: NativeAppMentionMachines,
): string {
  const mentions = collectNativeAppMentions(text).filter(
    ({ start, end }) => !code.some((range) => range.start < end && start < range.end),
  );
  if (!mentions.length) return text;
  let result = text;
  for (let index = mentions.length - 1; index >= 0; index--) {
    const { app, environmentId, start, end } = mentions[index]!;
    result =
      result.slice(0, start) + nativeAppHint(app, environmentId, machines) + result.slice(end);
  }
  return result;
}
