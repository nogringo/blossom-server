/**
 * Tells the operator about new blob reports by POSTing them to report.webhook.url.
 *
 * Anyone can file reports with throwaway keys, so calls are grouped, at most one
 * per interval, and their size is bounded. Reports that do not fit are counted in
 * `omitted`. A failed call is repeated after the interval. Nothing is persisted:
 * the reports themselves are in the database.
 */

import type { ReportType } from "../db/reports.ts";

const MIN_INTERVAL_MS = 60_000;
const TIMEOUT_MS = 10_000;
const MAX_REPORTS = 20;
const MAX_CONTENT_LENGTH = 500;

/** One reported blob. An event reporting several blobs yields one entry for each. */
export interface ReportNotification {
  eventId: string;
  reporter: string;
  blob: string;
  type: ReportType | null;
  content: string;
  created: number;
}

export interface ReportWebhookOptions {
  url: string;
  minIntervalMs?: number;
  /** Fetch implementation; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  log?: Pick<Console, "warn">;
}

/** Webhook URLs often embed a secret, and fetch errors quote the URL. */
function failureReason(err: unknown): string {
  const source = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  const message = source instanceof Error ? source.message : String(source);
  return message.replace(/\(?https?:\/\/\S+/gi, "[report.webhook.url]");
}

export class ReportWebhook {
  private pending: ReportNotification[] = [];
  private omitted = 0;
  private busy = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: ReportWebhookOptions) {}

  /** Queue new reports without waiting for the call. */
  notify(reports: ReportNotification[]): void {
    if (this.stopped) return;
    const accepted = reports.slice(0, MAX_REPORTS - this.pending.length);
    this.pending.push(...accepted.map((report) => ({ ...report, content: report.content.slice(0, MAX_CONTENT_LENGTH) })));
    this.omitted += reports.length - accepted.length;
    if (!this.busy) void this.flush();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async flush(): Promise<void> {
    this.busy = this.pending.length + this.omitted > 0;
    if (!this.busy) return;
    await this.send();
    if (!this.stopped) this.timer = setTimeout(() => this.flush(), this.options.minIntervalMs ?? MIN_INTERVAL_MS);
  }

  private async send(): Promise<void> {
    const { url, fetchImpl = fetch, log = console } = this.options;
    const reports = [...this.pending];
    const omitted = this.omitted;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reports, omitted }),
        // Following a 301 or 302 would turn the POST into a GET and lose the reports.
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.pending.splice(0, reports.length);
      this.omitted -= omitted;
    } catch (err) {
      log.warn(`[report] webhook call failed, will retry: ${failureReason(err)}`);
    }
  }
}
