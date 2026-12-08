# The Plana sandbox image. The stack passes the build args; scripts/pack-sandbox-t3.ts packs
# t3.tgz. No managed policy file ships here: one would override the policy API the sandbox env
# names.
FROM node:22-trixie-slim
ARG CLOUDFLARED_URL
ARG CLOUDFLARED_SHA256
ARG CLOUDFLARED_PATH
ARG T3_STATE_ROOT
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl file git jq less procps \
    python3 ripgrep sudo tmux tzdata unzip wget xz-utils zip \
  && curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg \
    -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
  && curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.tailscale-keyring.list \
    -o /etc/apt/sources.list.d/tailscale.list \
  && apt-get update && apt-get install -y --no-install-recommends tailscale \
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL "$CLOUDFLARED_URL" -o "$CLOUDFLARED_PATH" \
  && echo "$CLOUDFLARED_SHA256  $CLOUDFLARED_PATH" | sha256sum -c - \
  && chmod +x "$CLOUDFLARED_PATH" \
  && mkdir -p "$T3_STATE_ROOT"
COPY t3.tgz /tmp/t3.tgz
RUN npm install -g /tmp/t3.tgz @anthropic-ai/claude-code @openai/codex \
  && rm -rf /tmp/t3.tgz /root/.npm
COPY profile.d/ /etc/profile.d/
# Daytona runs this on every boot with the sandbox's env, which names everything per sandbox.
CMD ["t3"]
