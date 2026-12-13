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

  refused(reason: string): void {
    this.connectionsRefused[reason] = (this.connectionsRefused[reason] ?? 0) + 1;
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
      leaseChecks: this.leaseChecks,
      rechecks: this.rechecks,
      persisted: this.persisted,
      persistFailures: this.persistFailures,
      persistMsAvg: this.persisted
        ? Math.round((this.persistMsTotal / this.persisted) * 10) / 10
        : 0,
      persistMsLast: Math.round(this.lastPersistMs * 10) / 10,
      compactions: this.compactions,
      compactionFailures: this.compactionFailures,
      invalidUpdates: { ...this.invalidUpdates },
      nonConformingLoads: this.nonConformingLoads,
      initialized: this.initialized,
      initializeFailures: this.initializeFailures,
    };
  }
}
