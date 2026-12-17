import { performance as perf } from 'node:perf_hooks';
import { reconnectDelayMs } from '@syncspace/shared';
import * as Y from 'yjs';
import { contentString } from '../test/support/client.js';
import { newId } from '../test/support/db.js';
import { FakeBackend } from '../test/support/fake-backend.js';
import {
  allMetrics,
  Cluster,
  connect,
  counterDelta,
  type Doc,
  type Instance,
  type Metrics,
  type Mode,
  newDoc,
  percentiles,
  Propagation,
  reconnect,
  redisRoundTrip,
  RedisUsage,
  round,
  Sampler,
  seed,
  sleep,
  storage,
  storedState,
  type TestClient,
  waitTight,
} from './lib.js';

/**
 * Collaboration workloads (Phase 5 M5). Each returns plain figures; `run.ts` prints and saves
 * them. Sizes come from the profile (`smoke` for CI, `full` for the local baseline).
 */

export interface Profile {
  name: string;
  mode: Mode;
  /** Documents × users per document, edits per user per second, seconds. */
  docs: number;
  usersPerDoc: number;
  editsPerSecond: number;
  seconds: number;
  /** Writers on one document. */
  writers: number;
  /** Clients reconnecting at once. */
  storm: number;
  /** Long-running session, seconds. */
  longSeconds: number;
  /** Large document size, bytes (approximate). */
  largeDocBytes: number;
  /** Redis outage, seconds. */
  outageSeconds: number;
  redisMessages: number;
  presenceSamples: number;
  /** Scale: documents (each on every instance) and clients per document. */
  scaleDocs: number;
  scaleClientsPerDoc: number;
  /** One busy document: editors and readers across two instances. */
  busyEditors: number;
  busyReaders: number;
  /** Redis lost by every instance at once (M6): instances, and documents open on all of them. */
  recoveryInstances: number;
  recoveryDocs: number;
  /** Clients on an instance killed at load (M6, §5.2 "reconnection after an instance dies"). */
  killClients: number;
  /**
   * `production`: the default persistence and fan-out timings (persist debounce 500 / 2 000 ms,
   * remote store delay 2 000 ms, recheck 60 s). `test`: the integration tests' short ones.
   */
  timings: 'test' | 'production';
}

const PRODUCTION_TIMINGS = {
  COLLAB_PERSIST_DEBOUNCE_MS: '500',
  COLLAB_PERSIST_MAX_DEBOUNCE_MS: '2000',
  COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '2000',
  COLLAB_RECHECK_INTERVAL_MS: '60000',
};

export const PROFILES: Record<string, Profile> = {
  smoke: {
    name: 'smoke',
    mode: 'inprocess',
    docs: 3,
    usersPerDoc: 3,
    editsPerSecond: 2,
    seconds: 5,
    writers: 5,
    storm: 12,
    longSeconds: 10,
    largeDocBytes: 300_000,
    outageSeconds: 3,
    redisMessages: 200,
    presenceSamples: 10,
    scaleDocs: 20,
    scaleClientsPerDoc: 2,
    busyEditors: 5,
    busyReaders: 10,
    recoveryInstances: 3,
    recoveryDocs: 4,
    killClients: 20,
    timings: 'test',
  },
  full: {
    name: 'full',
    mode: 'process',
    docs: 40,
    usersPerDoc: 5,
    editsPerSecond: 1,
    seconds: 60,
    writers: 30,
    storm: 200,
    longSeconds: 300,
    largeDocBytes: 3_000_000,
    outageSeconds: 15,
    redisMessages: 2_000,
    presenceSamples: 100,
    scaleDocs: 1_000,
    scaleClientsPerDoc: 4,
    busyEditors: 50,
    busyReaders: 150,
    recoveryInstances: 4,
    recoveryDocs: 100,
    killClients: 1_000,
    timings: 'production',
  },
};

export type Result = Record<string, unknown>;

interface Ctx {
  backend: FakeBackend;
  profile: Profile;
  /** The profile's timings, given to every instance. */
  env: Record<string, string>;
  /** How long after an edit every instance hosting the document has stored it. */
  settleMs: number;
}

function newSampler(ctx: Ctx, instances: Instance[]): Sampler {
  return new Sampler(instances, ctx.profile.mode === 'inprocess');
}

async function withCluster<T>(
  ctx: Ctx,
  instances: number,
  body: (cluster: Cluster) => Promise<T>,
  opts: { proxyFirst?: boolean; proxyAll?: boolean; env?: Record<string, string> } = {},
): Promise<T> {
  const cluster = new Cluster(ctx.backend, ctx.profile.mode, ctx.env);
  try {
    for (let i = 0; i < instances; i++)
      await cluster.add(opts.env ?? {}, !!opts.proxyAll || (i === 0 && !!opts.proxyFirst));
    // Instances know each other (introductions) before clients arrive.
    await sleep(500);
    return await body(cluster);
  } finally {
    await cluster.stop();
  }
}

/** Opens `users` clients per document, spread over the instances in turn, seeded and watched. */
async function openDocs(
  ctx: Ctx,
  instances: Instance[],
  docs: number,
  users: number,
  propagation: Propagation,
): Promise<{ docs: Doc[]; clients: TestClient[][] }> {
  const out: Doc[] = [];
  const clients: TestClient[][] = [];
  let next = 0;
  for (let d = 0; d < docs; d++) {
    const doc = await newDoc(ctx.backend);
    const cs: TestClient[] = [];
    for (let u = 0; u < users; u++) {
      cs.push(await connect(ctx.backend, instances[next++ % instances.length]!, doc));
    }
    await seed(cs);
    for (const c of cs) propagation.watch(c);
    out.push(doc);
    clients.push(cs);
  }
  await sleep(ctx.settleMs); // the seeds are stored everywhere before counters are read
  return { docs: out, clients };
}

/** Every client types at `rate` edits a second for `seconds`, each on its own schedule. */
async function steadyWriting(
  clients: TestClient[][],
  propagation: Propagation,
  rate: number,
  seconds: number,
): Promise<number> {
  const writers = clients.flatMap((cs) =>
    cs.map((c) => ({ write: propagation.writer(c, cs.length - 1), seq: 0 })),
  );
  const end = performance.now() + seconds * 1000;
  const period = 1000 / rate;
  let edits = 0;
  await Promise.all(
    writers.map(async (w) => {
      await sleep(Math.random() * period); // spread the starts
      while (performance.now() < end) {
        w.write(++w.seq);
        edits++;
        await sleep(period * (0.5 + Math.random()));
      }
    }),
  );
  return edits;
}

async function drain(clients: TestClient[][]): Promise<void> {
  for (const c of clients.flat()) await c.waitPersisted(30_000);
}

