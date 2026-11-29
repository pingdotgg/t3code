#!/usr/bin/env bash
# Installs or updates the voice server for the current Linux user as the systemd user service
# t3-voice. Rerun it for an update: config, vocabulary and queued jobs are kept, whisper.cpp and
# the models are only fetched when missing, and the restart waits while someone is recording.
#
#   tools/voice-server/scripts/install.sh [--now]
#
# --now restarts without waiting for a recording in progress to end.
set -euo pipefail

WHISPER_VERSION="v1.9.6"
# Bump when the build itself changes, so installed hosts rebuild on their next update.
WHISPER_BUILD="$WHISPER_VERSION static"
MODEL_NAME="ggml-large-v3-turbo-q5_0.bin"
MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL_NAME}"
VAD_NAME="ggml-silero-v6.2.0.bin"
VAD_URL="https://huggingface.co/ggml-org/whisper-vad/resolve/main/${VAD_NAME}"
PORT=4791
UNIT="t3-voice.service"
# Upper bound for --now-less updates: a dictation rarely runs longer than this.
WAIT_FOR_RECORDING_SECONDS=900

now=false
[[ "${1:-}" == "--now" ]] && now=true

source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
home_dir="${T3_VOICE_HOME:-$HOME/.t3-voice}"
app="$home_dir/app"
config="$home_dir/config.json"
whisper_dir="$home_dir/whisper.cpp"
models="$home_dir/models"
[[ -f "$HOME/fleet/tools/env.sh" ]] && source "$HOME/fleet/tools/env.sh"

say() { printf 't3-voice: %s\n' "$*"; }
fail() { printf 't3-voice: %s\n' "$*" >&2; exit 1; }

# Node 24 runs the TypeScript directly; the fleet toolbox keeps one next to the default node.
node_bin=""
for candidate in "$HOME/fleet/tools/node24/bin/node" "$(command -v node || true)"; do
  if [[ -x "$candidate" ]] && "$candidate" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
    node_bin="$candidate"
    break
  fi
done
[[ -n "$node_bin" ]] || fail "needs Node 24 or newer"
ffmpeg_bin="$(command -v ffmpeg || true)"
[[ -n "$ffmpeg_bin" ]] || fail "needs ffmpeg on PATH (fleet toolbox: ~/fleet/tools/ffmpeg)"
# Captured first: grep -q would close the pipe early, and pipefail counts ffmpeg's SIGPIPE.
encoders="$("$ffmpeg_bin" -hide_banner -encoders 2>/dev/null)"
[[ "$encoders" == *libopus* ]] || fail "ffmpeg lacks libopus, which the cloud engine sends"

mkdir -p "$home_dir" "$models"

# An NVIDIA GPU gets a GPU build: CUDA with the toolkit, else Vulkan, whose build needs only
# the headers and glslc (the driver brings the Vulkan runtime). Every other host builds for its
# CPU; that build runs at a lower priority (whisperServer.ts), since it takes every core it gets.
# Only a host with such a GPU runs whisper for transcripts and the live preview; every other host
# is cloud only (Nils, t3code#175: pop-os and debian-nils are too weak), so it needs whisper.cpp
# just for the Silero speech gate and never downloads the transcription model.
gpu_flags=()
has_gpu=false
if command -v nvidia-smi >/dev/null && nvidia-smi -L >/dev/null 2>&1; then
  has_gpu=true
  nvcc_bin="$(command -v nvcc || true)"
  [[ -z "$nvcc_bin" && -x /usr/local/cuda/bin/nvcc ]] && nvcc_bin=/usr/local/cuda/bin/nvcc
  if [[ -n "$nvcc_bin" ]]; then
    gpu_flags=(-DGGML_CUDA=ON "-DCMAKE_CUDA_COMPILER=$nvcc_bin")
    WHISPER_BUILD="$WHISPER_BUILD cuda"
  elif command -v glslc >/dev/null && [[ -f /usr/include/vulkan/vulkan.h ]]; then
    gpu_flags=(-DGGML_VULKAN=ON)
    WHISPER_BUILD="$WHISPER_BUILD vulkan"
  else
    say "found an NVIDIA GPU but neither the CUDA toolkit (nvcc) nor Vulkan headers and glslc: building for the CPU; run 'sudo apt install libvulkan-dev glslc' and rerun for the GPU"
  fi
fi

build_whisper() {
  local cmake
  if command -v cmake >/dev/null; then
    cmake=(cmake)
  elif command -v uv >/dev/null; then
    cmake=(uv tool run --from cmake cmake)
  else
    fail "needs cmake (or uv to fetch it)"
  fi
  say "building whisper.cpp $WHISPER_BUILD (a few minutes, longer for a GPU)"
  rm -rf "$whisper_dir.tmp"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$WHISPER_VERSION" https://github.com/ggml-org/whisper.cpp "$whisper_dir.tmp"
  "${cmake[@]}" -S "$whisper_dir.tmp" -B "$whisper_dir.tmp/build" -DCMAKE_BUILD_TYPE=Release \
    -DGGML_NATIVE=ON -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON \
    "${gpu_flags[@]}" >/dev/null
  # Half the cores: the host keeps serving sessions while this builds.
  "${cmake[@]}" --build "$whisper_dir.tmp/build" --config Release -j "$(( ($(nproc) + 1) / 2 ))" \
    --target whisper-cli whisper-server whisper-vad-speech-segments >/dev/null
  printf '%s\n' "$WHISPER_BUILD" > "$whisper_dir.tmp/VERSION"
  rm -rf "$whisper_dir"
  mv "$whisper_dir.tmp" "$whisper_dir"
  # Static on purpose: shared libraries would carry the .tmp path as their RUNPATH.
  local usage
  usage="$("$whisper_dir/build/bin/whisper-cli" --help 2>&1 || true)"
  [[ "$usage" == *usage* ]] || fail "whisper-cli does not run after the build: ${usage:0:300}"
}

