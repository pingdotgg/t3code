(({ frameRate, glideMs, maxBytes }) => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  const chunks = [];
  let recorder = null;
  let started = null;
  let startedAtMs = null;
  let stopped = null;
  let sizeBytes = 0;
  let tooLarge = false;
  let frame = null;
  let cursor = null;
  let ring = null;
  const AGENT_CURSOR_PATH = new Path2D(
    "M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z",
  );
  let ringTimer = null;
  let idleTimer = null;
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  const cursorAt = (now) => {
    const t = Math.min(1, Math.max(0, (now - cursor.at) / glideMs));
    const eased = 1 - (1 - t) ** 3;
    return {
      x: cursor.fromX + (cursor.x - cursor.fromX) * eased,
      y: cursor.fromY + (cursor.y - cursor.fromY) * eased,
    };
  };
  const paint = () => {
    if (!frame) return;
    const now = performance.now();
    const fit = Math.min(canvas.width / frame.width, canvas.height / frame.height);
    const width = frame.width * fit;
    const height = frame.height * fit;
    offsetX = (canvas.width - width) / 2;
    offsetY = (canvas.height - height) / 2;
    if (width < canvas.width || height < canvas.height) {
      context.fillStyle = "#000";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(frame, offsetX, offsetY, width, height);
    scale = (width / frame.width) * frame.cssScale;
    if (ring) {
      const age = (now - ring.at) / 400;
      if (age >= 0 && age < 1) {
        context.beginPath();
        context.arc(
          offsetX + ring.x * scale,
          offsetY + ring.y * scale,
          (8 + 18 * age) * scale,
          0,
          Math.PI * 2,
        );
        context.strokeStyle = "rgba(59,130,246," + 0.9 * (1 - age) + ")";
        context.lineWidth = 3 * scale;
        context.stroke();
      }
    }
    if (cursor) {
      // The agent cursor (lucide MousePointer2, as in the live panel), never the human arrow.
      const s = (20 / 24) * scale;
      const point = cursorAt(now);
      context.save();
      context.translate(
        offsetX + point.x * scale - 2 * scale,
        offsetY + point.y * scale - 2 * scale,
      );
      context.scale(s, s);
      context.lineWidth = 2;
      context.lineJoin = "round";
      context.lineCap = "round";
      context.fillStyle = "#fff";
      context.strokeStyle = "#2563eb";
      context.shadowColor = "rgba(0,0,0,0.25)";
      context.shadowBlur = 2;
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- This fills a canvas path.
      context.fill(AGENT_CURSOR_PATH);
      context.shadowColor = "transparent";
      context.stroke(AGENT_CURSOR_PATH);
      context.restore();
    }
  };
  window.__t3Recorder = {
    async frame(base64, cssWidth) {
      if (tooLarge) return false;
      // A per-character atob copy costs ~30 ms on a 3200x1800 frame and throttles recordings.
      const bytes = Uint8Array.fromBase64(base64);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      if (tooLarge) {
        bitmap.close();
        return false;
      }
      if (!recorder) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const mimeType = [
          "video/mp4;codecs=avc1.640033",
          "video/webm;codecs=vp9",
          "video/webm",
        ].find((type) => MediaRecorder.isTypeSupported(type));
        const bitsPerSecond = Math.min(
          50e6,
          Math.max(2.5e6, bitmap.width * bitmap.height * frameRate * 0.05),
        );
        recorder = new MediaRecorder(canvas.captureStream(frameRate), {
          mimeType,
          videoBitsPerSecond: bitsPerSecond,
        });
        started = new Promise((resolve, reject) => {
          recorder.onstart = () => {
            startedAtMs = performance.now();
            resolve();
          };
          recorder.onerror = (event) => reject(event.error);
        });
        stopped = new Promise((resolve) => {
          recorder.onstop = resolve;
        });
        recorder.ondataavailable = (event) => {
          if (tooLarge || event.data.size === 0) return;
          if (sizeBytes + event.data.size > maxBytes) {
            // Keep the chunks under the attachment limit; a prefix of the stream still plays.
            tooLarge = true;
            clearInterval(ringTimer);
            clearInterval(idleTimer);
            frame?.close();
            frame = null;
            if (recorder.state !== "inactive") recorder.stop();
            for (const track of recorder.stream.getTracks()) track.stop();
            return;
          }
          sizeBytes += event.data.size;
          chunks.push(event.data);
        };
        recorder.start(1000);
        // captureStream only emits on a paint; repainting an idle frame lets the encoder sharpen it.
        idleTimer = setInterval(paint, 1000 / frameRate);
      }
      // Frame px per page CSS px, before fitting into the canvas.
      bitmap.cssScale = bitmap.width / cssWidth;
      frame?.close();
      frame = bitmap;
      paint();
      await started;
      return true;
    },
    cursor(x, y, click) {
      if (tooLarge) return;
      const now = performance.now();
      // The idle repaint animates the glide; a retarget eases on from wherever the cursor is.
      const from = cursor ? cursorAt(now) : { x, y };
      if (!cursor || cursor.x !== x || cursor.y !== y)
        cursor = { fromX: from.x, fromY: from.y, x, y, at: now };
      if (click) {
        ring = { x, y, at: Math.max(now, cursor.at + glideMs) };
        clearInterval(ringTimer);
        ringTimer = setInterval(() => {
          paint();
          if (performance.now() - ring.at > 400) {
            ring = null;
            clearInterval(ringTimer);
            paint();
          }
        }, 33);
      }
      paint();
    },
    elapsedMs() {
      return startedAtMs === null ? 0 : Math.max(0, Math.round(performance.now() - startedAtMs));
    },
    async stop() {
      if (!recorder)
        return { mimeType: null, count: 0, bytes: 0, durationMs: 0, width: 0, height: 0 };
      if (recorder.state !== "inactive") {
        // Consume the cached frame, then wait for the final paint to reach the
        // capture stream. Animation ticks alone can stop before it is delivered.
        const video = document.createElement("video");
        video.muted = true;
        video.srcObject = recorder.stream;
        const nextFrame = () =>
          Promise.race([
            new Promise((resolve) => video.requestVideoFrameCallback(resolve)),
            stopped,
          ]);
        const initial = nextFrame();
        void video.play().catch(() => {});
        await initial;
        if (recorder.state !== "inactive") {
          const delivered = nextFrame();
          recorder.stream.getVideoTracks()[0].requestFrame();
          paint();
          await delivered;
        }
        video.pause();
        video.srcObject = null;
        if (recorder.state !== "inactive") recorder.stop();
      }
      clearInterval(idleTimer);
      await stopped;
      const durationMs =
        startedAtMs === null ? 0 : Math.max(0, Math.round(performance.now() - startedAtMs));
      return {
        mimeType: recorder.mimeType,
        count: chunks.length,
        bytes: sizeBytes,
        durationMs,
        width: canvas.width,
        height: canvas.height,
      };
    },
    async chunk(index) {
      const bytes = new Uint8Array(await chunks[index].arrayBuffer());
      if (typeof bytes.toBase64 === "function") return bytes.toBase64();
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return btoa(binary);
    },
    download() {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType }));
      link.download = "recording";
      link.click();
    },
  };
})(__options__);
