/** Web Locks for tests (jsdom has none): shared and exclusive, `ifAvailable`, queued in order. */
type Mode = 'shared' | 'exclusive';
type Options = { mode?: Mode; ifAvailable?: boolean };
type Lock = { name: string; mode: Mode };

export function installLocks(): () => void {
  const held: Lock[] = [];
  const queue: { lock: Lock; go: () => void }[] = [];
  const free = (l: Lock) =>
    !held.some((h) => h.name === l.name && (h.mode === 'exclusive' || l.mode === 'exclusive'));
  const next = () => {
    for (const q of [...queue])
      if (free(q.lock)) {
        queue.splice(queue.indexOf(q), 1);
        held.push(q.lock);
        q.go();
      }
  };
  const request = async (name: string, ...rest: unknown[]) => {
    const run = rest.at(-1) as (lock: Lock | null) => unknown;
    const { mode = 'exclusive', ifAvailable } = (rest.length > 1 ? rest[0] : {}) as Options;
    const lock = { name, mode };
    if (ifAvailable && !free(lock)) return run(null);
    await new Promise<void>((go) => {
      queue.push({ lock, go });
      next();
    });
    try {
      return await run(lock);
    } finally {
      held.splice(held.indexOf(lock), 1);
      next();
    }
  };
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  return () => void Reflect.deleteProperty(navigator, 'locks');
}
