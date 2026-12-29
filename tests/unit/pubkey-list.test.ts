import { assertEquals, assertRejects } from "@std/assert";
import { parsePubkeyList, PubkeyList } from "../../src/allowlist/pubkey-list.ts";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const URL = "https://example.org/pubkeys.txt";
const silent = { log: () => {}, warn: () => {} };

/** Serves each response in turn, then repeats the last one. */
function sequence(...responses: (() => Response)[]) {
  const impl = () => Promise.resolve(responses[Math.min(impl.calls++, responses.length - 1)]());
  impl.calls = 0;
  return impl;
}

function list(fetchImpl: typeof fetch, refreshIntervalMs = 60_000): PubkeyList {
  return new PubkeyList({ url: URL, timeoutMs: 1000, refreshIntervalMs, fetchImpl, log: silent });
}

Deno.test("parsePubkeyList: keeps lines that hold one hex key and nothing else", () => {
  const text = [ALICE, `  ${BOB.toUpperCase()}\r`, ALICE, "", "# comment", "npub1xyz", `${"c".repeat(64)} reviewed: why`, "d".repeat(63)].join("\n");
  assertEquals([...parsePubkeyList(text)], [ALICE, BOB]);
});

Deno.test("PubkeyList: contains nobody before the first read, and never an anonymous uploader", async () => {
  const allowlist = list(sequence(() => new Response(ALICE)));
  assertEquals(allowlist.has(ALICE), false);
  await allowlist.refresh();
  assertEquals([allowlist.has(ALICE), allowlist.has(BOB), allowlist.has(undefined)], [true, false, false]);
});

Deno.test("PubkeyList: a new read replaces the keys", async () => {
  const allowlist = list(sequence(() => new Response(ALICE), () => new Response(BOB)));
  await allowlist.refresh();
  await allowlist.refresh();
  assertEquals([allowlist.has(ALICE), allowlist.has(BOB)], [false, true]);
});

Deno.test("PubkeyList: a failed, empty or oversized read keeps the previous keys", async () => {
  const oversized = new Uint8Array(16 * 1024 * 1024 + 1);
  for (const bad of [() => new Response("no", { status: 500 }), () => new Response("not a key"), () => new Response(null), () => new Response(oversized)]) {
    const allowlist = list(sequence(() => new Response(ALICE), bad));
    await allowlist.refresh();
    await assertRejects(() => allowlist.refresh());
    assertEquals(allowlist.has(ALICE), true);
  }
});

Deno.test("PubkeyList: start() reads again after each interval, even after a failure, until stop()", async () => {
  const fetchImpl = sequence(() => new Response("no", { status: 500 }), () => new Response(ALICE));
  const allowlist = list(fetchImpl, 5);
  await allowlist.start();
  assertEquals(allowlist.size, 0);
  while (fetchImpl.calls < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  assertEquals(allowlist.has(ALICE), true);
  allowlist.stop();
  const calls = fetchImpl.calls;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assertEquals(fetchImpl.calls, calls);
});
