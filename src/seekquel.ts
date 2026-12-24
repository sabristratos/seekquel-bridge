import { APP_NAME, APP_VERSION, BOOKS_PER_PAGE, DEVICE_IDENTIFIER, MAX_BOOK_PAGES, MAX_TEXT_LENGTH, MS_PER_SECOND, READING_CLIENT, SECONDS_PER_DAY } from './constants.js';
import { asArray, asNumber, asString, field, HttpError, requestJson, type Fetch, type Method } from './http.js';
import type { SourceBook } from './sources/types.js';

const SERVICE = 'Seekquel';
const HTTP_UNAUTHORIZED = 401;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY = 429;
const HTTP_FORBIDDEN = 403;
const PENDING_TYPE = 'authorization_pending';
const FINISHED_STATUS = 'read';
const READING_STATUS = 'reading';
const READER_STATUSES: readonly string[] = ['unmatched', 'unidentified'];

export interface Placement {
  readonly placed: boolean;
  readonly awaitingReader: boolean;
}

export interface PairingStart {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly expiresInSeconds: number;
  readonly intervalSeconds: number;
}

export type PairingPoll =
  | { readonly outcome: 'approved'; readonly key: string }
  | { readonly outcome: 'pending' }
  | { readonly outcome: 'slow_down' }
  | { readonly outcome: 'ended' };

export interface DaySeconds {
  readonly date: string;
  readonly seconds: number;
}

export interface DeviceAnswer {
  readonly latestVersion: string | null;
  readonly writeBack: boolean;
}

export interface SeekquelBook {
  readonly document: string;
  readonly status: string | null;
  readonly statusChangedAt: number | null;
  readonly rating: number | null;
  readonly fraction: number | null;
  readonly resumeTo: number | null;
  readonly paused: boolean;
}

export interface SeekquelBooks {
  readonly books: readonly SeekquelBook[];
  readonly nextSince: string | null;
}

export interface ShelfQuestion {
  readonly document: string;
  readonly book: SourceBook;
  readonly rating: number | null;
}

export interface ShelfAnswer {
  readonly document: string;
  readonly matched: boolean;
  readonly paused: boolean;
  readonly rating: number | null;
}

export class KeyRefusedError extends Error {}

export class SeekquelClient {
  constructor(
    private readonly apiUrl: string,
    private readonly fetcher: Fetch,
  ) {}

  async startPairing(deviceName: string, platform: string): Promise<PairingStart> {
    const payload = await this.send('POST', '/pair/start', null, {
      device_name: deviceName,
      platform,
      app: APP_NAME,
      client: READING_CLIENT,
    });
    const deviceCode = asString(field(payload, 'device_code'));
    const userCode = asString(field(payload, 'user_code'));
    const expiresInSeconds = asNumber(field(payload, 'expires_in'));
    const intervalSeconds = asNumber(field(payload, 'interval'));

    if (deviceCode === null || userCode === null || expiresInSeconds === null || intervalSeconds === null) {
      throw new Error('Seekquel answered the pairing request in a shape this version does not understand.');
    }

    return { deviceCode, userCode, expiresInSeconds, intervalSeconds };
  }

  async pollPairing(deviceCode: string): Promise<PairingPoll> {
    try {
      const payload = await this.send('POST', '/pair/poll', null, { device_code: deviceCode });
      const key = asString(field(payload, 'key'));

      return key === null ? { outcome: 'ended' } : { outcome: 'approved', key };
    } catch (error) {
      if (!(error instanceof HttpError)) {
        throw error;
      }

      if (error.status === HTTP_TOO_MANY) {
        return { outcome: 'slow_down' };
      }

      if (error.errorType === PENDING_TYPE) {
        return { outcome: 'pending' };
      }

      if (error.status === HTTP_FORBIDDEN || error.status < 500) {
        return { outcome: 'ended' };
      }

      throw error;
    }
  }

  async pushPlace(key: string, document: string, book: SourceBook, fraction: number, positionSeconds: number | null): Promise<void> {
    await this.send('PUT', '/progress', key, {
      document,
      progress: String(Math.round(positionSeconds ?? 0)),
      percentage: fraction,
      device: APP_NAME,
      device_id: DEVICE_IDENTIFIER,
      metadata: {
        title: book.title.slice(0, MAX_TEXT_LENGTH),
        authors: book.authors?.slice(0, MAX_TEXT_LENGTH) ?? null,
        format: book.format,
        identifiers: book.identifiers,
        duration_seconds: book.durationSeconds,
      },
    });
  }

  async pushDays(key: string, document: string, days: readonly DaySeconds[]): Promise<boolean> {
    return this.unlessNotPlaced(() =>
      this.send('POST', '/sessions', key, {
        document,
        days: days.map((day) => ({ date: day.date, seconds: Math.min(SECONDS_PER_DAY, day.seconds) })),
      }),
    );
  }

  async markFinished(key: string, document: string): Promise<boolean> {
    return this.setStatus(key, document, FINISHED_STATUS);
  }

