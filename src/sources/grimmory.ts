import { DAYS_KEPT, MS_PER_DAY, MS_PER_SECOND } from '../constants.js';
import { asArray, asNumber, asString, field, type Fetch } from '../http.js';
import type { SourceAccess } from '../state.js';
import { AuthorisedClient } from './authorisedClient.js';
import { renewGrimmory } from './grimmoryAccess.js';
import { GrimmoryWriter } from './grimmoryWriter.js';
import type { Source, SourceBook, SourceFormat, SourceImage, SourceProgress, SourceSitting } from './types.js';
import { clamp, idString, parseIsoMs, splitAcrossDays, wholeSeconds } from './values.js';

const SERVICE = 'Grimmory';
const PERCENT = 100;
const SESSION_PAGE_SIZE = 100;
const MAX_SESSION_PAGES = 20;
const BOOK_LIST_TTL_MS = 30_000;
const DEFAULT_IMAGE_TYPE = 'image/jpeg';
const AUDIOBOOK_FILE = 'AUDIOBOOK';
const FINISHED_STATUS = 'READ';
const READING_STATUSES: readonly string[] = ['READING', 'RE_READING'];
const ACTIVE_STATUSES: readonly string[] = [...READING_STATUSES, FINISHED_STATUS];
const PDF_FILE = 'PDF';
const COMIC_FILE = 'CBX';
const BOOK_LIST_PATH = '/api/v1/books?withDescription=false&stripForListView=true';

interface BookList {
  readonly books: readonly unknown[];
  readonly fetchedAt: number;
}

export class GrimmorySource implements Source {
  readonly key = 'gm';
  readonly name = SERVICE;
  readonly writer: GrimmoryWriter;

  private readonly client: AuthorisedClient;
  private list: BookList | null = null;

