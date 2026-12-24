import { asArray, asNumber, asString, field } from '../http.js';
import type { AuthorisedClient } from './authorisedClient.js';
import type { SetAside, SourceBook, SourceWriter } from './types.js';
import { idString, spotInFiles } from './values.js';

const PERCENT = 100;
const PERCENT_STEPS = 1000;
const RATING_STEPS_PER_STAR = 2;
const FINISHED = 'READ';
const READING_AGAIN = 'RE_READING';
const TEXT_FILE = 'EPUB';
const SET_ASIDE: Readonly<Record<SetAside, string>> = { paused: 'PAUSED', did_not_finish: 'ABANDONED' };

export class GrimmoryWriter implements SourceWriter {
  constructor(
    private readonly client: AuthorisedClient,
    private readonly books: () => Promise<readonly unknown[]>,
    private readonly forgetBooks: () => void,
  ) {}

  async place(book: SourceBook, fraction: number): Promise<number | null> {
    const stored = Math.round(fraction * PERCENT_STEPS) / PERCENT_STEPS;
    const position = book.format === 'audiobook' ? await this.audioPosition(book, stored) : await this.textPosition(book);

    if (position === null) {
      return null;
    }

    await this.send('POST', '/api/v1/books/progress', {
      bookId: Number(book.id),
      fileProgress: { ...position, progressPercent: Math.round(stored * PERCENT_STEPS) / (PERCENT_STEPS / PERCENT) },
    });

    return stored;
  }

  async finish(book: SourceBook, finishedAt: number): Promise<number | null> {
    await this.setStatus(book.id, FINISHED);
    await this.send('POST', '/api/v1/books/progress', { bookId: Number(book.id), dateFinished: new Date(finishedAt).toISOString() });

    return 1;
  }

  async restart(book: SourceBook, fraction: number): Promise<number | null> {
    const stored = await this.place(book, fraction);

    await this.setStatus(book.id, READING_AGAIN);

    return stored;
  }

  async setAside(book: SourceBook, status: SetAside): Promise<void> {
    await this.setStatus(book.id, SET_ASIDE[status]);
  }

  async ratings(): Promise<ReadonlyMap<string, number | null>> {
    return new Map(
      (await this.books()).flatMap((item) => {
        const id = idString(field(item, 'id'));
        const rating = asNumber(field(item, 'personalRating'));

        return id === null ? [] : [[id, rating === null ? null : rating / RATING_STEPS_PER_STAR] as const];
      }),
    );
  }

  async rate(bookId: string, rating: number | null): Promise<number | null> {
    if (rating === null) {
      await this.send('POST', '/api/v1/books/reset-personal-rating', [Number(bookId)]);

      return null;
    }

    const steps = Math.max(1, Math.round(rating * RATING_STEPS_PER_STAR));

    await this.send('PUT', '/api/v1/books/personal-rating', { ids: [Number(bookId)], rating: steps });

    return steps / RATING_STEPS_PER_STAR;
  }

  private async textPosition(book: SourceBook): Promise<Readonly<Record<string, unknown>> | null> {
    const file = field(await this.client.request('GET', `/api/v1/books/${encodeURIComponent(book.id)}`), 'primaryFile');
    const bookFileId = asNumber(field(file, 'id'));

    return bookFileId === null || asString(field(file, 'bookType')) !== TEXT_FILE ? null : { bookFileId };
  }

  private async audioPosition(book: SourceBook, fraction: number): Promise<Readonly<Record<string, unknown>> | null> {
    const info = await this.client.getOrNull(`/api/v1/audiobooks/${encodeURIComponent(book.id)}/info`);
    const bookFileId = asNumber(field(info, 'bookFileId'));
    const tracks = field(info, 'folderBased') === true ? asArray(field(info, 'tracks')) : [];
    const lengths = (tracks.length > 0 ? tracks : [info]).map((track) => asNumber(field(track, 'durationMs')) ?? 0);
    const spot = spotInFiles(lengths, fraction);

    if (bookFileId === null || spot === null) {
      return null;
    }

    return {
      bookFileId,
      positionData: String(Math.round(spot.offset)),
      ...(tracks.length > 0 ? { positionHref: String(asNumber(field(tracks[spot.index], 'index')) ?? spot.index) } : {}),
    };
  }

  private setStatus(bookId: string, status: string): Promise<void> {
    return this.send('POST', '/api/v1/books/status', { bookIds: [Number(bookId)], status });
  }

  private async send(method: 'POST' | 'PUT', path: string, body: unknown): Promise<void> {
    this.forgetBooks();
    await this.client.request(method, path, body);
    this.forgetBooks();
  }
}
