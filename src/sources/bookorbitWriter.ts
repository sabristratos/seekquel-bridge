import { asArray, asNumber, asString, field, HttpError } from '../http.js';
import type { AuthorisedClient } from './authorisedClient.js';
import type { SetAside, SourceBook, SourceWriter } from './types.js';
import { idString, isoDate, spotInFiles } from './values.js';

const PERCENT = 100;
const PAGE_SIZE = 200;
const MAX_PAGES = 50;
const HTTP_BAD_REQUEST = 400;
const FINISHED = 'read';
const READING = 'reading';
const SAVED = 'saved';
const SET_ASIDE: Readonly<Record<SetAside, string>> = { paused: 'on_hold', did_not_finish: 'abandoned' };
const EVERY_STATUS: readonly string[] = ['want_to_read', READING, 'rereading', FINISHED, 'on_hold', 'abandoned'];
const REFLOWABLE_FORMATS: ReadonlySet<string> = new Set(['epub', 'kepub', 'mobi', 'azw3', 'fb2']);

export class BookOrbitWriter implements SourceWriter {
  constructor(private readonly client: AuthorisedClient) {}

  async place(book: SourceBook, fraction: number): Promise<number | null> {
    const saved = book.format === 'audiobook' ? await this.placeInAudio(book, fraction) : await this.placeInText(book, fraction);

    if (!saved) {
      return null;
    }

    const status = asString(field(field(await this.detail(book.id), 'readStatus'), 'status'));

    if (status === FINISHED) {
      await this.setStatus(book.id, { status: READING });
    }

    return fraction;
  }

  async finish(book: SourceBook, finishedAt: number): Promise<number | null> {
    try {
      await this.setStatus(book.id, { status: FINISHED, finishedAt: isoDate(finishedAt) });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== HTTP_BAD_REQUEST) {
        throw error;
      }

      await this.setStatus(book.id, { status: FINISHED });
    }

    return 1;
  }

  async restart(book: SourceBook, fraction: number): Promise<number | null> {
    await this.client.request('POST', `/api/v1/books/${encodeURIComponent(book.id)}/reading-attempts/start-reread`, {});

    return fraction > 0 ? ((await this.place(book, fraction)) ?? 0) : 0;
  }

  async setAside(book: SourceBook, status: SetAside): Promise<void> {
    await this.setStatus(book.id, { status: SET_ASIDE[status] });
  }

  async ratings(): Promise<ReadonlyMap<string, number | null>> {
    const ratings = new Map<string, number | null>();

    for (let page = 0; page < MAX_PAGES; page++) {
      const payload = await this.client.request('POST', '/api/v1/books/query', {
        filter: { type: 'group', join: 'AND', rules: [{ type: 'rule', field: 'readStatus', operator: 'includesAny', value: EVERY_STATUS }] },
        pagination: { page, size: PAGE_SIZE },
      });
      const items = asArray(field(payload, 'items'));

      for (const item of items) {
        const id = idString(field(item, 'id'));

        if (id !== null) {
          ratings.set(id, asNumber(field(item, 'rating')));
        }
      }

      if (items.length < PAGE_SIZE) {
        break;
      }
    }

    return ratings;
  }

  async rate(bookId: string, rating: number | null): Promise<number | null> {
    const stored = rating === null ? null : Math.max(1, Math.round(rating));

    await this.client.request('POST', '/api/v1/books/bulk-set-rating', { bookIds: [Number(bookId)], rating: stored });

    return stored;
  }

  private async placeInAudio(book: SourceBook, fraction: number): Promise<boolean> {
    const files = asArray(field(await this.detail(book.id), 'files'))
      .filter((file) => asNumber(field(file, 'durationSeconds')) !== null)
      .map((file) => ({ id: asNumber(field(file, 'id')), length: asNumber(field(file, 'durationSeconds')) ?? 0 }));
    const spot = spotInFiles(files.map((file) => file.length), fraction);
    const currentFileId = spot === null ? null : files[spot.index]?.id ?? null;

    if (spot === null || currentFileId === null) {
      return false;
    }

    await this.client.request('PATCH', `/api/v1/books/${encodeURIComponent(book.id)}/audio-progress`, {
      percentage: fraction * PERCENT,
      currentFileId,
      positionSeconds: spot.offset,
    });

    return true;
  }

  private async placeInText(book: SourceBook, fraction: number): Promise<boolean> {
    const files = asArray(field(await this.detail(book.id), 'files')).filter((file) =>
      REFLOWABLE_FORMATS.has(asString(field(file, 'format'))?.toLowerCase() ?? ''),
    );
    const fileId = asNumber(field(files.find((file) => field(file, 'role') === 'primary') ?? files[0], 'id'));

    if (fileId === null) {
      return false;
    }

    const answer = await this.client.request('PUT', '/api/v1/reading-progress', {
      writes: [{ fileId, kind: 'text', percentage: fraction * PERCENT, editedAt: new Date().toISOString(), text: {} }],
    });

    return field(asArray(field(answer, 'results'))[0], 'status') === SAVED;
  }

  private detail(bookId: string): Promise<unknown> {
    return this.client.request('GET', `/api/v1/books/${encodeURIComponent(bookId)}`);
  }

  private async setStatus(bookId: string, body: Readonly<Record<string, string>>): Promise<void> {
    await this.client.request('PATCH', `/api/v1/books/${encodeURIComponent(bookId)}/status`, body);
  }
}
