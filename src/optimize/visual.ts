/**
 * Tells images and videos from other blobs, by declared MIME type and by content.
 *
 * The declared type cannot be trusted alone: browsers display an image or a
 * video served as application/octet-stream.
 */

import { ProcessingGate } from "./limits.ts";
import { hasVideoStream } from "./process.ts";

const visualProbeGate = new ProcessingGate(2);

/** Containers whose signature does not tell whether they hold video: voice messages are often audio-only MP4 or WebM. */
const AMBIGUOUS_CONTAINER_RE = /^(video\/|audio\/(mp4|x-m4a|ogg)|application\/(mp4|ogg))/;

export function isVisualMime(mimeType: string | null): boolean {
  return /^\s*(image|video)\//i.test(mimeType ?? "");
}

async function readStart(filePath: string): Promise<Uint8Array<ArrayBuffer>> {
  using file = await Deno.open(filePath);
  const start = new Uint8Array(512);
  return start.subarray(0, await file.read(start) ?? 0);
}

/** Decoders ignore the reserved fields, so only the size of the DIB header tells: BITMAPV5HEADER, the largest, has 124 bytes. */
function hasBmpHeader(start: Uint8Array<ArrayBuffer>): boolean {
  return start.length >= 18 && new DataView(start.buffer).getUint32(14, true) <= 124;
}

/** Looks for three packets, plain or with the 4-byte Blu-ray prefix: a video needs two for its tables and one for its data. */
function hasTransportPackets(start: Uint8Array): boolean {
  return [[0, 188], [4, 192]].some(([offset, size]) => [0, 1, 2].every((packet) => start[offset + packet * size] === 0x47));
}

/**
 * Whether a file holds an image or a video, or null when too many probes are
 * already running. A container that cannot be probed counts as visual.
 */
export async function isVisualFile(filePath: string): Promise<boolean | null> {
  try {
    const { fileTypeFromFile } = await import("file-type");
    const mime = (await fileTypeFromFile(filePath))?.mime ?? "";
    // file-type names these two from 2 bytes, which encrypted blobs often match by chance.
    if (mime === "image/bmp") return hasBmpHeader(await readStart(filePath));
    if (mime === "video/mp2t" && !hasTransportPackets(await readStart(filePath))) return false;

    if (mime.startsWith("image/")) return true;
    if (!AMBIGUOUS_CONTAINER_RE.test(mime)) return false;

    const release = visualProbeGate.tryAcquire();
    if (!release) return null;
    try {
      return await hasVideoStream(filePath);
    } finally {
      release();
    }
  } catch {
    return true;
  }
}
