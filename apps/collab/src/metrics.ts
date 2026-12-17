import { processStats, Samples } from './stats.js';

/**
 * Process counters for `/metrics` (JSON). Ids and counts only: never names, titles or content.
 */
export class Metrics {
  connectionsOpened = 0;
  connectionsRefused: Record<string, number> = {};
  connectionsClosed: Record<string, number> = {};
  revocationEvents = 0;
  heartbeats = 0;
  /** The revocation channel was found untrustworthy (lost, stale, or a lost event reported). */
  channelGaps = 0;
  /** Authentic heartbeats too old or too far in the future to count (clock skew or delay). */
  staleHeartbeats = 0;
  /** A backend instance's clock was seen ahead of ours or jumping: its heartbeats were ignored. */
  clockDistrust = 0;
  /**
   * Our wall clock minus the last authentic heartbeat's `sentAt` (delivery delay plus clock skew):
   * the spec's `revocation_clock_skew_ms`. Outside -1000..1500 heartbeats count as stale.
   */
  revocationClockSkewMs = 0;
  /** Revocation-channel messages refused (forged, malformed, replayed…), by reason. */
  revocationRejected: Record<string, number> = {};
  /** Writes that waited for a backend check because the write lease had run out. */
  leaseChecks = 0;
  rechecks = 0;
  persisted = 0;
  persistFailures = 0;
  compactions = 0;
  compactionFailures = 0;
  /** Updates refused by the content rules (M8), by rule. */
  invalidUpdates: Record<string, number> = {};
  /** Pages loaded whose stored content predates and breaks the content rules. */
  nonConformingLoads = 0;
  /** Pages given their first content from a template or a copy. */
  initialized = 0;
  initializeFailures = 0;
  private persistMsTotal = 0;
  lastPersistMs = 0;
  /** Persist durations, for percentiles (M5). */
  readonly persistMs = new Samples();

  refused(reason: string): void {
    this.connectionsRefused[reason] = (this.connectionsRefused[reason] ?? 0) + 1;
  }

  revocationRejectedFor(reason: string): void {
    this.revocationRejected[reason] = (this.revocationRejected[reason] ?? 0) + 1;
  }

  invalidUpdate(rule: string): void {
    this.invalidUpdates[rule] = (this.invalidUpdates[rule] ?? 0) + 1;
  }

  closed(reason: string): void {
    this.connectionsClosed[reason] = (this.connectionsClosed[reason] ?? 0) + 1;
  }

  persistedIn(ms: number): void {
    this.persisted++;
    this.persistMsTotal += ms;
    this.lastPersistMs = ms;
    this.persistMs.add(ms);
  }

  snapshot(live: { connections: number; documents: number }): Record<string, unknown> {
    return {
      ...live,
      connectionsOpened: this.connectionsOpened,
      connectionsRefused: { ...this.connectionsRefused },
      connectionsClosed: { ...this.connectionsClosed },
      revocationEvents: this.revocationEvents,
      heartbeats: this.heartbeats,
      channelGaps: this.channelGaps,
      staleHeartbeats: this.staleHeartbeats,
      clockDistrust: this.clockDistrust,
      revocationClockSkewMs: this.revocationClockSkewMs,
      revocationRejected: { ...this.revocationRejected },
      leaseChecks: this.leaseChecks,
      rechecks: this.rechecks,
      persisted: this.persisted,
      persistFailures: this.persistFailures,
      persistMsAvg: this.persisted
        ? Math.round((this.persistMsTotal / this.persisted) * 10) / 10
        : 0,
      persistMsLast: Math.round(this.lastPersistMs * 10) / 10,
      persistMs: this.persistMs.summary(),
      compactions: this.compactions,
      compactionFailures: this.compactionFailures,
      invalidUpdates: { ...this.invalidUpdates },
      nonConformingLoads: this.nonConformingLoads,
      initialized: this.initialized,
      initializeFailures: this.initializeFailures,
      process: processStats(),
    };
  }
}
