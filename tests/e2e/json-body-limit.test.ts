/** E2E: PUT /report and PUT /mirror refuse oversized JSON bodies without reading them whole, and one report names at most 20 blobs. */

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { initDb } from "../../src/db/client.ts";
import { countReports } from "../../src/db/reports.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const LIMIT = 64 * 1024;
const TOO_LARGE = "Request body exceeds the maximum allowed size of 65536 bytes";

const hash = (n: number) => n.toString(16).padStart(64, "0");
const hashes = (count: number) => Array.from({ length: count }, (_, n) => ["x", hash(n)]);

function signReport(tags: string[][], content = "") {
  return JSON.stringify(finalizeEvent({ kind: 1984, created_at: 1_700_000_000, tags, content }, generateSecretKey()));
}

/** A 1 MB body, counting the bytes the server takes from it. */
function largeBody() {
  const state = { sent: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.sent >= 1024 * 1024) return controller.close();
      state.sent += 1024;
      controller.enqueue(new Uint8Array(1024).fill(0x20));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, stream };
}

Deno.test("JSON body limits: PUT /report and PUT /mirror", async (t) => {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_json_body_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const config = ConfigSchema.parse({ landing: { enabled: false }, mirror: { enabled: true, requireAuth: false } });
  const app = await buildApp(db, storage, config);
  const put = async (path: string, body: BodyInit, headers: HeadersInit = {}) => {
    const res = await app.fetch(new Request(`http://localhost${path}`, { method: "PUT", body, headers }));
    await res.body?.cancel();
    return [res.status, res.headers.get("X-Reason")];
  };

  try {
    for (const path of ["/report", "/mirror"]) {
      await t.step(`${path}: a declared size over the limit is refused before reading`, async () => {
        const { state, stream } = largeBody();
        assertEquals(await put(path, stream, { "Content-Length": String(LIMIT + 1) }), [413, TOO_LARGE]);
        assert(state.cancelled);
        assert(state.sent <= 1024, `read ${state.sent} bytes`);
      });

      await t.step(`${path}: a body without a declared size is cut at the limit`, async () => {
        const { state, stream } = largeBody();
        assertEquals(await put(path, stream), [413, TOO_LARGE]);
        assert(state.cancelled);
        assert(state.sent <= 2 * LIMIT, `read ${state.sent} bytes`);
      });

      await t.step(`${path}: invalid JSON is still a 400`, async () => {
        assertEquals((await put(path, "{"))[0], 400);
      });
    }

    await t.step("/report: a body of exactly the limit is stored, one more byte is not", async () => {
      const room = LIMIT - signReport(hashes(1)).length;
      assertEquals(await put("/report", signReport(hashes(1), "a".repeat(room + 1))), [413, TOO_LARGE]);
      assertEquals(await countReports(db), 0);
      assertEquals(await put("/report", signReport(hashes(1), "a".repeat(room))), [200, null]);
      assertEquals(await countReports(db), 1);
    });

    await t.step("/report: 20 different blobs are stored, 21 are refused", async () => {
      assertEquals(await put("/report", signReport(hashes(21))), [400, "Report event must not name more than 20 different blobs"]);
      assertEquals(await countReports(db), 1);
      assertEquals(await put("/report", signReport([...hashes(20), ...hashes(20)])), [200, null]);
      assertEquals(await countReports(db), 21);
    });
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
});
