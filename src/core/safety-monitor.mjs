/**
 * Zero-polling incremental scanner for Antigravity desktop & CLI glog files.
 *
 * Detects background safety precheck invocations (`sir_flash_lite`,
 * `severe_internal_risks_agy`, `agy_tool_safety`) and host background HTTP 429
 * (`RESOURCE_EXHAUSTED`) events, correlating 429s occurring on the same thread
 * within 10s of a safety precheck.
 *
 * Privacy & memory guardrails:
 * - Reads strictly in 64 KiB chunks with byte-offset + 4 KiB head SHA-256 checks.
 * - Drops/caps any single line above 16 KiB to prevent OOM.
 * - Keeps a bounded ring buffer of MAX_EVENTS = 4096 events.
 * - Sanitizes all snippets via `sanitizeErrorText` (no secrets, emails, or long raw bodies).
 */

import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { sanitizeErrorText } from './alerts.mjs';
import { getHostLogCandidates } from './paths.mjs';

const CHUNK_BYTES = 64 * 1024;
const HEAD_FP_BYTES = 4096;
const MAX_LINE_BYTES = 16 * 1024;
const MAX_EVENTS = 4096;
const CORRELATION_WINDOW_MS = 10_000;
const RECENT_RETURN_LIMIT = 20;

const GLOG_RE = /^(?:ERROR:\s*logging before google\.Init:\s*)?([IWEF])(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d+)\s+(\d+)\s+([^\]]+)\]\s*(.*)$/;
const SAFETY_STAGE2_RE = /\bsir_flash_lite\b/i;
const SAFETY_STAGE3_RE = /\bsevere_internal_risks_agy\b/i;
const TOOL_SAFETY_RE = /\bagy_tool_safety\b/i;
const RATE_LIMIT_RE = /\bRESOURCE_EXHAUSTED\b|\bHTTP\s*429\b|\bcode\s*429\b|\bResourceExhausted\b/i;
const SKIPPED_RE = /\bSKIPPED\b/i;
const PARENT_FAILED_RE = /\bparent\s*failed\b|\bparentFailed\b/i;
const UNSUPPORTED_TOOL_RE = /\bunsupported_tool\b/i;

const fileCursors = new Map(); // path -> { offset, size, headHash, remainder }
let eventRing = [];
let lastScanAt = 0;
let lastSummary = null;

export function resetSafetyMonitorState() {
  fileCursors.clear();
  eventRing = [];
  lastScanAt = 0;
  lastSummary = null;
}

function readHeadFingerprint(fd, size) {
  const len = Math.min(HEAD_FP_BYTES, size);
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  const bytesRead = readSync(fd, buf, 0, len, 0);
  return createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex').slice(0, 24);
}

