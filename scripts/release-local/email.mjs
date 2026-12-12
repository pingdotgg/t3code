// Emails a release's changelog to every S3 Connect account (the relay's Clerk users) through
// Cloudflare Email Sending: node email.mjs <changelog.txt> [--dry-run]
// Env: CLERK_SECRET_KEY, CLOUDFLARE_EMAIL_TOKEN. The repo is public, so never log addresses.
import * as NodeFS from "node:fs";

const ACCOUNT = "b5aee1c353221df69792dd8e28af2b1e";
const FROM = { address: "releases@mail.bpafreereceipts.com", name: "S3 Code" };
const DOWNLOAD = "https://downloads.bpafreereceipts.com/desktop/slop3-latest-arm64.dmg";

const [file, flag] = process.argv.slice(2);
const dryRun = flag === "--dry-run";
const changelog = NodeFS.readFileSync(file, "utf8").trim();
const [subject] = changelog.split("\n");
if (!subject?.startsWith("S3 Code ")) throw new Error(`${file} is not an S3 changelog`);

async function request(url, token, init) {
  const res = await fetch(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  const body = await res.json().catch(() => undefined);
  if (!res.ok)
    throw new Error(
      `${init?.method ?? "GET"} ${new URL(url).pathname}: ${res.status} ${JSON.stringify(body?.errors ?? body)}`,
    );
  return body;
}

const recipients = new Set();
for (let offset = 0; ; offset += 100) {
  const users = await request(
    `https://api.clerk.com/v1/users?limit=100&offset=${offset}`,
    process.env.CLERK_SECRET_KEY,
  );
  for (const user of users) {
    if (user.banned || user.locked) continue;
    const primary = user.email_addresses.find(
      (email) => email.id === user.primary_email_address_id,
    );
    if (primary?.verification?.status === "verified") recipients.add(primary.email_address);
  }
  if (users.length < 100) break;
}

const text = `${changelog}\n\nDesktop: ${DOWNLOAD}\nThe desktop app, servers and TestFlight update themselves.\n\nYou get this because you have an S3 Connect account.\n`;
console.log(`${subject}: ${recipients.size} S3 Connect recipients${dryRun ? " (dry run)" : ""}`);
if (dryRun) {
  console.log(text);
  process.exit(0);
}

// One message per person keeps addresses private; Cloudflare rejects a whole send on one bad address.
let failed = 0;
for (const to of recipients) {
  try {
    const { result } = await request(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/email/sending/send`,
      process.env.CLOUDFLARE_EMAIL_TOKEN,
      { method: "POST", body: JSON.stringify({ from: FROM, to, subject, text }) },
    );
    if (result.permanent_bounces.length || result.suppressed_recipients.length) failed++;
  } catch (error) {
    failed++;
    console.error(String(error.message).replaceAll(to, "<recipient>"));
  }
}
console.log(`Sent to ${recipients.size - failed} of ${recipients.size}.`);
if (failed) process.exit(1);
