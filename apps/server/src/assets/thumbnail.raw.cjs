// oxlint-disable unicorn/require-post-message-target-origin -- Worker thread messages have no target origin.
const { createRequire } = require("node:module");
const { parentPort, workerData } = require("node:worker_threads");
const { inflateSync } = require("node:zlib");
const photon = createRequire(workerData.baseUrl)("@silvia-odwyer/photon-node");

// About two pixels per point in every client's tile: 160 points tall on a desktop, half the width
// of a phone or tablet.
const THUMBNAIL_PIXELS = 300_000;
const file = Buffer.from(workerData.bytes.buffer);
const isPng = file[0] === 0x89;

// EXIF data tells the orientation in one of two byte orders. 1 is upright.
const byteAfter = (tag) =>
  file.includes(tag, 0, "hex") ? file[file.indexOf(tag, "hex") + tag.length / 2] : 1;
const isTurned = byteAfter("011200030000000100") > 1 || byteAfter("1201030001000000") > 1;

/** Adds the colour profile of a PNG. Without it, a screenshot from a Mac looks pale. */
const withProfile = (jpeg) => {
  const start = isPng ? file.subarray(0, file.indexOf("IDAT")).indexOf("iCCP") : -1;
  if (start < 0) return jpeg;
  const zipped = file.subarray(file.indexOf(0, start) + 2);
  const profile = inflateSync(zipped, { maxOutputLength: 65_000 });
  // One for grey does not fit.
  if (profile.toString("latin1", 16, 20) !== "RGB ") return jpeg;
  const head = Buffer.from("\xff\xe2\0\0ICC_PROFILE\0\x01\x01", "latin1");
  head.writeUInt16BE(head.length - 2 + profile.length, 2);
  // Photon's own header has 20 bytes and comes first.
  return Buffer.concat([jpeg.subarray(0, 20), head, profile, jpeg.subarray(20)]);
};

const makeThumbnail = () => {
  // An animation would stand still, a turned photo would lie on its side, and a JPEG with a
  // profile would look pale.
  const isOdd = isPng ? file.includes("acTL") : file[0] !== 0xff || file.includes("ICC_PROFILE");
  if (isOdd || isTurned) return null;
  const image = photon.PhotonImage.new_from_byteslice(workerData.bytes);
  const [width, height] = [image.get_width(), image.get_height()];
  const scale = Math.min(1, Math.sqrt(THUMBNAIL_PIXELS / (width * height)));
  const small = photon.resize(
    image,
    Math.round(width * scale),
    Math.round(height * scale),
    photon.SamplingFilter.Triangle,
  );
  // A JPEG cannot be see-through, and below quality 75 light greys get a tint.
  const isOpaque = small.get_raw_pixels().every((value, at) => at % 4 !== 3 || value === 255);
  return isOpaque ? withProfile(small.get_bytes_jpeg(75)) : null;
};

parentPort.postMessage(makeThumbnail());