function parseGlogTimestampMs(monthStr, dayStr, hourStr, minStr, secStr, fracStr, refYear) {
  const month = Number(monthStr) - 1;
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  const ms = Number(String(fracStr || '0').slice(0, 3).padEnd(3, '0'));
  const d = new Date(refYear, month, day, hour, min, sec, ms);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

function pushEvent(ev) {
  if (eventRing.length >= MAX_EVENTS) {
    eventRing.shift();
  }
  eventRing.push(ev);
}

function processLine(line, fileLabel, refYear) {
  if (!line || line.length > MAX_LINE_BYTES) return;
  const hasSafety =
    SAFETY_STAGE2_RE.test(line) || SAFETY_STAGE3_RE.test(line) || TOOL_SAFETY_RE.test(line);
  const hasRateLimit = RATE_LIMIT_RE.test(line);
  if (!hasSafety && !hasRateLimit) return;

  const m = GLOG_RE.exec(line);
  const tsMs = m ? parseGlogTimestampMs(m[2], m[3], m[4], m[5], m[6], m[7], refYear) : 0;
  const threadId = m ? m[8] : '';
  const source = m ? m[9].trim().slice(0, 64) : '';
  const msg = m ? m[10] : line;

  const cleanSnippet = sanitizeErrorText(msg.slice(0, 160));

  if (hasSafety) {
    let kind = 'safety';
    if (SAFETY_STAGE3_RE.test(line)) kind = 'stage3';
    else if (SAFETY_STAGE2_RE.test(line)) kind = 'stage2';
    else if (TOOL_SAFETY_RE.test(line)) kind = 'tool_safety';

    const tag = UNSUPPORTED_TOOL_RE.test(msg)
      ? 'unsupported_tool'
      : SKIPPED_RE.test(msg)
        ? 'skipped'
        : PARENT_FAILED_RE.test(msg)
          ? 'parent_failed'
          : '';

    pushEvent({
      kind,
      tsMs,
      threadId,
      source,
      file: fileLabel,
      tag,
      skipped: SKIPPED_RE.test(msg),
      parentFailed: PARENT_FAILED_RE.test(msg),
      correlatedWithSafety: false,
      snippet: cleanSnippet,
    });
  }

  if (hasRateLimit) {
    // Check whether the same thread saw a safety precheck within the correlation window
    let correlated = hasSafety;
    if (!correlated && threadId && tsMs > 0) {
      for (let i = eventRing.length - 1; i >= 0; i -= 1) {
        const prev = eventRing[i];
        if (prev.kind === 'rate_limit') continue;
        if (prev.tsMs > 0 && Math.abs(tsMs - prev.tsMs) > CORRELATION_WINDOW_MS) {
          if (tsMs > prev.tsMs) break;
          continue;
        }
        if (prev.threadId === threadId && prev.file === fileLabel) {
          correlated = true;
          break;
        }
      }
    }
    pushEvent({
      kind: 'rate_limit',
      tsMs,
      threadId,
      source,
      file: fileLabel,
      tag: correlated ? 'safety_429' : 'host_429',
      skipped: false,
      parentFailed: false,
      correlatedWithSafety: correlated,
      snippet: cleanSnippet,
    });
  }
}

function scanSingleFile(filePath, refYear) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;

  const fileLabel = basename(filePath);
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const headHash = readHeadFingerprint(fd, st.size);
    let cursor = fileCursors.get(filePath);

    // Reset offset on rotation, truncation, or changed header fingerprint
    if (
      !cursor ||
      st.size < cursor.offset ||
      (cursor.headHash && cursor.offset >= HEAD_FP_BYTES && headHash !== cursor.headHash)
    ) {
      // Remove stale events from this rotated file so counts stay accurate
      if (cursor) {
        eventRing = eventRing.filter((e) => e.file !== fileLabel);
      }
      cursor = { offset: 0, size: 0, headHash, remainder: '' };
    } else if (st.size === cursor.offset && headHash === cursor.headHash) {
      return true;
    }

    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = cursor.offset;
    let remainder = cursor.remainder || '';
    let droppingOversized = false;

    while (pos < st.size) {
      const toRead = Math.min(CHUNK_BYTES, st.size - pos);
      const bytesRead = readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;

      const text = buf.toString('utf8', 0, bytesRead);
      let lineStart = 0;
      while (true) {
        const nl = text.indexOf('\n', lineStart);
        if (nl === -1) {
          const tail = text.slice(lineStart);
          if (!droppingOversized) {
            if (remainder.length + tail.length > MAX_LINE_BYTES) {
              remainder = '';
              droppingOversized = true;
            } else {
              remainder += tail;
            }
          }
          break;
        }

        const seg = text.slice(lineStart, nl).replace(/\r$/, '');
        lineStart = nl + 1;

        if (droppingOversized) {
          droppingOversized = false;
          remainder = '';
          continue;
        }

        const fullLine = remainder ? remainder + seg : seg;
        remainder = '';
        if (fullLine.length <= MAX_LINE_BYTES) {
          processLine(fullLine, fileLabel, refYear);
        }
      }
    }

    fileCursors.set(filePath, {
      offset: pos,
      size: st.size,
      headHash,
      remainder: droppingOversized ? '' : remainder,
    });
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function scanHostSafetyLogs({
  force = false,
  maxAgeMs = 2000,
  nowMs = Date.now(),
  logPaths = null,
  windowMs = 24 * 3_600_000,
} = {}) {
  if (!force && lastSummary && nowMs - lastScanAt < maxAgeMs && !logPaths) {
    return lastSummary;
  }

  const paths = Array.isArray(logPaths) ? logPaths : getHostLogCandidates();
  const refYear = new Date(nowMs).getFullYear();
  let scannedFiles = 0;

  for (const p of paths) {
    if (scanSingleFile(p, refYear)) scannedFiles += 1;
  }

  const cutoffMs = windowMs > 0 ? nowMs - windowMs : 0;
  let stage2Count = 0;
  let stage3Count = 0;
  let toolSafetyCount = 0;
  let safetyRateLimitCount = 0;
  let hostRateLimitCount = 0;

  const recentEvents = [];
  for (let i = eventRing.length - 1; i >= 0; i -= 1) {
    const ev = eventRing[i];
    if (cutoffMs > 0 && ev.tsMs > 0 && ev.tsMs < cutoffMs) continue;
    if (ev.kind === 'stage2') stage2Count += 1;
    else if (ev.kind === 'stage3') stage3Count += 1;
    else if (ev.kind === 'tool_safety') toolSafetyCount += 1;
    else if (ev.kind === 'rate_limit') {
      if (ev.correlatedWithSafety) safetyRateLimitCount += 1;
      else hostRateLimitCount += 1;
    }
    if (recentEvents.length < RECENT_RETURN_LIMIT) {
      recentEvents.push({
        kind: ev.kind,
        tsMs: ev.tsMs,
        tag: ev.tag,
        correlatedWithSafety: ev.correlatedWithSafety,
        skipped: ev.skipped,
        parentFailed: ev.parentFailed,
        snippet: ev.snippet,
      });
    }
  }

  const summary = {
    available: scannedFiles > 0,
    scannedFiles,
    scannedAt: new Date(nowMs).toISOString(),
    windowMs,
    safetyTriggerCount: stage2Count + stage3Count + toolSafetyCount,
    stage2Count,
    stage3Count,
    toolSafetyCount,
    safetyRateLimitCount,
    hostRateLimitCount,
    recentEvents,
  };

  if (!logPaths) {
    lastScanAt = nowMs;
    lastSummary = summary;
  }
  return summary;
}