if [[ "$(cat "$whisper_dir/VERSION" 2>/dev/null || true)" != "$WHISPER_BUILD" ]]; then
  build_whisper
fi

download() {
  local url="$1" target="$2"
  [[ -s "$target" ]] && return
  say "downloading $(basename "$target")"
  curl -fsSL --retry 3 -o "$target.part" "$url"
  mv "$target.part" "$target"
}
if $has_gpu; then download "$MODEL_URL" "$models/$MODEL_NAME"; fi
download "$VAD_URL" "$models/$VAD_NAME"

if [[ ! -f "$config" ]]; then
  bin="$whisper_dir/build/bin"
  # CPU threads for whisper: all but one core, so the host stays responsive.
  threads="$(( $(nproc) > 1 ? $(nproc) - 1 : 1 ))"
  "$node_bin" -e '
    const [config, port, bin, cwd, model, vad, ffmpeg, t3, threads] = process.argv.slice(1);
    require("node:fs").writeFileSync(config, JSON.stringify({
      port: Number(port),
      whisperCli: `${bin}/whisper-cli`,
      whisperCwd: cwd,
      whisperArgs: ["-bs", "5", "-t", threads],
      model,
      vadModel: vad,
      ffmpeg,
      t3Command: t3,
      engines: ["cloud", "local"],
    }, null, 2) + "\n");
  ' "$config" "$PORT" "$bin" "$whisper_dir" "$models/$MODEL_NAME" "$models/$VAD_NAME" "$ffmpeg_bin" \
    "$HOME/.local/bin/t3" "$threads"
  say "wrote $config"
fi

# Also on an existing config, so every update keeps a weak host off whisper.
if ! $has_gpu; then
  "$node_bin" -e '
    const fs = require("node:fs");
    const [path] = process.argv.slice(1);
    const config = JSON.parse(fs.readFileSync(path, "utf8"));
    if (JSON.stringify(config.engines) === JSON.stringify(["cloud"])) process.exit(0);
    config.engines = ["cloud"];
    fs.writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
    console.log("t3-voice: no NVIDIA GPU, so this host is cloud only (engines: cloud)");
  ' "$config"
fi

# A recording in progress streams into live/; restarting would cut its preview.
if ! $now && systemctl --user is-active --quiet "$UNIT"; then
  waited=0
  while [[ -n "$(ls -A "$home_dir/live" 2>/dev/null)" ]]; do
    (( waited >= WAIT_FOR_RECORDING_SECONDS )) && fail "someone is still recording; rerun later or pass --now"
    (( waited == 0 )) && say "waiting for a recording in progress to end"
    sleep 5
    waited=$(( waited + 5 ))
  done
fi

rm -rf "$app.new"
mkdir -p "$app.new"
cp -r "$source_dir/src" "$source_dir/package.json" "$app.new/"
rm -rf "$app.old"
[[ -d "$app" ]] && mv "$app" "$app.old"
mv "$app.new" "$app"
rm -rf "$app.old"

if [[ ! -f "$home_dir/vocabulary.json" ]]; then
  cp "$source_dir/vocabulary.example.json" "$home_dir/vocabulary.json"
fi

unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$unit_dir"
cat > "$unit_dir/$UNIT" <<EOF
[Unit]
Description=T3 voice transcription (tools/voice-server)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$app
Environment=PATH=$(dirname "$node_bin"):$(dirname "$ffmpeg_bin"):/usr/local/bin:/usr/bin:/bin
ExecStart=$node_bin $app/src/main.ts
Restart=always
RestartSec=10
# whisper inherits this: a recording must not wait behind builds running on the same host.
CPUWeight=500
IOWeight=500
StandardOutput=append:$home_dir/service.log
StandardError=append:$home_dir/service.log

[Install]
WantedBy=default.target
EOF
touch "$home_dir/service.log"
log_lines_before="$(wc -l < "$home_dir/service.log")"
systemctl --user daemon-reload
systemctl --user enable --quiet "$UNIT"
systemctl --user restart "$UNIT"

for _ in $(seq 1 30); do
  if tail -n "+$(( log_lines_before + 1 ))" "$home_dir/service.log" 2>/dev/null | grep -q "listening on 127.0.0.1:"; then break; fi
  sleep 1
done
systemctl --user is-active --quiet "$UNIT" || fail "service did not start; see $home_dir/service.log"
say "running: $(tail -n "+$(( log_lines_before + 1 ))" "$home_dir/service.log" | grep -o 'engines: .*' | tail -1)"
say "phones reach it through this host's T3 server (the fork's /api/voice proxy)."
