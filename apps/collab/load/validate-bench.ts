import { documentContentModel } from '@syncspace/shared/editor';
import * as Y from 'yjs';
import { validateUpdate } from '../src/content/validate-update.js';
import { percentiles, round } from './lib.js';

/**
 * Validation cost of large and adversarial updates (Phase 5 M5), on this machine:
 *
 *   npx tsx load/validate-bench.ts
 *
 * Each shape is built near the 1 MiB update limit, validated against an empty document (what a
 * peer or a server does with a first large update) 15 times after 3 warm-up runs. Validation is
 * synchronous: its time is time the event loop is blocked. Applying the update (Yjs) is timed
 * separately for comparison.
 */

const model = documentContentModel();
const LIMIT = 1_048_576;

type Build = (frag: Y.XmlFragment) => void;

function paragraph(text: Y.XmlText): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [text]);
  return p;
}

const shapes: Record<string, Build> = {
  // One paragraph of plain text.
  'plain text, one paragraph': (frag) => {
    frag.insert(0, [paragraph(new Y.XmlText('x'.repeat(1_000_000)))]);
  },
  // The M2 case: 200 paragraphs of 5 000 characters, bold and italic.
  'marked paragraphs (M2 case)': (frag) => {
    for (let i = 0; i < 200; i++) {
      const t = new Y.XmlText();
      t.insert(0, 'x'.repeat(5_000), { bold: {}, italic: {} });
      frag.insert(frag.length, [paragraph(t)]);
    }
  },
  // Many tiny paragraphs (one element and one text each): sizes up to the update limit, to see
  // how the cost grows.
  ...Object.fromEntries(
    [4_000, 8_000, 16_000].map((n) => [
      `many small paragraphs ×${n}`,
      (frag: Y.XmlFragment) => {
        const ps: Y.XmlElement[] = [];
        for (let i = 0; i < n; i++) ps.push(paragraph(new Y.XmlText('y'.repeat(20))));
        frag.insert(0, ps);
      },
    ]),
  ),
  // Formatting that changes on every character: one item per character.
  ...Object.fromEntries(
    [5_000, 10_000, 20_000].map((n) => [
      `formatting changing every character ×${n}`,
      (frag: Y.XmlFragment) => {
        const t = new Y.XmlText();
        frag.insert(0, [paragraph(t)]);
        const delta = [];
        for (let i = 0; i < n; i++) {
          delta.push({ insert: 'z', attributes: i % 2 ? { bold: {} } : { italic: {} } });
        }
        t.applyDelta(delta); // one pass (inserting one by one is quadratic to build)
      },
    ]),
  ),
  // Lists nested as deep as the editor allows a client to send (no depth rule: 200 levels).
  'deeply nested lists': (frag) => {
    let parent: Y.XmlFragment | Y.XmlElement = frag;
    for (let depth = 0; depth < 200; depth++) {
      const list = new Y.XmlElement('bulletList');
      const item = new Y.XmlElement('listItem');
      item.insert(0, [paragraph(new Y.XmlText('n'.repeat(4_000)))]);
      list.insert(0, [item]);
      parent.insert(parent.length, [list]);
      parent = item;
    }
  },
};

function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

function main(): void {
  console.log('shape | bytes | validate p50 / p95 ms | MB/s | apply p50 ms | verdict');
  for (const [name, build] of Object.entries(shapes)) {
    const source = new Y.Doc();
    source.transact(() => build(source.getXmlFragment('default')));
    const update = Y.encodeStateAsUpdate(source);
    const validate: number[] = [];
    const apply: number[] = [];
    let verdict = '';
    for (let run = 0; run < 18; run++) {
      const target = new Y.Doc();
      let v: ReturnType<typeof validateUpdate> | undefined;
      const ms = time(() => {
        v = validateUpdate(target, update, model);
      });
      const a = time(() => Y.applyUpdate(target, update));
      if (run >= 3) {
        validate.push(ms);
        apply.push(a);
      }
      verdict = v!.ok ? 'accepted' : `refused (${v!.reason})`;
    }
    const pv = percentiles(validate);
    const pa = percentiles(apply);
    console.log(
      `${name} | ${update.byteLength}${update.byteLength > LIMIT ? ' (over the limit)' : ''} | ` +
        `${pv.p50} / ${pv.p95} | ${round(update.byteLength / 1e6 / (pv.p50 / 1000))} | ${pa.p50} | ${verdict}`,
    );
  }
}

main();
