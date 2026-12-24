import { asNumber, asString } from '../http.js';
import { localDate } from '../sync.js';
import type { SourceSitting } from './types.js';

export function splitAcrossDays(
  bookId: string,
  sessionId: string,
  startedAt: number | null,
  endedAt: number,
  durationSeconds: number,
): readonly SourceSitting[] {
  const totalSeconds = Math.round(durationSeconds);

  if (totalSeconds <= 0) {
    return [];
  }

  const startMs = startedAt !== null && startedAt < endedAt ? startedAt : endedAt;
  const startDay = localDate(startMs);
  const endDay = localDate(endedAt);

  if (startDay === endDay) {
    return [{ bookId, sittingId: sessionId, date: endDay, seconds: totalSeconds, updatedAt: endedAt }];
  }

  const slices: { date: string; spanMs: number }[] = [];
  let cursor = startMs;

  while (cursor < endedAt) {
    const current = new Date(cursor);
    const nextMidnight = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1).getTime();
    const sliceEnd = Math.min(endedAt, nextMidnight);
    const spanMs = Math.max(0, sliceEnd - cursor);

    if (spanMs > 0) {
      slices.push({ date: localDate(cursor), spanMs });
    }

    if (sliceEnd <= cursor) {
      break;
    }

    cursor = sliceEnd;
  }

  const totalSpan = slices.reduce((sum, slice) => sum + slice.spanMs, 0);

  if (totalSpan <= 0 || slices.length === 0) {
    return [{ bookId, sittingId: sessionId, date: endDay, seconds: totalSeconds, updatedAt: endedAt }];
  }

  const allocated = slices.map((slice) => ({
    date: slice.date,
    spanMs: slice.spanMs,
    seconds: Math.floor((totalSeconds * slice.spanMs) / totalSpan),
  }));
  let remainder = totalSeconds - allocated.reduce((sum, entry) => sum + entry.seconds, 0);
  const largestFirst = [...allocated].sort((a, b) => b.spanMs - a.spanMs);

  for (const entry of largestFirst) {
    if (remainder <= 0) {
      break;
    }

    entry.seconds++;
    remainder--;
  }

  return allocated
    .filter((entry) => entry.seconds > 0)
    .map((entry) => ({
      bookId,
      sittingId: `${sessionId}:${entry.date}`,
      date: entry.date,
      seconds: entry.seconds,
      updatedAt: endedAt,
    }));
}

export function idString(value: unknown): string | null {
  const num = asNumber(value);

  if (num !== null) {
    return String(num);
  }

  return asString(value);
}

export function parseIsoMs(value: unknown): number | null {
  const text = asString(value);

  if (text === null) {
    return null;
  }

  const parsed = Date.parse(text);

  return Number.isNaN(parsed) ? null : parsed;
}

export function wholeSeconds(value: number | null): number | null {
  const seconds = Math.round(value ?? 0);

  return seconds > 0 ? seconds : null;
}

export function clamp(fraction: number): number {
  return Math.min(1, Math.max(0, fraction));
}

export interface FileSpot {
  readonly index: number;
  readonly offset: number;
}

export function spotInFiles(lengths: readonly number[], fraction: number): FileSpot | null {
  if (lengths.length === 0 || lengths.some((length) => length <= 0)) {
    return null;
  }

  let left = lengths.reduce((sum, length) => sum + length, 0) * clamp(fraction);

  for (const [index, length] of lengths.entries()) {
    if (left < length || index === lengths.length - 1) {
      return { index, offset: Math.min(left, length) };
    }

    left -= length;
  }

  return null;
}

export function isoDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 'YYYY-MM-DD'.length);
}