  async markReading(key: string, document: string): Promise<boolean> {
    return this.setStatus(key, document, READING_STATUS);
  }

  private async setStatus(key: string, document: string, status: string): Promise<boolean> {
    return this.unlessNotPlaced(() =>
      this.send('PUT', `/documents/${encodeURIComponent(document)}/status`, key, { status }),
    );
  }

  async placement(key: string, document: string): Promise<Placement> {
    const answer = await this.send('GET', `/documents/${encodeURIComponent(document)}`, key);
    const status = asString(field(field(answer, 'data'), 'match_status')) ?? asString(field(answer, 'match_status'));
    const book = field(field(answer, 'data'), 'book') ?? field(answer, 'book');

    return { placed: book != null, awaitingReader: status !== null && READER_STATUSES.includes(status) };
  }

  async describeDevice(key: string, deviceName: string, platform: string, lastSyncAt: number | null, lastSyncOk: boolean | null): Promise<DeviceAnswer> {
    const answer = await this.send('PUT', '/device', key, {
      device_name: deviceName,
      platform,
      app_version: APP_VERSION,
      diagnostics: { last_sync_at: lastSyncAt, last_sync_ok: lastSyncOk },
    });

    return { latestVersion: asString(field(answer, 'latest_version')), writeBack: field(answer, 'write_back') === true };
  }

  async booksSince(key: string, since: string | null): Promise<SeekquelBooks> {
    const books: SeekquelBook[] = [];
    let nextSince: string | null = null;
    let cursor: string | null = null;

    for (let page = 0; page < MAX_BOOK_PAGES; page++) {
      const query = new URLSearchParams({
        limit: String(BOOKS_PER_PAGE),
        ...(since === null ? {} : { since }),
        ...(cursor === null ? {} : { cursor }),
      });
      const answer = await this.send('GET', `/documents?${query.toString()}`, key);

      nextSince ??= asString(field(answer, 'next_since'));
      books.push(...asArray(field(answer, 'data')).flatMap(seekquelBook));
      cursor = asString(field(field(answer, 'meta'), 'next_cursor'));

      if (cursor === null) {
        return { books, nextSince };
      }
    }

    return { books, nextSince: null };
  }

  async rate(key: string, document: string, rating: number | null): Promise<number | null> {
    const answer = await this.send('PUT', `/documents/${encodeURIComponent(document)}/rating`, key, { rating });

    return asNumber(field(field(field(answer, 'data') ?? answer, 'book'), 'rating'));
  }

  async shelve(key: string, questions: readonly ShelfQuestion[]): Promise<readonly ShelfAnswer[]> {
    const answer = await this.send('POST', '/shelf', key, {
      books: questions.map(({ document, book, rating }) => ({
        document,
        title: book.title.slice(0, MAX_TEXT_LENGTH),
        authors: book.authors?.slice(0, MAX_TEXT_LENGTH) ?? null,
        identifiers: book.identifiers?.slice(0, MAX_TEXT_LENGTH) ?? null,
        rating,
      })),
    });

    return asArray(field(answer, 'data')).flatMap(shelfAnswer);
  }

  private async unlessNotPlaced(call: () => Promise<unknown>): Promise<boolean> {
    try {
      await call();

      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === HTTP_CONFLICT) {
        return false;
      }

      throw error;
    }
  }

  private async send(method: Method, path: string, key: string | null, body?: unknown): Promise<unknown> {
    try {
      return await requestJson(this.fetcher, {
        service: SERVICE,
        method,
        url: `${this.apiUrl}${path}`,
        ...(body === undefined ? {} : { body }),
        ...(key === null ? {} : { token: key }),
      });
    } catch (error) {
      if (key !== null && error instanceof HttpError && error.status === HTTP_UNAUTHORIZED) {
        throw new KeyRefusedError('Seekquel no longer accepts this connection. Pair again.');
      }

      throw error;
    }
  }
}

function shelfAnswer(entry: unknown): ShelfAnswer[] {
  const document = asString(field(entry, 'document'));

  if (document === null) {
    return [];
  }

  return [{ document, matched: field(entry, 'matched') === true, paused: field(entry, 'paused') === true, rating: asNumber(field(entry, 'rating')) }];
}

function seekquelBook(entry: unknown): SeekquelBook[] {
  const document = asString(field(entry, 'document'));
  const book = field(entry, 'book');

  if (document === null || book == null) {
    return [];
  }

  const changedAt = asNumber(field(book, 'status_changed_at'));

  return [
    {
      document,
      status: asString(field(book, 'status')),
      statusChangedAt: changedAt === null ? null : changedAt * MS_PER_SECOND,
      rating: asNumber(field(book, 'rating')),
      fraction: asNumber(field(book, 'percentage')),
      resumeTo: asNumber(field(field(entry, 'resume'), 'to_percentage')),
      paused: field(book, 'device_sync_paused') === true,
    },
  ];
}
