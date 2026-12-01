const orchestrationRead = "orchestration:read";
const protocol = { "x-t3-orchestration-protocol": "2" };

function pairingTarget(input) {
  let link;
  try {
    link = new URL(input.trim());
  } catch {
    throw new Error("Enter a valid T3 Code pairing link.");
  }
  const credential =
    new URLSearchParams(link.hash.slice(1)).get("token") ?? link.searchParams.get("token");
  const hasHostedDestination =
    link.protocol === "https:" &&
    link.hostname === "app.t3.codes" &&
    link.pathname === "/pair" &&
    link.searchParams.has("host");
  let destination;
  try {
    destination = hasHostedDestination ? new URL(link.searchParams.get("host")) : link;
  } catch {
    throw new Error("The pairing link has an invalid environment address.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(destination.hostname);
  if (
    !credential ||
    destination.username ||
    destination.password ||
    (destination.protocol !== "https:" && !(destination.protocol === "http:" && loopback))
  ) {
    throw new Error("Enter a T3 Code pairing link to an HTTPS or local loopback environment.");
  }
  return { origin: destination.origin, credential };
}

async function json(origin, path, options, request) {
  const response = await request(new URL(path, origin), {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(
      `T3 Code returned HTTP ${response.status}. Check the environment and its pairing permissions.`,
    );
  }
  return response.json();
}

async function pair(input, request = fetch) {
  const { origin, credential } = pairingTarget(input);
  const result = await json(
    origin,
    "/oauth/token",
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: credential,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        scope: orchestrationRead,
        client_label: "VS Code Companion",
        client_device_type: "desktop",
      }),
    },
    request,
  );
  if (result.token_type !== "Bearer" || typeof result.access_token !== "string") {
    throw new Error("T3 Code did not return a bearer session for this pairing link.");
  }
  const descriptor = await json(origin, "/.well-known/t3/environment", {}, request);
  if (typeof descriptor.environmentId !== "string") {
    throw new Error("The pairing destination did not return a T3 Code environment.");
  }
  return { origin, environmentId: descriptor.environmentId, token: result.access_token };
}

function requestOrchestration(session, path, request) {
  return json(
    session.origin,
    path,
    {
      headers: { ...protocol, Authorization: `Bearer ${session.token}` },
    },
    request,
  );
}

async function listThreads(session, request = fetch) {
  const data = await requestOrchestration(
    session,
    "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1",
    request,
  );
  const projects = new Map(data.projects.map(({ id, title }) => [id, title]));
  return data.threads.map(({ id, title, projectId, status }) => ({
    id,
    title,
    project: projects.get(projectId),
    status,
  }));
}

async function readTranscript(session, thread, request = fetch) {
  const data = await requestOrchestration(
    session,
    `/api/orchestration/threads/${encodeURIComponent(thread.id)}/transcript`,
    request,
  );
  const messages = data.items
    .map(({ item }) => item)
    .filter((item) => ["user_message", "assistant_message"].includes(item.type) && item.text)
    .map((item) => `${item.type === "user_message" ? "You" : "Assistant"}\n\n${item.text}`);
  return [data.title, ...messages].join("\n\n");
}

function threadUrl(session, thread) {
  const url = new URL(session.origin);
  url.pathname = `/${encodeURIComponent(session.environmentId)}/${encodeURIComponent(thread.id)}`;
  return url.href;
}

module.exports = { listThreads, pair, pairingTarget, readTranscript, threadUrl };
