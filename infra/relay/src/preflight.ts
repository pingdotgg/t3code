export const relayCors = {
  allowedMethods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["authorization", "b3", "traceparent", "content-type", "dpop"],
  exposedHeaders: ["traceparent", "www-authenticate"],
  maxAge: 86_400,
};

// These routes only cover the token and environment APIs. In particular, inbound
// hooks must never receive the relay's browser permissions.
export default {
  async fetch(request: Request, env: { API: { fetch(request: Request): Promise<Response> } }) {
    if (request.method !== "OPTIONS") return env.API.fetch(request);
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": relayCors.allowedMethods.join(", "),
        "access-control-allow-headers": relayCors.allowedHeaders.join(","),
        "access-control-expose-headers": relayCors.exposedHeaders.join(","),
        "access-control-max-age": String(relayCors.maxAge),
      },
    });
  },
};