/**
 * Waits up to `timeoutMs` for every acknowledgement, then reports the clients still waiting and
 * whether their edits are in the database anyway (an acknowledgement lost) or not (an edit not
 * stored).
 */
async function drainReport(
  docs: Doc[],
  clients: TestClient[][],
  timeoutMs: number,
): Promise<{
  waiting: number;
  editsStoredUnacknowledged: number;
  editsNotStored: number;
  detail: string[];
}> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline && !clients.flat().every((c) => c.persistedAll())) {
    await sleep(100);
  }
  let editsStoredUnacknowledged = 0;
  let editsNotStored = 0;
  const detail: string[] = [];
  for (let d = 0; d < clients.length; d++) {
    const waiting = clients[d]!.filter((c) => !c.persistedAll());
    if (!waiting.length) continue;
    const stored = Y.decodeStateVector(Y.encodeStateVector(await storedState(docs[d]!.documentId)));
    for (const c of waiting) {
      for (const u of c.unacked) {
        // Stored when the database has every struct of the update (an update whose dependency
        // is missing is not stored either).
        let all = true;
        for (const [client, clock] of Y.parseUpdateMeta(u).to) {
          if ((stored.get(client) ?? 0) < clock) all = false;
        }
        if (all) editsStoredUnacknowledged++;
        else editsNotStored++;
      }
      if (detail.length < 5) detail.push(`${c.url} state=${c.state} unacked=${c.unacked.length}`);
    }
  }
  return {
    waiting: clients.flat().filter((c) => !c.persistedAll()).length,
    editsStoredUnacknowledged,
    editsNotStored,
    detail,
  };
}

async function converged(clients: TestClient[][]): Promise<boolean> {
  for (const cs of clients) {
    const texts = new Set(cs.map((c) => contentString(c.doc)));
    if (texts.size !== 1) return false;
  }
  return true;
}

async function closeAll(clients: TestClient[][]): Promise<void> {
  for (const c of clients.flat()) await c.disconnect().catch(() => {});
}

/** Documents × users over `instances`: propagation, CPU, memory, persistence, fan-out cost. */
export async function concurrentDocuments(ctx: Ctx, instances: number): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, instances, async (cluster) => {
    const prop = new Propagation();
    const { docs, clients } = await openDocs(ctx, cluster.instances, p.docs, p.usersPerDoc, prop);
    const before = await allMetrics(cluster.instances);
    const sampler = newSampler(ctx, cluster.instances);
    await sampler.start();
    const redis = new RedisUsage();
    await redis.begin();
    const edits = await steadyWriting(clients, prop, p.editsPerSecond, p.seconds);
    const redisUsage = await redis.end();
    await drain(clients);
    await sleep(ctx.settleMs); // remote stores on the other instances
    const usage = await sampler.stop();
    const after = await allMetrics(cluster.instances);
    const ok = await converged(clients);
    const stored = await storage(docs);
    const appends = counterDelta(before, after, (m) => m.persisted ?? 0);
    const result: Result = {
      instances,
      documents: p.docs,
      clients: p.docs * p.usersPerDoc,
      edits,
      editsPerSecond: round(edits / p.seconds),
      propagationMs: prop.report(),
      ackMs: prop.acks(),
      converged: ok,
      usage,
      redis: redisUsage,
      persistMs: after.map((m) => m.persistMs),
      appendsPerEdit: round(appends / edits, 2),
      storedLogRows: stored.logRows,
      // What the documents occupy now (snapshot and log, seed included) per edit: a footprint,
      // not the bytes written (compaction rewrites).
      footprintBytesPerEdit: round((stored.logBytes + stored.snapshotBytes) / edits),
      compactions: counterDelta(before, after, (m) => m.compactions ?? 0),
      deliveryLagMs: after.map((m) => m.fanout?.deliveryLagMs),
      validateMs: after.map((m) => m.fanout?.validateMs),
      fanoutPublished: counterDelta(before, after, (m) => m.fanout?.published ?? 0),
      syncRequests: counterDelta(before, after, (m) => m.fanout?.syncRequestsSent ?? 0),
      syncRetries: counterDelta(before, after, (m) => m.fanout?.syncRetries ?? 0),
      readBacks: counterDelta(before, after, (m) => m.fanout?.readBacks ?? 0),
      readBackRepairs: counterDelta(before, after, (m) => m.fanout?.readBackRepairs ?? 0),
    };
    await closeAll(clients);
    return result;
  });
}

/** Many writers on one document, steady then bursty. */
export async function writersOnOneDocument(ctx: Ctx, bursty: boolean): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 2, async (cluster) => {
    const prop = new Propagation();
    const { docs, clients } = await openDocs(ctx, cluster.instances, 1, p.writers, prop);
    const before = await allMetrics(cluster.instances);
    const sampler = newSampler(ctx, cluster.instances);
    await sampler.start();
    let edits = 0;
    if (!bursty) {
      edits = await steadyWriting(clients, prop, p.editsPerSecond * 2, p.seconds / 2);
    } else {
      // Bursts: every writer types 20 edits back to back, everyone at once, every 3 s.
      const writers = clients[0]!.map((c) => ({
        write: prop.writer(c, clients[0]!.length - 1),
        seq: 0,
      }));
      const rounds = Math.max(2, Math.floor(p.seconds / 6));
      for (let r = 0; r < rounds; r++) {
        for (let i = 0; i < 20; i++) {
          for (const w of writers) {
            w.write(++w.seq);
            edits++;
          }
          await sleep(5);
        }
        await sleep(3_000);
      }
    }
    await drain(clients);
    await sleep(ctx.settleMs);
    const usage = await sampler.stop();
    const after = await allMetrics(cluster.instances);
    const stored = await storage(docs);
    const result: Result = {
      writers: p.writers,
      bursty,
      edits,
      propagationMs: prop.report(),
      converged: await converged(clients),
      usage,
      appendsPerEdit: round(counterDelta(before, after, (m) => m.persisted ?? 0) / edits, 2),
      footprintBytesPerEdit: round((stored.logBytes + stored.snapshotBytes) / edits),
      persistMs: after.map((m) => m.persistMs),
      deliveryLagMs: after.map((m) => m.fanout?.deliveryLagMs),
    };
    await closeAll(clients);
    return result;
  });
}

