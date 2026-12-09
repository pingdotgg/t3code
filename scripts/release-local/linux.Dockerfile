# Builds the linux-arm64 server archive for scripts/release-local/release.sh.
# Ubuntu 24.04 matches the GitHub runner the CI release used, so the archive needs the same glibc.
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      build-essential python3 git curl ca-certificates patchelf jq unzip xz-utils \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
RUN curl -fsSL https://vite.plus | bash
ENV PATH=/root/.cargo/bin:/root/.local/share/vite-plus/bin:$PATH
WORKDIR /work
