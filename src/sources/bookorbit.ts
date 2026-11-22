import { DAYS_KEPT, MS_PER_DAY } from '../constants.js';
import { asArray, asNumber, asString, field, HttpError, requestJson, type Fetch } from '../http.js';
import type { SourceAccess } from '../state.js';
import { localDate } from '../sync.js';
import { renewBookOrbit } from './bookorbitAccess.js';
import { SourceSignedOutError, type Source, type SourceBook, type SourceFormat, type SourceImage, type SourceProgress, type SourceSitting } from './types.js';

const SERVICE = 'BookOrbit';
const QUERY_PAGE_SIZE = 200;
const MAX_QUERY_PAGES = 50;
const PERCENT = 100;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const DEFAULT_IMAGE_TYPE = 'image/jpeg';
const FINISHED_STATUS = 'read';
const ACTIVE_STATUSES: readonly string[] = ['reading', 'rereading', FINISHED_STATUS];
const SETTLED_STATUSES: readonly string[] = ['want_to_read', 'on_hold', 'abandoned'];
const AUDIO_FORMATS: ReadonlySet<string> = new Set(['m4b', 'mp3', 'm4a', 'opus', 'ogg', 'flac', 'aac']);
const DAYS_PER_WEEK = 7;
const THURSDAY_OFFSET = 4;
const JAN_FOURTH = 4;

interface RawSitting {
  readonly bookId: string;
  readonly sessionId: string;
  readonly startedAt: number | null;
  readonly endedAt: number;
  readonly durationSeconds: number;
}

interface IsoWeek {
  readonly year: number;
  readonly week: number;
}

export class BookOrbitSource implements Source {
  readonly key = 'bo';
  readonly name = SERVICE;

  private renewing: Promise<boolean> | null = null;

