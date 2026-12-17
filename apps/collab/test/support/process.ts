import { type ChildProcess, spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { roomName } from '../../src/rooms.js';
import { COLLAB_URL, REDIS_URL } from './db.js';
import { AUDIENCE, ISSUER, SERVICE_TOKEN, type FakeBackend } from './fake-backend.js';

/**
 * A collab server in its own operating-system process (Phase 5 M4), started from the sources
 * with tsx, so a test can end it the hard way: `kill()` is SIGKILL on Linux and a forced
 * TerminateProcess on Windows (where even SIGTERM is forced, so graceful restarts are tested
 * in process). Nothing in the process runs afterwards: no shutdown hook, no
 * final store, no `INSTANCE_LEAVING`, unflushed socket buffers lost. That is a crash.
 */
export interface CollabProcess {
  url: string;
  httpUrl: string;
  pid: number;
  room: (workspaceId: string, documentId: string) => string;
  /** The last lines it logged (JSON), for diagnostics. */
  output: string[];
  /** Forced termination: a crash, not a shutdown. Resolves once the process is gone. */
  kill(): Promise<void>;
  exited: Promise<number | null>;
}

const COLLAB_DIR = fileURLToPath(new URL('../..', import.meta.url));

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function spawnCollab(
  backend: FakeBackend,
  env: Record<string, string> = {},
): Promise<CollabProcess> {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: COLLAB_DIR,
    env: {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      NODE_ENV: 'test',
      COLLAB_PORT: String(port),
      COLLAB_HOST: '127.0.0.1',
      COLLAB_DATABASE_URL: COLLAB_URL,
      REDIS_URL,
      BACKEND_URL: backend.url,
      COLLAB_SERVICE_TOKEN: SERVICE_TOKEN,
      JWT_ISSUER: ISSUER,
      JWT_AUDIENCE: AUDIENCE,
      COLLAB_PERSIST_DEBOUNCE_MS: '50',
      COLLAB_PERSIST_MAX_DEBOUNCE_MS: '200',
      COLLAB_RECHECK_INTERVAL_MS: '0',
      COLLAB_DEGRADED_RECHECK_INTERVAL_MS: '0',
      COLLAB_FANOUT: 'on',
      COLLAB_FANOUT_REMOTE_STORE_DELAY_MS: '0',
      COLLAB_FANOUT_INITIAL_SYNC_MS: '1000',
      LOG_LEVEL: 'info',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output: string[] = [];
  const keep = (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) if (line.trim()) output.push(line);
    if (output.length > 20_000) output.splice(0, output.length - 20_000);
  };
  child.stdout!.on('data', keep);
  child.stderr!.on('data', keep);
  const exited = new Promise<number | null>((resolve) =>
    child.once('exit', (code) => resolve(code)),
  );
  const httpUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`collab process exited early (${child.exitCode}):\n${output.join('\n')}`);
    }
    try {
      const res = await fetch(`${httpUrl}/health`);
      if (res.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`collab process never became healthy:\n${output.join('\n')}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url: `ws://127.0.0.1:${port}`,
    httpUrl,
    pid: child.pid!,
    room: roomName,
    output,
    exited,
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}
