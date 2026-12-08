/**
 * This device's own sign-ins to sbxctl control planes, at the issuer each names, kept in the
 * secure store by address. The flow is `@t3tools/shared/sandbox/controlPlaneSignIn`, the same one
 * an S3 server runs for its web and desktop clients.
 */
import {
  type ControlPlaneSession,
  createControlPlaneSignIns,
} from "@t3tools/shared/sandbox/controlPlaneSignIn";
import * as SecureStore from "expo-secure-store";

const keyFor = (url: string) =>
  `t3code.sandbox-control-plane.${url.replace(/[^A-Za-z0-9._-]/g, "_")}`;

// A sign-in (ID, access and refresh tokens) can outgrow what one secure-store value may hold on
// Android (2 KB), so it is kept in parts: `<key>.parts` says how many, `<key>.<n>` holds each.
const PART = 1800;

async function readParts(key: string): Promise<string | null> {
  const count = Number(await SecureStore.getItemAsync(`${key}.parts`).catch(() => null));
  if (!Number.isInteger(count) || count < 1) return null;
  const parts = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      SecureStore.getItemAsync(`${key}.${index}`).catch(() => null),
    ),
  );
  return parts.every((part) => typeof part === "string") ? parts.join("") : null;
}

async function removeParts(key: string): Promise<void> {
  const count = Number(await SecureStore.getItemAsync(`${key}.parts`).catch(() => null));
  await SecureStore.deleteItemAsync(`${key}.parts`).catch(() => undefined);
  if (!Number.isInteger(count) || count < 1) return;
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      SecureStore.deleteItemAsync(`${key}.${index}`).catch(() => undefined),
    ),
  );
}

async function writeParts(key: string, value: string): Promise<void> {
  await removeParts(key);
  const parts: string[] = [];
  for (let start = 0; start < value.length; start += PART) {
    parts.push(value.slice(start, start + PART));
  }
  await Promise.all(parts.map((part, index) => SecureStore.setItemAsync(`${key}.${index}`, part)));
  await SecureStore.setItemAsync(`${key}.parts`, String(parts.length));
}

export const controlPlaneSignIns = createControlPlaneSignIns({
  store: {
    read: async (url) => {
      const raw = await readParts(keyFor(url));
      if (!raw) return null;
      try {
        const session = JSON.parse(raw) as ControlPlaneSession;
        return typeof session.token === "string" ? session : null;
      } catch {
        return null;
      }
    },
    write: async (url, session) => {
      if (session) await writeParts(keyFor(url), JSON.stringify(session));
      else await removeParts(keyFor(url));
    },
  },
});
