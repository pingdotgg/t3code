// Signs in to a deployed gateway and calls its dashboard routes. HUB is its address; TOKEN_FILE holds the pairing code of the account to use.
import fs from "node:fs";

export const HUB = process.env.HUB;
if (!HUB || !process.env.TOKEN_FILE) throw new Error("Set HUB and TOKEN_FILE.");

let bearer;
async function signIn() {
  const response = await fetch(`${HUB}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: fs.readFileSync(process.env.TOKEN_FILE, "utf8").trim(),
    }),
  });
  if (!response.ok) throw new Error(`Sign-in failed: ${response.status}`);
  return (await response.json()).access_token;
}

export async function gateway(what, body = null) {
  bearer ??= await signIn();
  const response = await fetch(`${HUB}/fleet/${what}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${what}: ${response.status}`);
  return response.json();
}
