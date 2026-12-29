/** E2E: report.webhook. New reports of stored blobs are sent to the operator, without affecting PUT /report. */

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { ConfigSchema } from "../../src/config/schema.ts";
import { insertBlob } from "../../src/db/blobs.ts";
import { initDb } from "../../src/db/client.ts";
import { listAllReports } from "../../src/db/reports.ts";
import { createServerRuntime, stopServerRuntime } from "../../src/runtime.ts";
import { buildApp } from "../../src/server.ts";
import { LocalStorage } from "../../src/storage/local.ts";

const STORED = "a".repeat(64);
const STORED_TOO = "b".repeat(64);
const MISSING = "c".repeat(64);

Deno.test("report webhook: sends new reports of stored blobs and never delays or fails the reporter", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "blossom_e2e_report_webhook_" });
  const db = await initDb({ path: join(tmpDir, "test.db") });
  const storage = new LocalStorage(join(tmpDir, "blobs"));
  await storage.setup();
  const uploader = "d".repeat(64);
  for (const sha256 of [STORED, STORED_TOO]) await insertBlob(db, { sha256, size: 1, type: "text/plain", uploaded: 1, nip94: null }, uploader);

  const sk = generateSecretKey();
  const signReport = (tags: string[][]) => finalizeEvent({ kind: 1984, created_at: 1_700_000_000, tags, content: "Look at this" }, sk);

  /** Files each event on a fresh server and returns the webhook bodies. */
  const file = async (events: unknown[], fetchImpl: () => Promise<Response>) => {
    const calls: unknown[] = [];
    const config = ConfigSchema.parse({ landing: { enabled: false }, report: { webhook: { url: "https://example.org/hook" } } });
    const runtime = await createServerRuntime(db, storage, config, {
      reportWebhookFetch: (_url, init) => {
        calls.push(JSON.parse(init!.body as string));
        return fetchImpl();
      },
    });
    const app = await buildApp(db, storage, config, { runtime });
    try {
      for (const event of events) {
        const res = await app.fetch(new Request("http://localhost/report", { method: "PUT", body: JSON.stringify(event) }));
        assertEquals([res.status, await res.json()], [200, { success: true }]);
      }
    } finally {
      await stopServerRuntime(runtime);
    }
    return calls;
  };
  const ok = () => Promise.resolve(new Response("ok"));

  try {
    const event = signReport([["x", STORED, "illegal"], ["x", MISSING, "spam"], ["x", STORED_TOO, "made-up"]]);
    const common = { eventId: event.id, reporter: getPublicKey(sk), content: "Look at this", created: 1_700_000_000 };
    assertEquals(await file([event], ok), [{
      reports: [{ ...common, blob: STORED, type: "illegal" }, { ...common, blob: STORED_TOO, type: null }],
      omitted: 0,
    }]);
    assertEquals((await listAllReports(db)).length, 3);

    assertEquals(await file([event, signReport([["x", MISSING, "malware"]])], ok), []);

    const neverAnswers = () => new Promise<Response>(() => {});
    assertEquals((await file([signReport([["x", STORED, "nudity"]])], neverAnswers)).length, 1);
  } finally {
    db.close();
    await Deno.remove(tmpDir, { recursive: true });
  }
});
