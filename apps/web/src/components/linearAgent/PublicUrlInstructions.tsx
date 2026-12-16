import { T, useGT, Var } from "gt-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { CopyRow } from "./linearAgentShared";

type Method = "tailscale" | "zrok" | "ngrok" | "cloudflared" | "port-forwarding";

/**
 * Tabbed copy-paste recipes for reaching this host from Linear; commands stay English. The port
 * is the server's own: this page may come from another origin (desktop, a remote browser).
 */
export function PublicUrlInstructions({ listenPort }: { readonly listenPort: number | null }) {
  const gt = useGT();
  const [method, setMethod] = useState<Method>("tailscale");
  const port = listenPort === null ? "<port>" : String(listenPort);
  const tabs: ReadonlyArray<{ readonly id: Method; readonly label: string }> = [
    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
    { id: "tailscale", label: "Tailscale Funnel" },
    { id: "zrok", label: "zrok" },
    { id: "ngrok", label: "ngrok" },
    { id: "cloudflared", label: "cloudflared" },
    { id: "port-forwarding", label: gt`Port forwarding` },
  ];
  let body: ReactNode;
  switch (method) {
    case "tailscale":
      body = (
        <>
          <p>
            <T>
              Funnel publishes this host at a stable https address under your tailnet. Enable Funnel
              for your tailnet first.
            </T>
          </p>
          <CopyRow label={gt`Command`} value={`tailscale funnel --bg ${port}`} />
          <p>
            <T>
              Use the address it prints, such as https://machine.tailnet.ts.net, as the public URL.
            </T>
          </p>
        </>
      );
      break;
    case "zrok":
      body = (
        <>
          <p>
            <T>
              A reserved share keeps its address across restarts. Reserve it once, then share it.
            </T>
          </p>
          <CopyRow
            label={gt`Reserve once`}
            value={`zrok reserve public --backend-mode proxy http://localhost:${port}`}
          />
          <CopyRow label={gt`Start sharing`} value="zrok share reserved <token>" />
          <p>
            <T>Use the reserved https address as the public URL.</T>
          </p>
        </>
      );
      break;
    case "ngrok":
      body = (
        <>
          <p>
            <T>
              A static domain keeps its address across restarts. Claim one in the ngrok dashboard
              first.
            </T>
          </p>
          <CopyRow
            label={gt`Command`}
            value={`ngrok http --url=your-name.ngrok-free.app ${port}`}
          />
          <p>
            <T>Use https://your-name.ngrok-free.app as the public URL.</T>
          </p>
        </>
      );
      break;
    case "cloudflared":
      body = (
        <>
          <p className="text-warning-foreground">
            <T>
              Quick tunnels (trycloudflare.com) are not suitable: their address changes on every
              start and would break the Linear app. Use a named tunnel on your own domain.
            </T>
          </p>
          <CopyRow label={gt`Create once`} value="cloudflared tunnel create j4code" />
          <CopyRow
            label={gt`Route a hostname`}
            value="cloudflared tunnel route dns j4code j4.example.com"
          />
          <CopyRow
            label={gt`Run`}
            value={`cloudflared tunnel run --url http://localhost:${port} j4code`}
          />
          <p>
            <T>Use https://j4.example.com as the public URL.</T>
          </p>
        </>
      );
      break;
    case "port-forwarding":
      body = (
        <p>
          <T>
            Forward a public port on your router to this machine's port{" "}
            <code className="font-mono">
              <Var>{port}</Var>
            </code>
            , and put a domain with a valid TLS certificate in front of it, for example through a
            reverse proxy. Linear only delivers webhooks to https addresses it can verify.
          </T>
        </p>
      );
      break;
  }
  return (
    <div className="space-y-2 rounded-xl border border-border/60 p-3">
      <div
        role="tablist"
        aria-label={gt`Ways to publish this host`}
        className="flex flex-wrap gap-1"
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={method === tab.id}
            className={cn(
              "rounded-md px-2 py-1 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              method === tab.id
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setMethod(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" className="space-y-2 text-xs text-muted-foreground">
        {body}
      </div>
    </div>
  );
}