  constructor(
    private readonly access: SourceAccess,
    private readonly libraries: readonly string[],
    private readonly fetcher: Fetch,
    private readonly remember: (access: SourceAccess) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  async progressSince(since: number): Promise<readonly SourceProgress[]> {
    const [items, recentSittings] = await Promise.all([this.queryActiveBooks(), this.fetchRawSittings(since)]);
    const latestSittingByBook = newestSittingPerBook(recentSittings);
    const seen = new Set<string>();
    const results: SourceProgress[] = [];

    for (const item of items) {
      const bookId = idString(field(item, 'id'));
      const libraryId = idString(field(item, 'libraryId'));

      if (bookId === null || !this.allowsLibrary(libraryId)) {
        continue;
      }

      seen.add(bookId);

      const progress = await this.progressForItem(bookId, item, latestSittingByBook.get(bookId) ?? null, since);

      if (progress !== null) {
        results.push(progress);
      }
    }

    for (const [bookId, sittingAt] of latestSittingByBook) {
      if (seen.has(bookId) || sittingAt <= since) {
        continue;
      }

      const progress = await this.progressForSittingOnlyBook(bookId, sittingAt);

      if (progress !== null) {
        results.push(progress);
      }
    }

    return results;
  }

  async sittingsSince(since: number): Promise<readonly SourceSitting[]> {
    const raw = await this.fetchRawSittings(since);

    return raw.flatMap((entry) => splitAcrossDays(entry.bookId, entry.sessionId, entry.startedAt, entry.endedAt, entry.durationSeconds));
  }

  async book(id: string): Promise<SourceBook | null> {
    const payload = await this.getOrNull(`/api/v1/books/${encodeURIComponent(id)}`);

    if (payload === null || !this.allowsLibrary(idString(field(payload, 'libraryId')))) {
      return null;
    }

    const title = asString(field(payload, 'title'));

    if (title === null) {
      return null;
    }

    const format = await this.resolveFormat(id, payload);

    return {
      id,
      title,
      authors: authorNames(payload),
      format,
      identifiers: identifiersOf(payload),
      durationSeconds: format === 'audiobook' ? audioDuration(payload) : null,
      hasCover: hasCoverOf(payload),
    };
  }

  async cover(id: string): Promise<SourceImage | null> {
    let response: Response;

    try {
      const token = this.access.token;
      response = await this.fetchCover(id);

      if (response.status === HTTP_UNAUTHORIZED && (await this.tryRenew(token))) {
        response = await this.fetchCover(id);
      }
    } catch {
      return null;
    }

    if (response.status === HTTP_NOT_FOUND || !response.ok) {
      return null;
    }

    return {
      type: response.headers.get('content-type') ?? DEFAULT_IMAGE_TYPE,
      bytes: Buffer.from(await response.arrayBuffer()),
    };
  }

  private async queryActiveBooks(): Promise<readonly unknown[]> {
    const all: unknown[] = [];

    for (let page = 0; page < MAX_QUERY_PAGES; page++) {
      const payload = await this.request('POST', '/api/v1/books/query', {
        filter: {
          type: 'group',
          join: 'AND',
          rules: [{ type: 'rule', field: 'readStatus', operator: 'includesAny', value: ACTIVE_STATUSES }],
        },
        pagination: { page, size: QUERY_PAGE_SIZE },
      });
      const items = asArray(field(payload, 'items'));

      all.push(...items);

      if (items.length < QUERY_PAGE_SIZE) {
        break;
      }
    }

    return all;
  }

  private async progressForItem(bookId: string, item: unknown, sittingAt: number | null, since: number): Promise<SourceProgress | null> {
    const readStatus = field(item, 'readStatus');
    const status = asString(field(readStatus, 'status'));
    const statusUpdatedAt = parseIsoMs(field(readStatus, 'updatedAt'));
    const finished = status === FINISHED_STATUS;
    let updatedAt = finished ? statusUpdatedAt : maxTime(statusUpdatedAt, sittingAt);

    if (updatedAt === null || updatedAt <= since) {
      return null;
    }

    const rawPercent = asNumber(field(item, 'readingProgress'));
    let fraction = finished ? 1 : clamp((rawPercent ?? 0) / PERCENT);
    let positionSeconds: number | null = null;

    if (hasAudioFile(item)) {
      const audio = await this.getOrNull(`/api/v1/books/${encodeURIComponent(bookId)}/audio-progress`);
      const audioPos = asNumber(field(audio, 'positionSeconds'));
      const audioPct = asNumber(field(audio, 'percentage'));
      const audioUpdatedAt = parseIsoMs(field(audio, 'updatedAt'));
      const audioOnly = !hasNonAudioFile(item);
      const audioIsCurrent = audioOnly || (audioUpdatedAt !== null && (statusUpdatedAt === null || audioUpdatedAt >= statusUpdatedAt));

      if (audioPos !== null && audioIsCurrent) {
        positionSeconds = audioPos;
      }

      if (audioUpdatedAt !== null && audioIsCurrent) {
        updatedAt = Math.max(updatedAt, audioUpdatedAt);
      }

      if (!finished && audioPct !== null && (rawPercent === null || audioIsCurrent)) {
        fraction = clamp(audioPct / PERCENT);
      }
    }

    return { bookId, fraction, positionSeconds, finished, updatedAt };
  }

  private async progressForSittingOnlyBook(bookId: string, sittingAt: number): Promise<SourceProgress | null> {
    const payload = await this.getOrNull(`/api/v1/books/${encodeURIComponent(bookId)}`);

    if (payload === null || !this.allowsLibrary(idString(field(payload, 'libraryId')))) {
      return null;
    }

    const status = asString(field(field(payload, 'readStatus'), 'status'));

    if (status !== null && SETTLED_STATUSES.includes(status)) {
      return null;
    }

    return { bookId, fraction: 0, positionSeconds: null, finished: false, updatedAt: sittingAt };
  }

  private async fetchRawSittings(since: number): Promise<readonly RawSitting[]> {
    const now = this.now();
    const floor = Math.max(since, now - DAYS_KEPT * MS_PER_DAY);
    const weeks = isoWeeksBetween(Math.min(floor, now), now);
    const seen = new Set<string>();
    const sittings: RawSitting[] = [];
    const libraryQuery = this.libraries.length > 0 ? `&libraryIds=${encodeURIComponent(this.libraries.join(','))}` : '';

    for (const { year, week } of weeks) {
      const payload = await this.request('GET', `/api/v1/user-statistics/session-timeline?year=${year}&week=${week}${libraryQuery}`);

      for (const entry of asArray(field(payload, 'items'))) {
        const parsed = parseSitting(entry);

        if (parsed === null || seen.has(parsed.sessionId) || parsed.endedAt <= since || parsed.durationSeconds <= 0) {
          continue;
        }

        seen.add(parsed.sessionId);
        sittings.push(parsed);
      }
    }

    return sittings;
  }

  private async resolveFormat(id: string, payload: unknown): Promise<SourceFormat> {
    const files = asArray(field(payload, 'files'));
    const hasAudio = files.some((file) => isAudioFormat(asString(field(file, 'format'))));
    const hasNonAudio = files.some((file) => !isAudioFormat(asString(field(file, 'format'))));

    if (hasAudio && !hasNonAudio) {
      return 'audiobook';
    }

    if (!hasAudio) {
      return 'epub';
    }

    const [audio, textList] = await Promise.all([
      this.getOrNull(`/api/v1/books/${encodeURIComponent(id)}/audio-progress`),
      this.getOrNull(`/api/v1/books/${encodeURIComponent(id)}/progress`),
    ]);
    const audioAt = parseIsoMs(field(audio, 'updatedAt'));
    const textAt = newestTextProgressTime(textList);

    if (audioAt !== null && (textAt === null || audioAt > textAt)) {
      return 'audiobook';
    }

    return 'epub';
  }

  private allowsLibrary(libraryId: string | null): boolean {
    return this.libraries.length === 0 || (libraryId !== null && this.libraries.includes(libraryId));
  }

  private fetchCover(id: string): Promise<Response> {
    return this.fetcher(`${this.access.url}/api/v1/books/${encodeURIComponent(id)}/thumbnail`, {
      headers: { Authorization: `Bearer ${this.access.token}` },
    });
  }

  private async getOrNull(path: string): Promise<unknown> {
    try {
      return await this.request('GET', path);
    } catch (error) {
      if (error instanceof HttpError && error.status === HTTP_NOT_FOUND) {
        return null;
      }

      throw error;
    }
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const token = this.access.token;

    try {
      return await this.ask(method, path, body);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== HTTP_UNAUTHORIZED) {
        throw error;
      }
    }

    if (!(await this.tryRenew(token))) {
      throw new SourceSignedOutError('BookOrbit no longer accepts this sign-in. Sign in again on the status page.');
    }

    try {
      return await this.ask(method, path, body);
    } catch (error) {
      if (error instanceof HttpError && error.status === HTTP_UNAUTHORIZED) {
        throw new SourceSignedOutError('BookOrbit no longer accepts this sign-in. Sign in again on the status page.');
      }

      throw error;
    }
  }