/** A large document: load time on each instance, propagation of small edits in it. */
export async function largeDocument(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 2, async (cluster) => {
    const [a, b] = cluster.instances as [Instance, Instance];
    const doc = await newDoc(ctx.backend);
    const author = await connect(ctx.backend, a, doc);
    // Paragraphs of 50 KB in updates of ≤ 500 KB (under the 1 MiB update limit).
    const chunk = 'lorem ipsum dolor sit amet '.repeat(2_000).slice(0, 50_000);
    let written = 0;
    while (written < p.largeDocBytes) {
      author.doc.transact(() => {
        for (let i = 0; i < 10 && written < p.largeDocBytes; i++) {
          const para = new Y.XmlElement('paragraph');
          para.insert(0, [new Y.XmlText(chunk)]);
          author.doc.getXmlFragment('default').insert(0, [para]);
          written += chunk.length;
        }
      });
      await author.waitPersisted(60_000);
    }
    const stateBytes = Y.encodeStateAsUpdate(author.doc).byteLength;
    // A first client on B (cold load from the database, or the peer's catch-up).
    const t0 = performance.now();
    const onB = await connect(ctx.backend, b, doc);
    const coldOpenMs = round(performance.now() - t0);
    const t1 = performance.now();
    const second = await connect(ctx.backend, b, doc);
    const warmOpenMs = round(performance.now() - t1);
    const prop = new Propagation();
    const clients = [[author, onB, second]];
    for (const c of clients[0]!) prop.watch(c);
    const edits = await steadyWriting(clients, prop, 2, Math.min(20, p.seconds));
    await drain(clients);
    const result: Result = {
      stateBytes,
      coldOpenMs,
      warmOpenMs,
      edits,
      propagationMs: prop.report(),
      converged: await converged(clients),
    };
    await closeAll(clients);
    return result;
  });
}

/**
 * One update of ≈ `bytes` (a single paragraph of text) and the M2 worst case (200 paragraphs of
 * marked text, ≈ 1.1 MB): propagation to a client on another instance and the validation cost
 * the receiving instance recorded.
 */
export async function largeUpdates(ctx: Ctx): Promise<Result> {
  const out: Result = {};
  for (const [name, build] of [
    [
      'plain900KB',
      (d: Y.Doc) => {
        const para = new Y.XmlElement('paragraph');
        para.insert(0, [new Y.XmlText('x'.repeat(900_000))]);
        d.getXmlFragment('default').insert(0, [para]);
      },
    ],
    [
      'marked1MiB',
      (d: Y.Doc) => {
        const frag = d.getXmlFragment('default');
        for (let i = 0; i < 190; i++) {
          const para = new Y.XmlElement('paragraph');
          const t = new Y.XmlText();
          t.insert(0, 'x'.repeat(5_000), { bold: {}, italic: {} });
          para.insert(0, [t]);
          frag.insert(frag.length, [para]);
        }
      },
    ],
  ] as const) {
    // A fresh pair of instances per shape, so the receiver's figures are this update's alone.
    out[name] = await withCluster(ctx, 2, async (cluster) => {
      const [a, b] = cluster.instances as [Instance, Instance];
      const doc = await newDoc(ctx.backend);
      const writer = await connect(ctx.backend, a, doc);
      const reader = await connect(ctx.backend, b, doc);
      const before = await b.metrics(); // also opens the receiver's event-loop window
      const sizeBefore = Y.encodeStateAsUpdate(writer.doc).byteLength;
      const t0 = performance.now();
      writer.doc.transact(() => build(writer.doc));
      const bytes = Y.encodeStateAsUpdate(writer.doc).byteLength - sizeBefore;
      const target = Buffer.from(Y.encodeStateVector(writer.doc));
      await waitTight(
        () => target.equals(Y.encodeStateVector(reader.doc)),
        30_000,
        'large update on the other instance',
      );
      const propagationMs = round(performance.now() - t0);
      await writer.waitPersisted(30_000);
      const after = await b.metrics();
      await writer.disconnect();
      await reader.disconnect();
      return {
        bytes,
        propagationMs,
        receiverValidations: (after.fanout?.validations ?? 0) - (before.fanout?.validations ?? 0),
        receiverValidateMaxMs: after.fanout?.validateMsMax,
        receiverEventLoopDelayMaxMs: after.process?.eventLoopDelayMs?.max,
      };
    });
  }
  return out;
}

/** A long session at a modest rate: memory over time, propagation stability. */
export async function longSession(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 2, async (cluster) => {
    const prop = new Propagation();
    const { clients } = await openDocs(ctx, cluster.instances, Math.max(2, p.docs / 4), 3, prop);
    const sampler = newSampler(ctx, cluster.instances);
    await sampler.start();
    const edits = await steadyWriting(clients, prop, 0.5, p.longSeconds);
    await drain(clients);
    const usage = await sampler.stop();
    const series = sampler.rssSeries;
    const firstRow = series[Math.min(5, series.length - 1)]!;
    const lastRow = series.at(-1)!;
    const result: Result = {
      seconds: p.longSeconds,
      edits,
      propagationMs: prop.report(),
      usage,
      rssMiBAfter5s: firstRow,
      rssMiBAtEnd: lastRow,
      converged: await converged(clients),
    };
    await closeAll(clients);
    return result;
  });
}

/** Every client disconnects and reconnects at once (some to the other instance). */
export async function reconnectStorm(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 2, async (cluster) => {
    const docsCount = Math.max(1, Math.round(p.storm / 10));
    const prop = new Propagation();
    const { docs, clients } = await openDocs(
      ctx,
      cluster.instances,
      docsCount,
      Math.round(p.storm / docsCount),
      prop,
    );
    const flat = clients.map((cs, d) => cs.map((c, i) => ({ c, d, i })));
    const callsBefore = ctx.backend.calls.length;
    const t0 = performance.now();
    const times: number[] = [];
    const failures: string[] = [];
    const next = await Promise.all(
      flat.flat().map(async ({ c, d, i }) => {
        const inst = cluster.instances[(d * 7 + i) % cluster.instances.length]!;
        try {
          const n = await reconnect(c, inst, docs[d]!);
          times.push(performance.now() - t0);
          return n;
        } catch (e) {
          failures.push((e as Error).message);
          return c;
        }
      }),
    );
    const totalMs = round(performance.now() - t0);
    const authorizeCalls = ctx.backend.calls.length - callsBefore;
    const result: Result = {
      clients: flat.flat().length,
      resyncedMs: percentiles(times),
      totalMs,
      failures: failures.length,
      authorizeCalls,
      authorizePerSecond: round(authorizeCalls / (totalMs / 1000)),
    };
    for (const c of next) await c.disconnect().catch(() => {});
    return result;
  });
}

