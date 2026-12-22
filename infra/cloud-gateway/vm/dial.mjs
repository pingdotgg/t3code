// One outgoing connection to the gateway that redials by itself. Nothing ever connects in.
export function dial({ hub, path, token, up, message, refused = () => {} }) {
  const me = { ws: null, open: false, heard: Date.now(), closed: false };
  let tick = Date.now();
  const go = () => {
    if (me.closed) return;
    me.open = false;
    me.heard = Date.now();
    const ws = (me.ws = new WebSocket(`${hub.replace("http", "ws")}${path}`, ["t3cloud", token]));
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      if (ws !== me.ws) return;
      me.open = true;
      me.heard = Date.now();
      up();
    };
    ws.onmessage = ({ data }) => {
      me.heard = Date.now();
      if (typeof data !== "string") return message(data);
      const m = JSON.parse(data);
      if (m._tag !== "Pong") message(m);
    };
    ws.onclose = ws.onerror = () => {
      if (ws === me.ws) {
        me.open = false;
        me.ws = null;
        refused();
        setTimeout(() => me.ws ?? go(), 300);
      }
    };
  };
  me.send = (o) =>
    me.open &&
    me.ws.send(o instanceof Uint8Array ? o : typeof o === "string" ? o : JSON.stringify(o));
  me.close = () => {
    me.closed = true;
    me.ws?.close();
  };
  setInterval(() => {
    // a machine that was frozen and thawed sees the clock jump and redials at once
    const now = Date.now(),
      jumped = now - tick > 2500;
    tick = now;
    if (me.ws && (jumped || now - me.heard > 12000)) {
      const old = me.ws;
      me.ws = null;
      me.open = false;
      try {
        old.close();
      } catch {}
      go();
    }
  }, 250).unref();
  setInterval(() => me.send('{"_tag":"Ping"}'), 4000).unref();
  go();
  return me;
}
