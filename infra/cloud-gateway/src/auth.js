// Who may talk to the stand-in. Tokens are signed, so checking one needs no storage and does not wake anything.
const enc = new TextEncoder();
const b64 = (b) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(
    /[+/=]/g,
    (c) => ({ "+": "-", "/": "_", "=": "" })[c],
  );
export async function mac(key, text) {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", k, enc.encode(text));
}
export const hex = (b) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export function same(a, b) {
  const x = enc.encode(a),
    y = enc.encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}
/** `kind` keeps a VM's token from opening a client session and the other way round. */
export async function sign(env, kind, who, ttlMs) {
  const body = `${kind}.${who}.${Date.now() + ttlMs}`;
  return `${body}.${b64(await mac(env.SESSION_KEY, body))}`;
}
export async function verify(env, kind, token) {
  const p = (token ?? "").split(".");
  if (p.length !== 4 || p[0] !== kind || Number(p[2]) < Date.now()) return null;
  return same(b64(await mac(env.SESSION_KEY, p.slice(0, 3).join("."))), p[3]) ? p[1] : null;
}
export async function client(env, req) {
  const cookie = /(?:^|; )cloud=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1],
    bearer = /^(?:Bearer|DPoP) (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  return verify(env, "client", bearer ?? cookie);
}
export async function boatWebhook(env, req, raw) {
  const h = (n) => req.headers.get(`x-ascii-${n}`) ?? "";
  if (!env.WEBHOOK_SECRET || Math.abs(Date.now() / 1000 - Number(h("timestamp"))) > 300)
    return false;
  return same(
    hex(await mac(env.WEBHOOK_SECRET, `${h("delivery")}.${h("timestamp")}.${raw}`)),
    h("signature").replace(/^v1=/, ""),
  );
}
