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
  && rm -rf /var/lib/apt/lists/* \
  && curl -fsSL "$CLOUDFLARED_URL" -o "$CLOUDFLARED_PATH" \
  && echo "$CLOUDFLARED_SHA256  $CLOUDFLARED_PATH" | sha256sum -c - \
  && chmod +x "$CLOUDFLARED_PATH" \
  && mkdir -p "$T3_STATE_ROOT"
# start-t3 backs the state dir up to R2: Litestream streams the SQLite WAL, rclone copies files.
RUN curl -fsSL https://github.com/benbjohnson/litestream/releases/download/v0.5.19/litestream-0.5.19-linux-x86_64.tar.gz -o /tmp/litestream.tgz \
  && echo "35d6df14ea5462e442a56f819318a6fd305ae7d9f8a5d9b71b27662124c2ec87  /tmp/litestream.tgz" | sha256sum -c - \
  && tar -xzf /tmp/litestream.tgz -C /usr/local/bin litestream \
  && curl -fsSL https://downloads.rclone.org/v1.75.2/rclone-v1.75.2-linux-amd64.zip -o /tmp/rclone.zip \
  && echo "349ac8fba6ff65d6247043f1750cdcb518ec5d500ef91463a10d37c0ccdf3702  /tmp/rclone.zip" | sha256sum -c - \
  && unzip -j /tmp/rclone.zip '*/rclone' -d /usr/local/bin \
  && rm /tmp/litestream.tgz /tmp/rclone.zip
COPY t3.tgz /tmp/t3.tgz
# Pinned, so an image rebuild never moves a provider CLI; bump these on purpose.
RUN npm install -g /tmp/t3.tgz @anthropic-ai/claude-code@2.1.332 @openai/codex@0.174.0 \
  && rm -rf /tmp/t3.tgz /root/.npm
COPY profile.d/ /etc/profile.d/
COPY themes/ /usr/local/share/t3/themes/
COPY start-t3.sh /usr/local/bin/start-t3
RUN chmod +x /usr/local/bin/start-t3
# Daytona runs this on every boot with the sandbox's env, which names everything per sandbox.
# start-t3 seeds bundled themes, restores and backs up state, and restarts a crashed `t3`.
CMD ["start-t3"]
