/**
 * `startDaemon` + lock integration (ROADMAP P0.12).
 *
 * Bind to port 0 → ephemeral port; tmpdir lock path → no `~/.kimi` interference.
 * Tests share the assertion that the lock file appears alongside the listener
 * and vanishes on close, and that a second startDaemon raises DaemonLockedError.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pino } from 'pino';

import { DaemonLockedError, startDaemon, type LockContents, type RunningDaemon } from '../src';

let tmpDir: string;
let lockPath: string;
const running: RunningDaemon[] = [];

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'kimi-daemon-start-test-'));
  lockPath = join(tmpDir, 'lock');
});

afterEach(async () => {
  // Tear down every daemon spawned in the test in the order they were created.
  for (const r of running.splice(0)) {
    try {
      await r.close();
    } catch {
      // ignore
    }
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

function silentLogger() {
  return pino({ level: 'silent' });
}

describe('startDaemon — lock + healthz smoke', () => {
  it('acquires the lock and writes pid/port; close releases', async () => {
    const r = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      lockPath,
      logger: silentLogger(),
    });
    running.push(r);

    expect(existsSync(lockPath)).toBe(true);
    const stored = JSON.parse(readFileSync(lockPath, 'utf8')) as LockContents;
    expect(stored.pid).toBe(process.pid);
    expect(stored.port).toBe(0);

    expect(r.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    await r.close();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('second startDaemon with the same lockPath throws DaemonLockedError', async () => {
    const first = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      lockPath,
      logger: silentLogger(),
    });
    running.push(first);

    await expect(
      startDaemon({ host: '127.0.0.1', port: 0, lockPath, logger: silentLogger() }),
    ).rejects.toBeInstanceOf(DaemonLockedError);
  });

  it('close() is idempotent', async () => {
    const r = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      lockPath,
      logger: silentLogger(),
    });
    running.push(r);
    await r.close();
    await r.close(); // second call is a no-op (would throw on double-app.close otherwise)
    expect(existsSync(lockPath)).toBe(false);
  });
});