  private tryRenew(failedToken: string): Promise<boolean> {
    if (this.access.token !== failedToken) {
      return Promise.resolve(true);
    }

    if (this.renewing !== null) {
      return this.renewing;
    }

    const pending = this.renewNow().finally(() => {
      this.renewing = null;
    });

    this.renewing = pending;

    return pending;
  }

  private async renewNow(): Promise<boolean> {
    const renewed = await renewBookOrbit(this.fetcher, this.access);

    if (renewed === null) {
      return false;
    }

    this.access.token = renewed.token;
    this.access.refreshToken = renewed.refreshToken;
    await this.remember(this.access);

    return true;
  }

  private ask(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    return requestJson(this.fetcher, {
      service: SERVICE,
      method,
      url: `${this.access.url}${path}`,
      token: this.access.token,
      ...(body === undefined ? {} : { body }),
    });
  }
}

export function isoWeeksBetween(fromMs: number, toMs: number): readonly IsoWeek[] {
  const start = Math.min(fromMs, toMs);
  const end = Math.max(fromMs, toMs);
  const weeks: IsoWeek[] = [];
  const seen = new Set<string>();

  for (let cursor = start; cursor <= end; cursor += MS_PER_DAY) {
    const iso = utcIsoWeek(cursor);
    const key = `${iso.year}-${iso.week}`;

    if (!seen.has(key)) {
      seen.add(key);
      weeks.push(iso);
    }
  }

  const last = utcIsoWeek(end);
  const lastKey = `${last.year}-${last.week}`;

  if (!seen.has(lastKey)) {
    weeks.push(last);
  }

  return weeks;
}

export function utcIsoWeek(timestamp: number): IsoWeek {
  const date = new Date(timestamp);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || DAYS_PER_WEEK;

  utc.setUTCDate(utc.getUTCDate() + THURSDAY_OFFSET - day);

  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, JAN_FOURTH));
  const yearStartDay = yearStart.getUTCDay() || DAYS_PER_WEEK;

  yearStart.setUTCDate(yearStart.getUTCDate() + THURSDAY_OFFSET - yearStartDay);

  const week = 1 + Math.round((utc.getTime() - yearStart.getTime()) / (DAYS_PER_WEEK * MS_PER_DAY));

  return { year: utc.getUTCFullYear(), week };
}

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

