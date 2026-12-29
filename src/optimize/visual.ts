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

/**
 * Whether a file holds an image or a video, or null when too many probes are
 * already running. A container that cannot be probed counts as visual.
 */
export async function isVisualFile(filePath: string): Promise<boolean | null> {
  try {
    const { fileTypeFromFile } = await import("file-type");
    const mime = (await fileTypeFromFile(filePath))?.mime ?? "";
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
