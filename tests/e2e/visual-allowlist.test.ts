/**
 * E2E: upload.visualAllowlist. Only listed pubkeys may store images and videos,
 * through PUT /upload, PUT /mirror and PUT /media; other blobs stay open to everyone.
 */

import type { Hono } from "@hono/hono";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { encodeBase64Url } from "@std/encoding/base64url";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import sharp from "sharp";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import type { BlossomVariables } from "../../src/middleware/auth.ts";
import { VISUAL_NOT_ALLOWED_REASON } from "../../src/routes/visual-guard.ts";
import { createServerRuntime, stopServerRuntime } from "../../src/runtime.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";
import { initPool } from "../../src/workers/pool.ts";

const listedSk = generateSecretKey();
const strangerSk = generateSecretKey();
const ADMIN_PASSWORD = "visual-allowlist-password";

async function sha256Hex(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return encodeHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

function auth(sk: Uint8Array, hash: string, verb = "upload"): string {
  const now = Math.floor(Date.now() / 1000);
  const tags = [["t", verb], ["expiration", String(now + 600)], ["x", hash]];
  const event = finalizeEvent({ kind: 24242, created_at: now, tags, content: "" }, sk);
  return `Nostr ${encodeBase64Url(new TextEncoder().encode(JSON.stringify(event)))}`;
}

async function png(background: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer());
}

Deno.test({
  name: "visual allowlist",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_visual_" });
    const dbPath = join(tmpDir, "test.db");
    const db = await initDb({ path: dbPath });
    const storage = new LocalStorage(join(tmpDir, "blobs"));
    await storage.setup();
    const pool = initPool(1, 4, 500, db, { path: dbPath });
    const config = ConfigSchema.parse({
      publicDomain: "localhost",
      dashboard: { enabled: true, password: ADMIN_PASSWORD },
      storage: { rules: [{ type: "*", expiration: "1 month" }] },
      upload: { visualAllowlist: { url: "https://example.org/pubkeys.txt" } },
      media: { enabled: true, requirePubkeyInRule: false, tmpDir: join(tmpDir, "media-tmp") },
    });
    const runtime = await createServerRuntime(db, storage, config, {
      visualAllowlistFetch: () => Promise.resolve(new Response(`${getPublicKey(listedSk)}\n`)),
    });
    const app: Hono<{ Variables: BlossomVariables }> = await buildApp(db, storage, config, { runtime });
    const request = async (path: string, init: RequestInit = {}) => await app.fetch(new Request(`http://localhost${path}`, init));

    const put = async (path: "/upload" | "/media", sk: Uint8Array, bytes: Uint8Array<ArrayBuffer>, type: string) => {
      const hash = await sha256Hex(bytes);
      const headers = { "Content-Type": type, "Content-Length": String(bytes.length), Authorization: auth(sk, hash, path.slice(1)) };
      return await request(path, { method: "PUT", headers, body: bytes });
    };
    const head = async (path: "/upload" | "/media", sk: Uint8Array, type: string) => {
      const headers = { "X-Content-Type": type, "X-Content-Length": "10", Authorization: auth(sk, "0".repeat(64), path.slice(1)) };
      return await request(path, { method: "HEAD", headers });
    };
    const mirror = async (sk: Uint8Array, bytes: Uint8Array<ArrayBuffer>, type: string) => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = () => Promise.resolve(new Response(bytes, { headers: { "Content-Type": type } }));
      try {
        const headers = { "Content-Type": "application/json", Authorization: auth(sk, await sha256Hex(bytes)) };
        return await request("/mirror", { method: "PUT", headers, body: JSON.stringify({ url: "https://1.1.1.1/blob" }) });
      } finally {
        globalThis.fetch = originalFetch;
      }
    };
    const owners = async (bytes: Uint8Array<ArrayBuffer>) =>
      (await db.execute({ sql: "SELECT pubkey FROM owners WHERE blob = ?", args: [await sha256Hex(bytes)] })).rows.map((row) => row.pubkey);
    const refused = async (res: Response, bytes?: Uint8Array<ArrayBuffer>) => {
      assertEquals([res.status, res.headers.get("X-Reason")], [403, VISUAL_NOT_ALLOWED_REASON]);
      await res.body?.cancel();
      if (bytes) assertEquals(await owners(bytes), []);
      assertEquals([...Deno.readDirSync(storage.tmpDir)], []);
    };

    try {
      await t.step("nobody stores an image before the list is read", async () => {
        await refused(await put("/upload", listedSk, await png("white"), "image/png"));
      });

      await runtime.visualAllowlist!.refresh();

      await t.step("a stranger stores other blobs", async () => {
        const text = new TextEncoder().encode("hello");
        assertEquals((await put("/upload", strangerSk, text, "text/plain")).status, 201);
        assertEquals((await put("/upload", strangerSk, crypto.getRandomValues(new Uint8Array(500)), "application/octet-stream")).status, 201);
        assertEquals((await mirror(strangerSk, new TextEncoder().encode("mirrored"), "text/plain")).status, 200);
        assertEquals((await head("/upload", strangerSk, "application/octet-stream")).status, 200);
      });

      await t.step("a stranger stores no image, whatever its declared type", async () => {
        const image = await png("red");
        for (const type of ["image/png", "IMAGE/PNG", "application/octet-stream", "text/plain", "audio/webm"]) {
          await refused(await put("/upload", strangerSk, image, type), image);
          await refused(await mirror(strangerSk, image, type), image);
        }
        await refused(await put("/media", strangerSk, image, "image/png"), image);
        await refused(await head("/upload", strangerSk, "image/png"));
        await refused(await head("/upload", strangerSk, "video/mp4"));
        await refused(await head("/media", strangerSk, "image/png"));
      });

      await t.step("a listed pubkey stores images through every endpoint", async () => {
        assertEquals((await head("/upload", listedSk, "image/png")).status, 200);
        assertEquals((await head("/media", listedSk, "image/png")).status, 200);
        assertEquals((await put("/upload", listedSk, await png("green"), "image/png")).status, 201);
        assertEquals((await mirror(listedSk, await png("blue"), "image/png")).status, 200);
        assertEquals((await put("/media", listedSk, await png("black"), "image/png")).status, 201);
      });

      await t.step("a stranger does not become an owner of a stored image", async () => {
        const image = await png("green");
        await refused(await put("/upload", strangerSk, image, "application/octet-stream"));
        assertEquals(await owners(image), [getPublicKey(listedSk)]);
      });

      await t.step("the admin rule preview and the landing page tell about the allowlist", async () => {
        const probes = [
          { mimeType: "image/png", pubkey: getPublicKey(strangerSk) },
          { mimeType: "image/png", pubkey: getPublicKey(listedSk) },
          { mimeType: "text/plain" },
        ];
        const preview = await request("/admin/api/rules/preview", {
          method: "POST",
          headers: { Authorization: `Basic ${btoa(`admin:${ADMIN_PASSWORD}`)}`, Origin: "http://localhost", "Content-Type": "application/json" },
          body: JSON.stringify({ probes }),
        });
        assertEquals((await preview.json()).probes.map((probe: { status: number }) => probe.status), [403, 200, 200]);
        assertStringIncludes(await (await request("/")).text(), "Allowlist only");
      });
    } finally {
      await stopServerRuntime(runtime);
      pool.shutdown();
      db.close();
      await Deno.remove(tmpDir, { recursive: true });
    }
  },
});
