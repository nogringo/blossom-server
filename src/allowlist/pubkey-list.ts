/**
 * A list of pubkeys kept at an HTTPS URL, one hex key per line, such as
 * https://github.com/nogringo/nostr-allowlist.
 *
 * Keys live in memory only. A failed read keeps the previous keys, and a list
 * that was never read contains nobody (fail closed).
 */

import { HEX_PUBKEY_RE } from "../policy/rule-schema.ts";
import { byteCapGuard } from "../utils/streams.ts";

/** About 250,000 keys. */
const MAX_LIST_BYTES = 16 * 1024 * 1024;
/** Delay before trying again while the list has never been read. */
const RETRY_MS = 30_000;

export interface PubkeyListOptions {
  url: string;
  timeoutMs: number;
  refreshIntervalMs: number;
  /** Fetch implementation; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  log?: Pick<Console, "log" | "warn">;
}

/** One hex key per line, in either case. Any other line is ignored. */
export function parsePubkeyList(text: string): Set<string> {
  const lines = text.split("\n").map((line) => line.trim().toLowerCase());
  return new Set(lines.filter((line) => HEX_PUBKEY_RE.test(line)));
}

export class PubkeyList {
  private pubkeys: ReadonlySet<string> = new Set();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(private readonly options: PubkeyListOptions) {}

  get size(): number {
    return this.pubkeys.size;
  }

  has(pubkey: string | undefined): boolean {
    return pubkey !== undefined && this.pubkeys.has(pubkey);
  }

  /** Read the list once. Throws, keeping the previous keys, when it cannot be read or names no key. */
  async refresh(): Promise<void> {
    const { url, timeoutMs, fetchImpl = fetch } = this.options;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const body = res.body?.pipeThrough(byteCapGuard(MAX_LIST_BYTES)) ?? null;
    const pubkeys = parsePubkeyList(await new Response(body).text());
    if (pubkeys.size === 0) throw new Error("the list names no pubkey");
    this.pubkeys = pubkeys;
  }

  /** Read the list, then again after each interval until stop(). Resolves after the first read and never throws. */
  async start(): Promise<void> {
    const { url, refreshIntervalMs, log = console } = this.options;
    const previousSize = this.size;
    try {
      await this.refresh();
      if (this.size !== previousSize) log.log(`[allowlist] ${url}: ${this.size} pubkeys`);
    } catch (err) {
      const reason = err instanceof Error ? err.message || err.name : String(err);
      log.warn(`[allowlist] ${url}: read failed (${reason}), keeping ${this.size} pubkeys`);
    }
    if (this.stopped) return;
    const delay = this.size > 0 ? refreshIntervalMs : Math.min(RETRY_MS, refreshIntervalMs);
    this.timer = setTimeout(() => this.start(), delay);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
