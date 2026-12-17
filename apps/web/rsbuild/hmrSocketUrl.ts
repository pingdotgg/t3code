// Desktop serves the dev frontend from its own protocol, which cannot carry a WebSocket, and the
// dev server may be on another machine. Browsers keep the page origin so LAN, tailnet and tunnel
// URLs all work.
export function resolveHmrSocketUrl(socketUrl: string, pageProtocol: string, devServerUrl: string) {
  if (pageProtocol === "http:" || pageProtocol === "https:") return socketUrl;
  const socket = new URL(socketUrl);
  const devServer = new URL(devServerUrl);
  socket.protocol = devServer.protocol === "https:" ? "wss:" : "ws:";
  socket.host = devServer.host;
  return socket.href;
}

export default (socketUrl: string) =>
  resolveHmrSocketUrl(socketUrl, location.protocol, import.meta.env.VITE_DEV_SERVER_URL);
