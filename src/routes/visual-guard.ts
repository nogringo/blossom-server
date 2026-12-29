/**
 * upload.visualAllowlist enforcement shared by the write routes: only listed
 * pubkeys may store images and videos. Other blobs are not affected.
 */

import type { Context } from "@hono/hono";
import { errorResponse } from "../middleware/errors.ts";
import { isVisualFile } from "../optimize/visual.ts";
import type { ServerRuntime } from "../runtime.ts";

/** X-Reason for an image or a video sent by a pubkey that is not on the allowlist. */
export const VISUAL_NOT_ALLOWED_REASON = "Only pubkeys on the allowlist of this server may upload images and videos";

export function mayStoreVisuals(runtime: Pick<ServerRuntime, "visualAllowlist">, pubkey: string | undefined): boolean {
  return runtime.visualAllowlist === null || runtime.visualAllowlist.has(pubkey);
}

/** Cancel any request body, then respond 403. */
export async function rejectVisual(ctx: Context): Promise<Response> {
  await ctx.req.raw.body?.cancel().catch(() => {});
  return errorResponse(ctx, 403, VISUAL_NOT_ALLOWED_REASON);
}

/** The response refusing a staged file whose content is an image or a video, or null when it is neither. The caller removes the file. */
export async function rejectVisualFile(ctx: Context, filePath: string): Promise<Response | null> {
  const visual = await isVisualFile(filePath);
  if (visual === null) return errorResponse(ctx, 503, "Server busy, try again later");
  return visual ? errorResponse(ctx, 403, VISUAL_NOT_ALLOWED_REASON) : null;
}
