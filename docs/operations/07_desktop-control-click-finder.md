# Tandem's click finder

Tandem (desktop control) can click by description (`click "the Send button"`) when The Hub knows a click
finder: [Holo-3.1](https://huggingface.co/Hcompany/Holo-3.1-35B-A3B) from H Company, served on an
Apple silicon Mac. Truly Free hosts one on an AI cluster Mac reachable over the tailnet. This page
sets one up and gives people access. How The Hub uses it:
[19_desktop-control.md](../internals/19_desktop-control.md).

## Shape

Two launchd daemons on the host:

- **The model**: mlx-vlm's OpenAI-style server on loopback, with prefix caching, so a screenshot it
  has read once answers later questions about it quickly.
- **The front door**: [`native/desktop-control/click-finder/server.py`](../../native/desktop-control/click-finder/server.py),
  standard-library Python, on the tailnet address. It checks a bearer token per person, runs one
  request at a time, and drops read-ahead requests with 429 while the model is busy instead of
  queueing them. It also holds the screen tiles Macs stream while their mic is on.

## Listening stream

A Mac whose **Listening screen stream** setting is 1 or 2 fps (2 fps by default when a click
finder URL is configured) sends the changed tiles of its active display to the front door while
the pill's mic is on, and asks about them by id instead of uploading them again. A display is
one tile, because a click's first look needs all of it. Only an ultrawide shrunk 2.5 times or more
(such as 5120×1440) is cut into two side by side, which serve the second look.

What the host holds, which is what to tell anyone who turns it on:

- Frames are sent only while the mic is on, and only of the active display.
- The front door keeps at most 10 per person and machine, in memory only. They are erased when the
  mic goes off, or after 30 seconds without an upload.
- They are never written to disk or logged, no one views them, and nothing is trained on them.
  The model reads the ones a click asks about, and its prefix cache is in memory too
  (`APC_DISK_ENABLED=0`).

`PUT /v1/frames` takes the JPEG as the body, described by `X-Machine-Id`, `X-Display-Id`,
`X-Tile-Id`, `X-Frame-Id`, `X-Tile-Rect`, `X-Frame-Width`, `X-Frame-Height` and `X-Captured-At`;
`DELETE /v1/frames` with `X-Machine-Id` erases them. Set `HOLO_MAX_FPS` to ask Macs for fewer
uploads per tile.

## Set up a host

Needs an Apple silicon Mac with about 25 GB of free GPU memory for the 35B model. The 4B model
(`mlx-community/Holo-3.1-4B-4bit`) fits in about 4 GB and hit as many targets on our own screens
(21 of 30 against 19), though H Company's published scores favour the 35B.

1. Make a folder, such as `/opt/holo-grounding`, owned by the account that will run the daemons,
   with `venv/` (Python 3.13: `python3 -m venv venv && venv/bin/pip install mlx-vlm==0.8.5`),
   `hf/` and `logs/`.
2. Download the model into `hf/` with huggingface_hub's CLI, which mlx-vlm installs:
   `HF_HUB_CACHE=hf venv/bin/hf download mlx-community/Holo-3.1-35B-A3B-4bit`.
3. Copy `server.py` in, and create `tokens` (mode 600) with one `name token` line per person,
   such as `alex 3f9c…` from `openssl rand -hex 24`.
4. Install two LaunchDaemons (`KeepAlive`, `RunAtLoad`, `UserName` set to that account):
   - the model: `venv/bin/python -m mlx_vlm.server --host 127.0.0.1 --port 8092 --model mlx-community/Holo-3.1-35B-A3B-4bit`,
     with `HF_HUB_CACHE=<folder>/hf`, `HF_HUB_OFFLINE=1`, `APC_ENABLED=1`, `APC_DISK_ENABLED=0`,
     `APC_CHECKPOINT_INTERVAL_TOKENS=256` and `APC_EXACT_CACHE_ENTRIES=4`. Holo's hybrid layers
     need the checkpoints, or the first click after a read-ahead misses the cache.
   - the front door: `venv/bin/python server.py`, with `HOLO_HOST` (the host's tailnet address),
     `HOLO_PORT=8091`, `HOLO_TOKENS_FILE=<folder>/tokens` and `HOLO_BACKEND=http://127.0.0.1:8092`.
     `HOLO_KEEPALIVE_SEC` (default 300, 0 for off) pings an idle model so macOS keeps it in memory.
5. Check it: `curl http://<host>:8091/health` answers without a token.

## Give someone access

1. Add a line for them to `tokens`; the front door rereads it on every request. Delete the line to
   revoke them.
2. Let them reach port 8091 over the tailnet. Grant a named group, not every member: contractors
   are tailnet members too.
3. In The Hub, Settings → Tandem: **Click finder URL** `http://<host>:8091`, and their
   token as **Click finder key** (kept in The Hub's secret store).

## Expect

One request at a time across everyone; others wait their turn. On the cluster Mac a first look at
a screenshot takes about 1.1 s and later clicks on it about 0.4 s. When the click finder can't be
reached, description clicks fail with a reason and agents can still click by pixels.
