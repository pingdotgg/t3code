// The same HTTPS request to github.com, over a socket of our own. Sockets leave Cloudflare from other addresses than fetch does,
// and GitHub limits git traffic per address: when fetch is told to slow down, this usually is not.
import { connect } from "cloudflare:sockets";
const enc = new TextEncoder(),
  dec = new TextDecoder("latin1");
export async function overSocket({ method, path, headers, body }) {
  const s = connect(
      { hostname: "github.com", port: 443 },
      { secureTransport: "on", allowHalfOpen: false },
    ),
    w = s.writable.getWriter(),
    flowing = body instanceof ReadableStream,
    data = body && !flowing ? new Uint8Array(body) : null;
  await w.write(
    enc.encode(
      `${method} ${path} HTTP/1.1\r\nhost: github.com\r\nconnection: close\r\n${[...headers].map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n${data ? `content-length: ${data.length}\r\n` : flowing ? "transfer-encoding: chunked\r\n" : ""}\r\n`,
    ),
  );
  if (data) for (let i = 0; i < data.length; i += 65536) await w.write(data.subarray(i, i + 65536));
  if (flowing) {
    for await (const c of body)
      if (c.length) {
        await w.write(enc.encode(`${c.length.toString(16)}\r\n`));
        await w.write(c);
        await w.write(enc.encode("\r\n"));
      }
    await w.write(enc.encode("0\r\n\r\n"));
  }
  w.releaseLock();
  const r = s.readable.getReader();
  let buf = new Uint8Array(0);
  const more = async () => {
    const { value, done } = await r.read();
    if (done) return false;
    const n = new Uint8Array(buf.length + value.length);
    n.set(buf);
    n.set(value, buf.length);
    buf = n;
    return true;
  };
  const find = (from = 0) => {
    for (let i = from; i + 1 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10) return i;
    return -1;
  };
  let end = -1;
  for (;;) {
    end = dec.decode(buf).indexOf("\r\n\r\n");
    if (end >= 0) break;
    if (buf.length > 65536 || !(await more())) throw new Error("GitHub closed the connection");
  }
  const [first, ...lines] = dec.decode(buf.subarray(0, end)).split("\r\n"),
    h = new Headers(
      lines.map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]),
    ),
    status = Number(first.split(" ")[1]);
  buf = buf.slice(end + 4);
  const chunked = /chunked/i.test(h.get("transfer-encoding") ?? "");
  let left = chunked ? 0 : Number(h.get("content-length") ?? Infinity),
    over = !chunked && left === 0;
  const stream = new ReadableStream({
    async pull(c) {
      for (;;) {
        if (over) {
          c.close();
          await s.close().catch(() => {});
          return;
        }
        if (chunked && !left) {
          const i = find();
          if (i < 0) {
            if (!(await more())) return c.error(new Error("GitHub stopped half way"));
            continue;
          }
          if (i === 0) {
            buf = buf.slice(2);
            continue;
          }
          left = parseInt(dec.decode(buf.subarray(0, i)), 16);
          buf = buf.slice(i + 2);
          if (!left) over = true;
          continue;
        }
        if (!buf.length && !(await more())) {
          if (left === Infinity) {
            over = true;
            continue;
          }
          return c.error(new Error("GitHub stopped half way"));
        }
        const n = Math.min(left, buf.length),
          out = buf.slice(0, n);
        buf = buf.slice(n);
        left -= n;
        if (!left && !chunked) over = true;
        return c.enqueue(out);
      }
    },
    cancel() {
      return s.close().catch(() => {});
    },
  });
  return new Response([204, 304].includes(status) ? null : stream, { status, headers: h });
}
