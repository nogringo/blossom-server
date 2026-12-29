import { assertEquals, assertStringIncludes } from "@std/assert";
import { type ReportNotification, ReportWebhook } from "../../src/moderation/report-webhook.ts";

const URL = "https://example.org/hooks/secret-token";

function report(id: number, content = ""): ReportNotification {
  return { eventId: String(id), reporter: "a".repeat(64), blob: "b".repeat(64), type: "spam", content, created: id };
}

/** A webhook whose calls are recorded and answered in turn by `answers`, then with 200. */
function setup(...answers: (() => Response | Promise<Response>)[]) {
  const calls: { ids: string[]; omitted: number; content: string[] }[] = [];
  const warnings: string[] = [];
  const fetchImpl = (_url: string | URL | Request, init?: RequestInit) => {
    const { reports, omitted } = JSON.parse(init!.body as string) as { reports: ReportNotification[]; omitted: number };
    calls.push({ ids: reports.map((r) => r.eventId), omitted, content: reports.map((r) => r.content) });
    return Promise.resolve((answers.shift() ?? (() => new Response("ok")))());
  };
  const webhook = new ReportWebhook({ url: URL, minIntervalMs: 20, fetchImpl, log: { warn: (message: string) => warnings.push(message) } });
  return { webhook, calls, warnings };
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 2));
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

Deno.test("ReportWebhook: sends the first report at once and groups those of the next interval", async () => {
  const { webhook, calls } = setup();
  webhook.notify([report(1)]);
  assertEquals(calls.map((call) => call.ids), [["1"]]);
  webhook.notify([report(2)]);
  webhook.notify([report(3)]);
  await until(() => calls.length === 2);
  assertEquals(calls[1].ids, ["2", "3"]);

  await pause(60);
  assertEquals(calls.length, 2);
  webhook.notify([report(4)]);
  assertEquals(calls[2].ids, ["4"]);
  webhook.stop();
});

Deno.test("ReportWebhook: bounds the size of a call and counts the reports left out", async () => {
  const { webhook, calls } = setup();
  webhook.notify(Array.from({ length: 25 }, (_, i) => report(i, "x".repeat(10_000))));
  assertEquals([calls[0].ids.length, calls[0].omitted, calls[0].content[0].length], [20, 5, 500]);
  // Arrived during the call, which still holds its 20 reports.
  webhook.notify([report(30)]);
  await until(() => calls.length === 2);
  assertEquals([calls[1].ids, calls[1].omitted], [[], 1]);
  webhook.stop();
});

Deno.test("ReportWebhook: repeats a failed call and never logs the URL", async () => {
  const { webhook, calls, warnings } = setup(
    () => new Response("no", { status: 500 }),
    () => new Response(null, { status: 302, headers: { Location: "/login" } }),
    () => Promise.reject(new TypeError("fetch failed", { cause: new Error(`error sending request for url (${URL}): dns error`) })),
  );
  webhook.notify([report(1)]);
  webhook.notify([report(2)]);
  await until(() => calls.length === 4);
  assertEquals(calls.map((call) => call.ids), [["1"], ["1", "2"], ["1", "2"], ["1", "2"]]);
  await pause(60);
  assertEquals(calls.length, 4);

  assertEquals(warnings.length, 3);
  assertStringIncludes(warnings[0], "HTTP 500");
  assertStringIncludes(warnings[1], "HTTP 302");
  assertStringIncludes(warnings[2], "dns error");
  assertEquals(warnings.some((warning) => warning.includes("secret-token")), false);
  webhook.stop();
});

Deno.test("ReportWebhook: stop() cancels the next call", async () => {
  const { webhook, calls } = setup();
  webhook.notify([report(1)]);
  webhook.notify([report(2)]);
  await pause(0);
  webhook.stop();
  webhook.notify([report(3)]);
  await pause(60);
  assertEquals(calls.length, 1);
});