/** Redis cut for one instance during steady writing: convergence time after it returns. */
export async function redisInterruption(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  return withCluster(
    ctx,
    2,
    async (cluster) => {
      const [a] = cluster.instances as [Instance, Instance];
      const prop = new Propagation();
      const { docs, clients } = await openDocs(
        ctx,
        cluster.instances,
        Math.max(2, p.docs / 4),
        4,
        prop,
      );
      const before = await allMetrics(cluster.instances);
      const writing = steadyWriting(clients, prop, 1, p.outageSeconds + 10);
      await sleep(3_000);
      a.proxy!.cut();
      await sleep(p.outageSeconds * 1000);
      // A marker typed on the cut-off instance just before Redis returns: how long until every
      // client of every document (on the other instance too) has it.
      const markers = clients.map((cs, d) => {
        const onA = cs.find((c) => c.url === a.url)!;
        onA.type(`<m${d}>`, 0);
        return `<m${d}>`;
      });
      a.proxy!.restore();
      const restoredAt = performance.now();
      const deadline = restoredAt + 60_000;
      while (
        !clients.every((cs, d) => cs.every((c) => contentString(c.doc).includes(markers[d]!))) &&
        performance.now() < deadline
      ) {
        await sleep(20);
      }
      const convergedMs = round(performance.now() - restoredAt);
      const markersEverywhere = performance.now() < deadline;
      const edits = await writing;
      await drain(clients);
      const after = await allMetrics(cluster.instances);
      // Nothing acknowledged lost: every token typed is in the database.
      let missing = 0;
      for (let d = 0; d < docs.length; d++) {
        const stored = contentString(await storedState(docs[d]!.documentId));
        const expected = contentString(clients[d]![0]!.doc);
        for (const m of expected.matchAll(/\[\d+\.\d+\]/g)) if (!stored.includes(m[0])) missing++;
      }
      const result: Result = {
        outageSeconds: p.outageSeconds,
        edits,
        converged: markersEverywhere,
        convergedAfterRestoreMs: convergedMs,
        missingFromDatabase: missing,
        lastRecoveryMs: after[0]?.fanout?.lastRecoveryMs,
        syncRequests: counterDelta(before, after, (m) => m.fanout?.syncRequestsSent ?? 0),
        syncRetries: counterDelta(before, after, (m) => m.fanout?.syncRetries ?? 0),
        syncRepairs: counterDelta(before, after, (m) => m.fanout?.syncRepairs ?? 0),
        resubscribes: counterDelta(before, after, (m) => m.fanout?.resubscribes ?? 0),
        readBackRepairs: counterDelta(before, after, (m) => m.fanout?.readBackRepairs ?? 0),
        propagationMs: prop.report(),
      };
      await closeAll(clients);
      return result;
    },
    { proxyFirst: true },
  );
}

/**
 * An instance killed under load (process mode): its clients move; nothing acknowledged lost.
 * `immediate`: every client of the victim reconnects at once (M5). `client`: each waits as the web
 * client does after a drop: the provider's one-second pause plus `reconnectDelayMs(0)` (M6).
 */
export async function instanceFailure(
  ctx: Ctx,
  policy: 'immediate' | 'client' = 'immediate',
): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 3, async (cluster) => {
    const [victim, ...survivors] = cluster.instances as [Instance, Instance, Instance];
    const prop = new Propagation();
    const { docs, clients } = await openDocs(
      ctx,
      cluster.instances,
      Math.max(2, p.docs / 4),
      3,
      prop,
    );
    const writing = steadyWriting(clients, prop, 2, policy === 'client' ? 12 : 8);
    await sleep(3_000);
    const callsBefore = ctx.backend.calls.length;
    await victim.kill();
    const killedAt = performance.now();
    // Clients of the victim notice and reconnect to a survivor.
    const moved: number[] = [];
    await Promise.all(
      clients.flatMap((cs, d) =>
        cs.map(async (c, i) => {
          if (c.url !== victim.url) return;
          if (policy === 'client') await sleep(1_000 + reconnectDelayMs(0));
          cs[i] = await reconnect(c, survivors[i % 2]!, docs[d]!);
          moved.push(performance.now() - killedAt);
        }),
      ),
    );
    const authorize = authorizeRate(ctx.backend.calls.slice(callsBefore));
    // Then a marker per document, typed on a client of a survivor: time from the kill until every
    // client of every document has it.
    const markers = clients.map((cs, d) => {
      cs.find((c) => c.url !== victim.url)!.type(`<k${d}>`, 0);
      return `<k${d}>`;
    });
    const deadline = performance.now() + 30_000;
    while (
      !clients.every((cs, d) => cs.every((c) => contentString(c.doc).includes(markers[d]!))) &&
      performance.now() < deadline
    ) {
      await sleep(5);
    }
    const convergedMs = round(performance.now() - killedAt);
    const markersEverywhere = performance.now() < deadline;
    const edits = await writing;
    await drain(clients);
    const ok = await converged(clients);
    let missing = 0;
    for (let d = 0; d < docs.length; d++) {
      const stored = contentString(await storedState(docs[d]!.documentId));
      for (const m of contentString(clients[d]![0]!.doc).matchAll(/\[\d+\.\d+\]/g)) {
        if (!stored.includes(m[0])) missing++;
      }
    }
    const result: Result = {
      policy,
      edits,
      clientsMoved: moved.length,
      movedMs: percentiles(moved),
      authorizeCalls: authorize.calls,
      authorizePeakPer100ms: authorize.peakPer100ms,
      authorizeSpreadMs: authorize.spreadMs,
      markerEverywhereAfterKillMs: convergedMs,
      markerEverywhere: markersEverywhere,
      converged: ok,
      missingFromDatabase: missing,
    };
    await closeAll(clients);
    return result;
  });
}

/** Presence (cursor) propagation between instances. */
export async function presence(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 2, async (cluster) => {
    const [a, b] = cluster.instances as [Instance, Instance];
    const doc = await newDoc(ctx.backend);
    const senderId = newId();
    const sender = await connect(ctx.backend, a, doc, senderId);
    const receiver = await connect(ctx.backend, b, doc);
    const samples: number[] = [];
    for (let i = 1; i <= p.presenceSamples; i++) {
      const previous = receiver.presence.get(sender.doc.clientID);
      const t0 = performance.now();
      // The server stamps the user and accepts only valid cursors: a renewal with a new clock.
      sender.sendPresence([{ clock: i, state: { user: { id: senderId }, cursor: null } }]);
      // A new state object for the sender (the receiver stores one per awareness message).
      await waitTight(
        () => {
          const now = receiver.presence.get(sender.doc.clientID);
          return now !== undefined && now !== null && now !== previous;
        },
        5_000,
        'presence on the other instance',
      );
      samples.push(performance.now() - t0);
      await sleep(20);
    }
    await sender.disconnect();
    await receiver.disconnect();
    return { propagationMs: percentiles(samples) };
  });
}

export async function redisLatency(ctx: Ctx): Promise<Result> {
  return {
    small200B: await redisRoundTrip(ctx.profile.redisMessages, 200),
    large64KiB: await redisRoundTrip(Math.max(50, ctx.profile.redisMessages / 10), 65_536),
  };
}