  constructor(
    access: SourceAccess,
    private readonly libraries: readonly string[],
    fetcher: Fetch,
    remember: (access: SourceAccess) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {
    this.client = new AuthorisedClient(SERVICE, access, fetcher, remember, renewGrimmory);
    this.writer = new GrimmoryWriter(this.client, () => this.allBooks(), () => {
      this.list = null;
    });
  }

  async progressSince(since: number): Promise<readonly SourceProgress[]> {
    const results: SourceProgress[] = [];

    for (const item of await this.activeBooks()) {
      const progress = progressOf(item);

      if (progress !== null && progress.updatedAt >= since) {
        results.push(progress);
      }
    }

    return results;
  }

  async sittingsSince(since: number): Promise<readonly SourceSitting[]> {
    const floor = Math.max(since, this.now() - DAYS_KEPT * MS_PER_DAY);
    const sittings: SourceSitting[] = [];
    const seen = new Set<string>();

    for (const item of await this.activeBooks()) {
      const bookId = idString(field(item, 'id'));
      const status = asString(field(item, 'readStatus'));
      const lastRead = parseIsoMs(field(item, 'lastReadTime'));
      const mayHaveNew = (status !== null && READING_STATUSES.includes(status)) || (lastRead !== null && lastRead > floor);

      if (bookId === null || !mayHaveNew) {
        continue;
      }

      for (const entry of await this.sessionsSince(bookId, floor)) {
        if (!seen.has(entry.sittingId)) {
          seen.add(entry.sittingId);
          sittings.push(entry);
        }
      }
    }

    return sittings;
  }

  async book(id: string): Promise<SourceBook | null> {
    const payload = await this.client.getOrNull(`/api/v1/books/${encodeURIComponent(id)}`);

    if (payload === null || !this.allowsLibrary(idString(field(payload, 'libraryId')))) {
      return null;
    }

    const metadata = field(payload, 'metadata');
    const title = asString(field(metadata, 'title')) ?? asString(field(payload, 'title'));

    if (title === null) {
      return null;
    }

    const format = formatOf(payload);

    return {
      id,
      title,
      authors: authorNames(metadata),
      format,
      identifiers: identifiersOf(metadata),
      durationSeconds: format === 'audiobook' ? audioDuration(metadata) : null,
      hasCover: field(metadata, 'coverUpdatedOn') != null || field(metadata, 'audiobookCoverUpdatedOn') != null,
    };
  }

  async cover(id: string): Promise<SourceImage | null> {
    const base = `/api/v1/media/book/${encodeURIComponent(id)}`;

    for (const path of [`${base}/thumbnail`, `${base}/audiobook-thumbnail`]) {
      let response: Response;

      try {
        response = await this.client.raw(path);
      } catch {
        return null;
      }

      if (response.ok) {
        return {
          type: response.headers.get('content-type') ?? DEFAULT_IMAGE_TYPE,
          bytes: Buffer.from(await response.arrayBuffer()),
        };
      }
    }

    return null;
  }

  private async activeBooks(): Promise<readonly unknown[]> {
    const books = await this.allBooks();

    return books.filter((item) => {
      const status = asString(field(item, 'readStatus'));

      return status !== null && ACTIVE_STATUSES.includes(status) && this.allowsLibrary(idString(field(item, 'libraryId')));
    });
  }

  private async allBooks(): Promise<readonly unknown[]> {
    const now = this.now();

    if (this.list !== null && now - this.list.fetchedAt < BOOK_LIST_TTL_MS) {
      return this.list.books;
    }

    const books = asArray(await this.client.request('GET', BOOK_LIST_PATH));

    this.list = { books, fetchedAt: now };

    return books;
  }

  private async sessionsSince(bookId: string, floor: number): Promise<readonly SourceSitting[]> {
    const sittings: SourceSitting[] = [];

    for (let page = 0; page < MAX_SESSION_PAGES; page++) {
      const payload = await this.client.getOrNull(
        `/api/v1/reading-sessions/book/${encodeURIComponent(bookId)}?page=${page}&size=${SESSION_PAGE_SIZE}`,
      );
      const entries = asArray(field(payload, 'content'));
      let reachedOld = entries.length < SESSION_PAGE_SIZE;

      for (const entry of entries) {
        const sessionId = idString(field(entry, 'id'));
        const startedAt = parseIsoMs(field(entry, 'startTime'));
        const endedAt = parseIsoMs(field(entry, 'endTime')) ?? startedAt;
        const seconds = asNumber(field(entry, 'durationSeconds'));

        if (endedAt !== null && endedAt <= floor) {
          reachedOld = true;

          continue;
        }

        if (sessionId !== null && endedAt !== null && seconds !== null) {
          sittings.push(...splitAcrossDays(bookId, sessionId, startedAt, endedAt, seconds));
        }
      }

      if (reachedOld) {
        break;
      }
    }

    return sittings;
  }

  private allowsLibrary(libraryId: string | null): boolean {
    return this.libraries.length === 0 || (libraryId !== null && this.libraries.includes(libraryId));
  }
}

function progressOf(item: unknown): SourceProgress | null {
  const bookId = idString(field(item, 'id'));

  if (bookId === null) {
    return null;
  }

  const finished = asString(field(item, 'readStatus')) === FINISHED_STATUS;
  const lastRead = parseIsoMs(field(item, 'lastReadTime'));
  const dateFinished = finished ? parseIsoMs(field(item, 'dateFinished')) : null;
  const updatedAt = Math.max(lastRead ?? 0, dateFinished ?? 0);

  if (updatedAt === 0) {
    return null;
  }

  const audio = formatOf(item) === 'audiobook';
  const percent = audio ? asNumber(field(field(item, 'audiobookProgress'), 'percentage')) : textPercent(item);
  const positionMs = audio ? asNumber(field(field(item, 'audiobookProgress'), 'positionMs')) : null;

  return {
    bookId,
    fraction: finished ? 1 : clamp((percent ?? 0) / PERCENT),
    positionSeconds: positionMs === null ? null : positionMs / MS_PER_SECOND,
    finished,
    updatedAt,
  };
}

function formatOf(item: unknown): SourceFormat {
  if (fileType(item) === AUDIOBOOK_FILE) {
    return 'audiobook';
  }

  return field(item, 'audiobookProgress') != null && textPercent(item) === null ? 'audiobook' : 'epub';
}

function textPercent(item: unknown): number | null {
  const own = fileType(item) === PDF_FILE ? 'pdfProgress' : fileType(item) === COMIC_FILE ? 'cbxProgress' : 'epubProgress';
  const order = [own, 'epubProgress', 'pdfProgress', 'cbxProgress', 'koreaderProgress', 'koboProgress'];

  for (const key of order) {
    const percent = asNumber(field(field(item, key), 'percentage'));

    if (percent !== null) {
      return percent;
    }
  }

  return null;
}

function fileType(item: unknown): string | null {
  return asString(field(field(item, 'primaryFile'), 'bookType'));
}

function audioDuration(metadata: unknown): number | null {
  return wholeSeconds(asNumber(field(field(metadata, 'audiobookMetadata'), 'durationSeconds')));
}

function authorNames(metadata: unknown): string | null {
  const names = asArray(field(metadata, 'authors'))
    .map((author) => asString(author))
    .filter((name): name is string => name !== null);

  return names.length === 0 ? null : names.join(', ');
}

function identifiersOf(metadata: unknown): string | null {
  const candidates = [
    prefixed('isbn', asString(field(metadata, 'isbn13'))),
    prefixed('isbn', asString(field(metadata, 'isbn10'))),
    prefixed('asin', asString(field(metadata, 'asin'))),
    prefixed('asin', asString(field(metadata, 'audibleId'))),
  ].filter((value): value is string => value !== null);

  return candidates.length === 0 ? null : [...new Set(candidates)].join('\n');
}

function prefixed(prefix: string, value: string | null): string | null {
  return value === null ? null : `${prefix}:${value}`;
}
