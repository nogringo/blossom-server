import type { Context } from "@hono/hono";
import { HTTPException } from "@hono/hono/http-exception";
import { BYTE_LIMIT_ERROR, byteCapGuard } from "./streams.ts";

export const MAX_JSON_BODY_BYTES = 64 * 1024;

/**
 * Parses a JSON request body. Throws an HTTPException 413, cancelling the body, when it exceeds
 * MAX_JSON_BODY_BYTES, and lets any other read or parse error through.
 */
export async function readJsonBody(ctx: Context): Promise<unknown> {
  const body = ctx.req.raw.body;
  const tooLarge = () => new HTTPException(413, { message: `Request body exceeds the maximum allowed size of ${MAX_JSON_BODY_BYTES} bytes` });

  if (Number(ctx.req.header("content-length")) > MAX_JSON_BODY_BYTES) {
    await body?.cancel().catch(() => {});
    throw tooLarge();
  }
  try {
    return await new Response(body?.pipeThrough(byteCapGuard(MAX_JSON_BODY_BYTES))).json();
  } catch (err) {
    if (err instanceof Error && err.message.includes(BYTE_LIMIT_ERROR)) throw tooLarge();
    throw err;
  }
}