export function makeCtx(profile: Profile): Ctx {
  const env: Record<string, string> = profile.timings === 'production' ? PRODUCTION_TIMINGS : {};
  return {
    backend: new FakeBackend(),
    profile,
    env,
    settleMs: (profile.timings === 'production' ? 2_000 : 0) + 1_500,
  };
}

/**
 * Catch-up budget under a flood (M2 finding): a key holder publishes signed `SYNC_REQUEST`s for a
 * document (empty state vector: the costliest answer) from many sender ids, while documents with
 * edits not stored yet are opened on another instance. Does the honest first sync still get an
 * answer, and what does answering cost the instance holding the document?
 */
export async function catchUpFlood(ctx: Ctx): Promise<Result> {
  const { Keyring, DEV_FANOUT_SECRET } = await import('../src/fanout/keys.js');
  const { MessageType, channelFor, sealEnvelope } = await import('../src/fanout/envelope.js');
  const { encodeSyncRequest } = await import('../src/fanout/payloads.js');
  const { Redis } = await import('ioredis');
  const { randomBytes } = await import('node:crypto');
  const { REDIS_URL } = await import('../test/support/db.js');
  const key = Keyring.of(Buffer.from(DEV_FANOUT_SECRET, 'base64')).active;
  const limits = { maxUpdateBytes: 1_048_576, maxDocumentBytes: 5 * 1_048_576 };
  const out: Result = {};
  // Edits stay unstored on A for 2 s, so B's first sync depends on A's answer.
  const env = { COLLAB_PERSIST_DEBOUNCE_MS: '2000', COLLAB_PERSIST_MAX_DEBOUNCE_MS: '4000' };
  for (const [rate, senders] of [
    [0, 1],
    [200, 1],
    [200, 64],
    [1_000, 64],
  ] as const) {
    out[`${rate}/s from ${senders} sender${senders > 1 ? 's' : ''}`] = await withCluster(
      ctx,
      2,
      async (cluster) => {
        const [a, b] = cluster.instances as [Instance, Instance];
        const pub = new Redis(REDIS_URL);
        const ids = Array.from({ length: senders }, () => randomBytes(16));
        const seqs = ids.map(() => 0);
        let stop = false;
        let sent = 0;
        const trials = 8;
        const answered: number[] = [];
        let unanswered = 0;
        const before = await allMetrics(cluster.instances);
        // The holder's CPU and event loop while the flood is on (not between trials).
        let floodCpuMs = 0;
        let floodWallMs = 0;
        let floodEldMax = 0;
        let floodElu = 0;
        const cpuOf = (m: Metrics) => (m.process?.cpuUserMs ?? 0) + (m.process?.cpuSystemMs ?? 0);
        for (let t = 0; t < trials; t++) {
          const doc = await newDoc(ctx.backend);
          const room = a.room(doc.workspaceId, doc.documentId);
          const writer = await connect(ctx.backend, a, doc);
          writer.type(`unstored ${t} `.repeat(2_000), 0); // ≈ 20 KB, not stored for 2 s
          await sleep(100);
          const flood = (async () => {
            if (rate === 0) return;
            const every = 1000 / rate;
            let next = performance.now();
            while (!stop) {
              const i = sent % senders;
              const msg = sealEnvelope(
                {
                  type: MessageType.SYNC_REQUEST,
                  senderId: ids[i]!,
                  seq: ++seqs[i]!,
                  sentAt: Date.now(),
                  room,
                  payload: encodeSyncRequest(new Uint8Array([0])),
                },
                key,
                channelFor(room),
                limits,
              );
              void pub.publish(channelFor(room), msg);
              sent++;
              next += every;
              const wait = next - performance.now();
              if (wait > 0) await sleep(wait);
            }
          })();
          const floodStart = await a.metrics(); // opens the holder's event-loop window
          const floodT0 = performance.now();
          await sleep(300); // the flood is on before B opens the document
          const t0 = performance.now();
          const reader = await connect(ctx.backend, b, doc);
          // Synced as soon as it shows A's unstored text: B's catch-up was answered in time.
          const ok = contentString(reader.doc).includes(`unstored ${t}`);
          if (ok) answered.push(performance.now() - t0);
          else unanswered++;
          const floodEnd = await a.metrics();
          floodCpuMs += cpuOf(floodEnd) - cpuOf(floodStart);
          floodWallMs += performance.now() - floodT0;
          floodEldMax = Math.max(floodEldMax, floodEnd.process?.eventLoopDelayMs?.max ?? 0);
          floodElu += (floodEnd.process?.eventLoopUtilization ?? 0) / trials;
          stop = true;
          await flood;
          stop = false;
          await reader.disconnect();
          await writer.disconnect();
        }
        const after = await allMetrics(cluster.instances);
        await pub.quit();
        return {
          floodMessages: sent,
          firstSyncAnswered: `${answered.length}/${trials}`,
          openWithAnswerMs: percentiles(answered),
          unanswered,
          holderCpuPercentDuringFlood: round((floodCpuMs / floodWallMs) * 100),
          holderEventLoopUtilizationDuringFlood: round(floodElu, 3),
          holderEventLoopDelayMaxMs: floodEldMax,
          repliesSentByB: counterDelta(
            before.slice(1),
            after.slice(1),
            (m) => m.fanout?.syncRepliesSent ?? 0,
          ),
          repliesSent: counterDelta(
            before.slice(0, 1),
            after.slice(0, 1),
            (m) => m.fanout?.syncRepliesSent ?? 0,
          ),
          initialSyncTimeoutsOnB: counterDelta(
            before.slice(1),
            after.slice(1),
            (m) => m.fanout?.initialSyncTimeouts ?? 0,
          ),
          syncRetriesOnB: counterDelta(
            before.slice(1),
            after.slice(1),
            (m) => m.fanout?.syncRetries ?? 0,
          ),
        };
      },
      { env },
    );
  }
  return out;
}

/** Opens clients with bounded concurrency (thousands of connections). */
async function openMany<T>(items: T[], limit: number, open: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) await open(items[next++]!);
    }),
  );
}

/**
 * Scale (plan §5.2): `scaleDocs` documents, each open on both instances, `scaleClientsPerDoc`
 * clients per document split between them; one edit per document every 10 s. Memory, CPU,
 * propagation and acknowledgement at that size.
 */