function parseSitting(entry: unknown): RawSitting | null {
  const bookId = idString(field(entry, 'bookId'));
  const sessionId = idString(field(entry, 'sessionId'));
  const durationSeconds = asNumber(field(entry, 'durationSeconds'));
  const startedAt = parseIsoMs(field(entry, 'startedAt'));
  const endedAt = parseIsoMs(field(entry, 'endedAt')) ?? startedAt;

  if (bookId === null || sessionId === null || durationSeconds === null || endedAt === null) {
    return null;
  }

  return { bookId, sessionId, startedAt, endedAt, durationSeconds };
}

function newestSittingPerBook(sittings: readonly RawSitting[]): Map<string, number> {
  const newest = new Map<string, number>();

  for (const sitting of sittings) {
    const previous = newest.get(sitting.bookId) ?? 0;

    if (sitting.endedAt > previous) {
      newest.set(sitting.bookId, sitting.endedAt);
    }
  }

  return newest;
}

function newestTextProgressTime(list: unknown): number | null {
  let newest: number | null = null;

  for (const entry of asArray(list)) {
    const at = parseIsoMs(field(entry, 'updatedAt'));

    if (at !== null && (newest === null || at > newest)) {
      newest = at;
    }
  }

  return newest;
}

function hasAudioFile(item: unknown): boolean {
  return asArray(field(item, 'files')).some((file) => isAudioFormat(asString(field(file, 'format'))));
}

function hasNonAudioFile(item: unknown): boolean {
  return asArray(field(item, 'files')).some((file) => !isAudioFormat(asString(field(file, 'format'))));
}

function isAudioFormat(format: string | null): boolean {
  return format !== null && AUDIO_FORMATS.has(format.toLowerCase());
}

function audioDuration(payload: unknown): number | null {
  const fromMeta = asNumber(field(field(payload, 'audioMetadata'), 'durationSeconds'));
  const fromFiles = asArray(field(payload, 'files'))
    .filter((file) => isAudioFormat(asString(field(file, 'format'))))
    .reduce<number>((sum, file) => sum + (asNumber(field(file, 'durationSeconds')) ?? 0), 0);
  const seconds = Math.round(fromMeta ?? fromFiles);

  return seconds > 0 ? seconds : null;
}

function authorNames(payload: unknown): string | null {
  const names = asArray(field(payload, 'authors'))
    .map((author) => asString(field(author, 'name')) ?? asString(author))
    .filter((name): name is string => name !== null);

  return names.length === 0 ? null : names.join(', ');
}

function identifiersOf(payload: unknown): string | null {
  const providers = field(payload, 'providerIds');
  const candidates = [
    prefixed('isbn', asString(field(payload, 'isbn13'))),
    prefixed('isbn', asString(field(payload, 'isbn10'))),
    prefixed('asin', asString(field(providers, 'amazon'))),
    prefixed('asin', asString(field(providers, 'audible'))),
  ].filter((value): value is string => value !== null);

  return candidates.length === 0 ? null : [...new Set(candidates)].join('\n');
}

function hasCoverOf(payload: unknown): boolean {
  const covers = field(payload, 'covers');

  return asString(field(payload, 'coverSource')) !== null || field(covers, 'ebook') != null || field(covers, 'audio') != null;
}

function prefixed(prefix: string, value: string | null): string | null {
  return value === null ? null : `${prefix}:${value}`;
}

function idString(value: unknown): string | null {
  const num = asNumber(value);

  if (num !== null) {
    return String(num);
  }

  return asString(value);
}

function parseIsoMs(value: unknown): number | null {
  const text = asString(value);

  if (text === null) {
    return null;
  }

  const parsed = Date.parse(text);

  return Number.isNaN(parsed) ? null : parsed;
}

function maxTime(first: number | null, second: number | null): number | null {
  if (first === null) {
    return second;
  }

  if (second === null) {
    return first;
  }

  return Math.max(first, second);
}

function clamp(fraction: number): number {
  return Math.min(1, Math.max(0, fraction));
}
