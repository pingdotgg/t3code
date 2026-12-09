import { REFRESH_DESKTOP_PLUGIN_MODULE_PATH } from "@t3tools/shared/refreshBrand";

export function makePluginModuleRoute() {
  const modules = new Map<string, ArrayBuffer>();

  return async (request: Request): Promise<Response | undefined> => {
    const { pathname } = new URL(request.url);
    if (pathname === REFRESH_DESKTOP_PLUGIN_MODULE_PATH && request.method === "POST") {
      const source = await request.arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", source));
      const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
      modules.set(digest, source);
      return new Response(`${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}/${digest}.js`, { status: 201 });
    }
    if (!pathname.startsWith(`${REFRESH_DESKTOP_PLUGIN_MODULE_PATH}/`)) return undefined;
    const source = modules.get(pathname.slice(REFRESH_DESKTOP_PLUGIN_MODULE_PATH.length + 1, -3));
    if (request.method !== "GET" || !pathname.endsWith(".js") || source === undefined) {
      return new Response(null, { status: 404 });
    }
    return new Response(source, { headers: { "content-type": "text/javascript" } });
  };
}