export async function scale(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  // Periodic re-checks off: with thousands of sessions they are thousands of authorizations a
  // minute to the fake backend, which runs in this (busy) process.
  const env = { COLLAB_RECHECK_INTERVAL_MS: '0' };
  return withCluster(
    ctx,
    2,
    async (cluster) => {
      const prop = new Propagation();
      const docs: Doc[] = [];
      for (let d = 0; d < p.scaleDocs; d++) docs.push(await newDoc(ctx.backend));
      const clients: TestClient[][] = docs.map(() => []);
      const t0 = performance.now();
      const slots = docs.flatMap((_, d) =>
        Array.from({ length: p.scaleClientsPerDoc }, (_, i) => ({ d, i })),
      );
      // The fake backend runs in this process beside thousands of clients: an authorization that
      // takes longer than the server's 5 s timeout is refused as `unavailable`, and the client
      // retries (as the web client does). Counted.
      let openRetries = 0;
      let opened = 0;
      const openLog: string[] = [];
      const harnessElu = { last: perf.eventLoopUtilization() };
      const progress = setInterval(() => {
        void allMetrics(cluster.instances).then((m) => {
          const now = perf.eventLoopUtilization();
          const h = perf.eventLoopUtilization(now, harnessElu.last);
          harnessElu.last = now;
          const line =
            `${round((performance.now() - t0) / 1000)} s: ${opened} open, retries ${openRetries}; ` +
            `harness ELU ${round(h.utilization, 2)}; instances ` +
            m
              .map(
                (x) =>
                  `ELU ${x.process?.eventLoopUtilization} rss ${x.process?.rssMiB} docs ${x.documents}`,
              )
              .join(' | ');
          openLog.push(line);
          console.log(`    ${line}`);
        });
      }, 5_000);
      await openMany(slots, ctx.profile.mode === 'process' ? 10 : 25, async ({ d, i }) => {
        for (let attempt = 1; ; attempt++) {
          try {
            clients[d]!.push(await connect(ctx.backend, cluster.instances[i % 2]!, docs[d]!));
            opened++;
            return;
          } catch (e) {
            if (attempt >= 5 || !/unavailable/.test((e as Error).message)) throw e;
            openRetries++;
            await sleep(1_000 * attempt);
          }
        }
      });
      clearInterval(progress);
      const openSeconds = round((performance.now() - t0) / 1000);
      for (const cs of clients) {
        cs[0]!.type('seed ', 0);
      }
      const seedDeadline = performance.now() + 120_000;
      const has = (c: TestClient) => contentString(c.doc).includes('seed ');
      while (performance.now() < seedDeadline && !clients.flat().every(has)) await sleep(200);
      if (!clients.flat().every(has)) {
        // Diagnose before failing: which clients, which instance, same instance as the writer?
        const lacking = clients.flatMap((cs) =>
          cs
            .filter((c) => !has(c))
            .map((c) => ({
              sameInstanceAsWriter: c.url === cs[0]!.url,
              writerAcked: cs[0]!.persistedAll(),
              state: c.state,
              synced: c.synced,
              peersWithIt: cs.filter(has).length,
            })),
        );
        const health = await Promise.all(
          cluster.instances.map((i) =>
            fetch(`${i.httpUrl}/health`)
              .then((r) => r.json())
              .catch((e: Error) => e.message),
          ),
        );
        const m = await allMetrics(cluster.instances);
        // For a few affected documents: is the edit stored? Does a fresh client get it?
        const probes: unknown[] = [];
        for (let d = 0; d < clients.length && probes.length < 5; d++) {
          const cs = clients[d]!;
          if (cs.every(has)) continue;
          const stored = contentString(await storedState(docs[d]!.documentId)).includes('seed ');
          const fresh: Record<string, boolean | string> = {};
          for (const [n, inst] of cluster.instances.entries()) {
            try {
              const f = await connect(ctx.backend, inst, docs[d]!);
              await sleep(500);
              fresh[`instance${n}${inst.url === cs[0]!.url ? '(writer)' : ''}`] = has(f);
              await f.disconnect();
            } catch (e) {
              fresh[`instance${n}`] = (e as Error).message;
            }
          }
          probes.push({
            doc: d,
            stored,
            fresh,
            writerUnacked: cs[0]!.unacked.length,
            writerText: contentString(cs[0]!.doc),
          });
        }
        console.log(`    probes ${JSON.stringify(probes)}`);
        for (const [n, i] of cluster.instances.entries()) {
          const counts = new Map<string, number>();
          for (const line of i.output ?? []) {
            const msg = /"msg":"([^"]+)"/.exec(line)?.[1] ?? line.slice(0, 80);
            counts.set(msg, (counts.get(msg) ?? 0) + 1);
          }
          console.log(
            `    instance ${n} log messages: ${JSON.stringify([...counts]).slice(0, 3000)}`,
          );
          const lines = i.output ?? [];
          let shown = 0;
          for (let k = 0; k < lines.length && shown < 2; k++) {
            if (!lines[k]!.includes('closing connection')) continue;
            shown++;
            console.log(`    instance ${n} excerpt:\n${lines.slice(k, k + 12).join('\n')}`);
          }
          const revocation = lines.filter((l) => /revocation|heartbeat/i.test(l)).slice(0, 5);
          console.log(`    instance ${n} revocation lines: ${revocation.join('\n')}`);
        }
        console.log(
          `    seed missing on ${lacking.length} clients: ${JSON.stringify(lacking.slice(0, 8))}; ` +
            `health ${JSON.stringify(health)}; fanout ${JSON.stringify(m.map((x) => x.fanout))}`.slice(
              0,
              3000,
            ),
        );
      }
      for (const cs of clients) for (const c of cs) prop.watch(c);
      await sleep(ctx.settleMs);
      const before = await allMetrics(cluster.instances);
      const sampler = newSampler(ctx, cluster.instances);
      await sampler.start();
      const redis = new RedisUsage();
      await redis.begin();
      // One writer per document (its first client), one edit every 10 s each.
      const writers = clients.map((cs) => ({ write: prop.writer(cs[0]!, cs.length - 1), seq: 0 }));
      const end = performance.now() + p.seconds * 1000;
      let edits = 0;
      await Promise.all(
        writers.map(async (w) => {
          await sleep(Math.random() * 10_000);
          while (performance.now() < end) {
            w.write(++w.seq);
            edits++;
            await sleep(5_000 + Math.random() * 10_000);
          }
        }),
      );
      const redisUsage = await redis.end();
      const drained = await drainReport(docs, clients, 120_000);
      await sleep(ctx.settleMs);
      const usage = await sampler.stop();
      const after = await allMetrics(cluster.instances);
      const result: Result = {
        documentsPerInstance: p.scaleDocs,
        connectionsPerInstance: (p.scaleDocs * p.scaleClientsPerDoc) / 2,
        openSeconds,
        openRetries,
        edits,
        propagationMs: prop.report(),
        ackMs: prop.acks(),
        drained,
        converged: await converged(clients),
        usage,
        redis: redisUsage,
        seedMissingOnClients: clients.flat().filter((c) => !contentString(c.doc).includes('seed '))
          .length,
        closedByServer: after.map((m) => m.connectionsClosed),
        refused: after.map((m) => m.connectionsRefused),
        documentsOpen: after.map((m) => m.documents),
        connections: after.map((m) => m.connections),
        appendsPerEdit: round(counterDelta(before, after, (m) => m.persisted ?? 0) / edits, 2),
        readBacks: counterDelta(before, after, (m) => m.fanout?.readBacks ?? 0),
      };
      await openMany(clients.flat(), 50, (c) => c.disconnect().catch(() => {}));
      return result;
    },
    { env },
  );
}

