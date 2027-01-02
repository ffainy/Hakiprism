/**
 * Windows-safe atomic file writes with synchronous backoff retry for transient
 * lock errors (EPERM / EBUSY / EACCES) when replacing config/state files.
 */

import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const RETRYABLE_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy-wait only if Atomics.wait is disallowed on the host thread
    }
  }
}

export function writeFileAtomicSync(
  filePath,
  content,
  { encoding = 'utf8', retries = 4, baseDelayMs = 15 } = {},
) {
  mkdirSync(dirname(filePath), { recursive: true });
  const rand = Math.random().toString(16).slice(2, 8);
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  writeFileSync(tmpFile, content, encoding);

  let lastErr = null;
  const maxAttempts = Math.max(1, Math.floor(retries) + 1);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(tmpFile, filePath);
      return filePath;
    } catch (err) {
      lastErr = err;
      const code = err?.code || '';
      if (!RETRYABLE_LOCK_CODES.has(code) || attempt >= maxAttempts - 1) {
        break;
      }
      sleepSyncMs(baseDelayMs * 2 ** attempt);
    }
  }

  try {
    unlinkSync(tmpFile);
  } catch {
    // Ignore cleanup errors on failed temp file removal
  }
  throw lastErr;
}