/**
 * One busy document (plan §5.2): `busyEditors` editors and `busyReaders` readers across two
 * instances; each editor types once a second.
 */
export async function busyDocument(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 2, async (cluster) => {
    const prop = new Propagation();
    const doc = await newDoc(ctx.backend);
    const editors: TestClient[] = [];
    const readers: TestClient[] = [];
    const slots = Array.from({ length: p.busyEditors + p.busyReaders }, (_, i) => i);
    await openMany(slots, 20, async (i) => {
      const c = await connect(ctx.backend, cluster.instances[i % 2]!, doc);
      (i < p.busyEditors ? editors : readers).push(c);
    });
    const all = [...editors, ...readers];
    await seed(all);
    for (const c of all) prop.watch(c);
    await sleep(ctx.settleMs);
    const before = await allMetrics(cluster.instances);
    const sampler = newSampler(ctx, cluster.instances);
    await sampler.start();
    const redis = new RedisUsage();
    await redis.begin();
    // steadyWriting gives every listed client a writer; receivers are all other clients.
    const writers = editors.map((c) => ({ write: prop.writer(c, all.length - 1), seq: 0 }));
    const end = performance.now() + (p.seconds / 2) * 1000;
    let edits = 0;
    await Promise.all(
      writers.map(async (w) => {
        await sleep(Math.random() * 1000);
        while (performance.now() < end) {
          w.write(++w.seq);
          edits++;
          await sleep(500 + Math.random() * 1000);
        }
      }),
    );
    const redisUsage = await redis.end();
    await drain([all]);
    await sleep(ctx.settleMs);
    const usage = await sampler.stop();
    const after = await allMetrics(cluster.instances);
    const result: Result = {
      editors: p.busyEditors,
      readers: p.busyReaders,
      edits,
      propagationMs: prop.report(),
      ackMs: prop.acks(),
      converged: await converged([all]),
      usage,
      redis: redisUsage,
      appendsPerEdit: round(counterDelta(before, after, (m) => m.persisted ?? 0) / edits, 2),
    };
    await closeAll([all]);
    return result;
  });
}

/** Authorize calls: how many, the most in any 100 ms, and first to last. */
function authorizeRate(calls: { at: number }[]): {
  calls: number;
  peakPer100ms: number;
  spreadMs: number;
} {
  if (calls.length === 0) return { calls: 0, peakPer100ms: 0, spreadMs: 0 };
  const at = calls.map((c) => c.at).sort((a, b) => a - b);
  let peak = 0;
  for (let i = 0, j = 0; i < at.length; i++) {
    while (at[i]! - at[j]! >= 100) j++;
    peak = Math.max(peak, i - j + 1);
  }
  return { calls: at.length, peakPer100ms: peak, spreadMs: round(at.at(-1)! - at[0]!) };
}

/**
 * Redis lost by every instance at once, then back (M6): several instances recover together. How far
 * apart do they come back, how much catch-up traffic does that cause, are catch-up replies
 * throttled away, does any instance run a recovery twice or trip its watchdog afterwards, does
 * health say `ok` before an instance is caught up, and is anything acknowledged lost?
 */
export async function redisRecovery(ctx: Ctx): Promise<Result> {
  const p = ctx.profile;
  return withCluster(
    ctx,
    p.recoveryInstances,
    async (cluster) => {
      const instances = cluster.instances;
      const prop = new Propagation();
      const { docs, clients } = await openDocs(
        ctx,
        instances,
        p.recoveryDocs,
        instances.length,
        prop,
      );
      const writing = steadyWriting(clients, prop, 0.5, p.outageSeconds + 12);
      await sleep(2_000);
      for (const i of instances) i.proxy!.cut();
      const cutAt = performance.now();
      await sleep(p.outageSeconds * 1000);
      // A marker per document on each instance, typed just before Redis returns: they reach the
      // other instances only through the recovery.
      const markers = clients.map((cs, d) =>
        cs.map((c, k) => {
          c.type(`<r${d}.${k}>`, 0);
          return `<r${d}.${k}>`;
        }),
      );
      const before = await allMetrics(instances);
      for (const i of instances) i.proxy!.restore();
      const restoredAt = performance.now();
      const recoveredMs: (number | undefined)[] = instances.map(() => undefined);
      const okMs: (number | undefined)[] = instances.map(() => undefined);
      let okBeforeRecovered = 0;
      const deadline = restoredAt + 120_000;
      let markersMs: number | undefined;
      while (performance.now() < deadline) {
        const t = performance.now() - restoredAt;
        await Promise.all(
          instances.map(async (inst, k) => {
            const [m, h] = await Promise.all([
              inst.metrics(),
              fetch(`${inst.httpUrl}/health`).then(
                (r) => r.json() as Promise<{ fanout?: { state?: string } }>,
              ),
            ]);
            const back = (m.fanout?.resubscribes ?? 0) > (before[k]!.fanout?.resubscribes ?? 0);
            if (back) recoveredMs[k] ??= round(t);
            if (h.fanout?.state === 'ok') {
              if (!back) okBeforeRecovered++;
              else okMs[k] ??= round(t);
            }
          }),
        );
        if (
          markersMs === undefined &&
          clients.every((cs, d) =>
            cs.every((c) => markers[d]!.every((mk) => contentString(c.doc).includes(mk))),
          )
        ) {
          markersMs = round(performance.now() - restoredAt);
        }
        if (markersMs !== undefined && okMs.every((x) => x !== undefined)) break;
        await sleep(20);
      }
      const edits = await writing;
      await drain(clients);
      // Afterwards, quiet: watchdog resets or bus losses now would be false alarms.
      const settled = await allMetrics(instances);
      await sleep(15_000);
      const later = await allMetrics(instances);
      const after = settled;
      let missing = 0;
      for (let d = 0; d < docs.length; d++) {
        const stored = contentString(await storedState(docs[d]!.documentId));
        for (const m of contentString(clients[d]![0]!.doc).matchAll(/\[\d+\.\d+\]|<r\d+\.\d+>/g)) {
          if (!stored.includes(m[0])) missing++;
        }
      }
      const delta = (f: (m: Metrics) => number) => counterDelta(before, after, f);
      const recovered = recoveredMs.filter((x): x is number => x !== undefined);
      const result: Result = {
        instances: instances.length,
        documents: docs.length,
        clients: clients.flat().length,
        outageSeconds: round((restoredAt - cutAt) / 1000),
        edits,
        recoveredMs,
        recoverySpreadMs: recovered.length
          ? round(Math.max(...recovered) - Math.min(...recovered))
          : null,
        healthOkMs: okMs,
        healthOkBeforeRecovered: okBeforeRecovered,
        markersEverywhereMs: markersMs ?? null,
        converged: await converged(clients),
        missingFromDatabase: missing,
        resubscribesPerInstance: after.map(
          (m, k) => (m.fanout?.resubscribes ?? 0) - (before[k]!.fanout?.resubscribes ?? 0),
        ),
        resubscribeFailures: delta((m) => m.fanout?.resubscribeFailures ?? 0),
        syncRequests: delta((m) => m.fanout?.syncRequestsSent ?? 0),
        syncReplies: delta((m) => m.fanout?.syncRepliesSent ?? 0),
        syncRepliesThrottled: delta((m) => m.fanout?.syncRepliesThrottled ?? 0),
        syncRetries: delta((m) => m.fanout?.syncRetries ?? 0),
        syncRepairs: delta((m) => m.fanout?.syncRepairs ?? 0),
        readBackRepairs: delta((m) => m.fanout?.readBackRepairs ?? 0),
        falseAlarmsAfterRecovery: {
          watchdogResets: counterDelta(settled, later, (m) => m.fanout?.watchdogResets ?? 0),
          busLost: counterDelta(settled, later, (m) => m.fanout?.busLost ?? 0),
          resubscribes: counterDelta(settled, later, (m) => m.fanout?.resubscribes ?? 0),
        },
        propagationMs: prop.report(),
      };
      await closeAll(clients);
      return result;
    },
    { proxyAll: true },
  );
}

/**
 * §5.2 "reconnection after an instance dies", at load (M6): `killClients` clients on one instance
 * (two per document), each document also open on a survivor; the victim is killed and its clients
 * move to the two survivors. `immediate`: all at once, and a failed handshake is retried at once.
 * `client`: as the web client, the provider's one-second pause plus `reconnectDelayMs(attempt)`,
 * the attempt growing with each failed handshake. Reports time to resynced (target: 95 % within
 * 10 s, all within 35 s), the authorize rate the backend sees, the survivors' load, and losses.
 */
export async function instanceKillAtLoad(
  ctx: Ctx,
  policy: 'immediate' | 'client',
): Promise<Result> {
  const p = ctx.profile;
  return withCluster(ctx, 3, async (cluster) => {
    const [victim, ...survivors] = cluster.instances as [Instance, Instance, Instance];
    const docsCount = Math.max(1, Math.round(p.killClients / 2));
    const docs: Doc[] = [];
    for (let d = 0; d < docsCount; d++) docs.push(await newDoc(ctx.backend));
    const onVictim: { c: TestClient; d: number; token: string }[] = [];
    const watchers: TestClient[] = [];
    const slots = docs.flatMap((_, d) => [0, 1, 2].map((i) => ({ d, i })));
    const openedAt = performance.now();
    await openMany(slots, ctx.profile.mode === 'process' ? 10 : 25, async ({ d, i }) => {
      if (i < 2) onVictim.push({ c: await connect(ctx.backend, victim, docs[d]!), d, token: '' });
      else watchers[d] = await connect(ctx.backend, survivors[d % 2]!, docs[d]!);
    });
    const openMs = round(performance.now() - openedAt);
    // One edit per victim client, unsaved at the kill for some: carried over and resent.
    onVictim.forEach((v, k) => {
      v.token = `[${v.d}.${k}]`;
      v.c.type(v.token, 0);
    });
    await sleep(300);
    const sampler = newSampler(ctx, survivors);
    await sampler.start();
    const callsBefore = ctx.backend.calls.length;
    await victim.kill();
    const killedAt = performance.now();
    const resynced: number[] = [];
    let failedHandshakes = 0;
    const failureReasons: Record<string, number> = {};
    let gaveUp = 0;
    await Promise.all(
      onVictim.map(async (v, k) => {
        const target = survivors[k % 2]!;
        for (let attempt = 0; ; attempt++) {
          if (policy === 'client')
            await sleep((attempt === 0 ? 1_000 : 0) + reconnectDelayMs(attempt));
          try {
            v.c = await reconnect(v.c, target, docs[v.d]!);
            resynced.push(performance.now() - killedAt);
            return;
          } catch (e) {
            failedHandshakes++;
            const why = (e as Error).message.replace(/ of ws:\S+/, '').slice(0, 60);
            failureReasons[why] = (failureReasons[why] ?? 0) + 1;
            if (performance.now() - killedAt > 60_000) {
              gaveUp++;
              return;
            }
          }
        }
      }),
    );
    const usage = await sampler.stop();
    const authorize = authorizeRate(ctx.backend.calls.slice(callsBefore));
    const sorted = [...resynced].sort((a, b) => a - b);
    const within = (ms: number) =>
      round((sorted.filter((t) => t <= ms).length / onVictim.length) * 100);
    // Every edit typed on the victim reached the database through the survivors.
    await sleep(ctx.settleMs + 1_000);
    let missing = 0;
    for (let d = 0; d < docs.length; d++) {
      const stored = contentString(await storedState(docs[d]!.documentId));
      for (const v of onVictim.filter((x) => x.d === d)) if (!stored.includes(v.token)) missing++;
    }
    const result: Result = {
      policy,
      clientsOnVictim: onVictim.length,
      openMs,
      resyncedMs: percentiles(resynced),
      resyncedWithin10sPercent: within(10_000),
      resyncedWithin35sPercent: within(35_000),
      failedHandshakes,
      failureReasons,
      gaveUp,
      authorizeCalls: authorize.calls,
      authorizePeakPer100ms: authorize.peakPer100ms,
      authorizePeakPerSecond: authorizePeakPerSecond(ctx.backend.calls.slice(callsBefore)),
      authorizeSpreadMs: authorize.spreadMs,
      missingFromDatabase: missing,
      survivors: usage,
    };
    for (const v of onVictim) await v.c.disconnect().catch(() => {});
    for (const w of watchers) await w?.disconnect().catch(() => {});
    return result;
  });
}

function authorizePeakPerSecond(calls: { at: number }[]): number {
  const at = calls.map((c) => c.at).sort((a, b) => a - b);
  let peak = 0;
  for (let i = 0, j = 0; i < at.length; i++) {
    while (at[i]! - at[j]! >= 1_000) j++;
    peak = Math.max(peak, i - j + 1);
  }
  return peak;
}
