import { FURTHEST_PLACE_WRITTEN, MAX_FAILED_WRITES, MIN_FRACTION_DELTA, QUIET_BEFORE_WRITING_MS, SHELF_BATCH, SHELF_RETRY_MS } from './constants.js';
import { documentFor } from './documents.js';
import { HttpError } from './http.js';
import type { SeekquelBook, SeekquelClient, ShelfQuestion } from './seekquel.js';
import type { SetAside, Source, SourceBook, SourceWriter } from './sources/types.js';
import type { BookState, KnownRating, Listener, ShelvedBook } from './state.js';

const HTTP_SERVER_ERROR = 500;
const HTTP_TOO_MANY = 429;
const FINISHED = 'read';
const READING = 'reading';
const SET_ASIDE: ReadonlySet<string> = new Set<SetAside>(['paused', 'did_not_finish']);

export interface WriteReport {
  readonly places: number;
  readonly statuses: number;
  readonly ratings: number;
  readonly matched: number;
  readonly refused: number;
  readonly held: number;
}

interface FollowedBook extends BookState {
  book: SourceBook;
}

interface Writable {
  failedWrites: number;
}

interface Rated extends Writable {
  rating: KnownRating | null;
}

type StatusChange = 'finish' | 'restart' | SetAside;

export class WriteBack {
  private places = 0;
  private statuses = 0;
  private rated = 0;
  private matched = 0;
  private refused = 0;
  private held = 0;
  private readonly writer: SourceWriter;

  constructor(
    private readonly source: Pick<Source, 'key' | 'writer' | 'book'>,
    private readonly seekquel: SeekquelClient,
    private readonly now: () => number,
  ) {
    this.writer = source.writer;
  }

  async run(listener: Listener, key: string): Promise<WriteReport> {
    this.places = 0;
    this.statuses = 0;
    this.rated = 0;
    this.matched = 0;
    this.refused = 0;
    this.held = 0;

    const { books, nextSince } = await this.seekquel.booksSince(key, listener.returnSince);
    const changed = new Map(books.map((book) => [book.document, book]));

    for (const book of books) {
      const entry = listener.books[book.document];

      if (entry !== undefined && isFollowed(entry) && !book.paused) {
        await this.applyReading(key, entry, book);
      }
    }

    const ratings = await this.writer.ratings();

    await this.exchangeRatings(listener, key, changed, ratings);

    if (this.held === 0 && nextSince !== null) {
      listener.returnSince = nextSince;
    }

    await this.meetBooks(listener, key, changed, ratings);

    return { places: this.places, statuses: this.statuses, ratings: this.rated, matched: this.matched, refused: this.refused, held: this.held };
  }

  private async applyReading(key: string, entry: FollowedBook, book: SeekquelBook): Promise<void> {
    const change = statusChange(entry, book);
    const place = placeToWrite(entry, book, change);

    if (change === null && place === null) {
      entry.statusHandledAt = Math.max(entry.statusHandledAt ?? 0, book.statusChangedAt ?? 0);

      return;
    }

    if (entry.sourceMovedAt !== null && this.now() - entry.sourceMovedAt < QUIET_BEFORE_WRITING_MS) {
      this.held++;

      return;
    }

    if (place !== null && !(await this.attempt(entry, () => this.writePlace(key, entry, book, place)))) {
      return;
    }

    if (change !== null && !(await this.attempt(entry, () => this.writeStatus(key, entry, book, change)))) {
      return;
    }

    entry.statusHandledAt = Math.max(entry.statusHandledAt ?? 0, book.statusChangedAt ?? 0);
  }

  private async writePlace(key: string, entry: FollowedBook, book: SeekquelBook, fraction: number): Promise<void> {
    const stored = await this.writer.place(entry.book, fraction);

    if (stored === null) {
      return;
    }

    entry.lastFraction = stored;
    entry.startFraction = stored;
    this.places++;
    await this.confirmPlace(key, entry, book, fraction);
  }

  private async writeStatus(key: string, entry: FollowedBook, book: SeekquelBook, change: StatusChange): Promise<void> {
    if (change === 'finish') {
      const stored = await this.writer.finish(entry.book, book.statusChangedAt ?? this.now());

      entry.lastFraction = stored ?? entry.lastFraction;
      entry.finishedInSource = stored !== null;
      entry.finishedSent = true;
      entry.finishPending = false;
      entry.startFraction = null;
      entry.readingSent = false;
    } else if (change === 'restart') {
      const fraction = book.fraction ?? 0;
      const stored = await this.writer.restart(entry.book, fraction);

      entry.finishedInSource = false;
      entry.finishedSent = false;
      entry.readingSent = true;

      if (stored !== null) {
        entry.lastFraction = stored;
        entry.startFraction = stored;
        await this.confirmPlace(key, entry, book, fraction);
      }
    } else {
      await this.writer.setAside(entry.book, change);
      entry.startFraction = entry.lastFraction;
      entry.readingSent = false;
    }

    entry.listenedSinceFinish = {};
    this.statuses++;
  }

  private async confirmPlace(key: string, entry: FollowedBook, book: SeekquelBook, fraction: number): Promise<void> {
    const seconds = entry.book.durationSeconds === null ? null : entry.book.durationSeconds * fraction;

    await this.seekquel.pushPlace(key, book.document, entry.book, fraction, seconds);
    entry.lastSentAt = this.now();
  }

  private async exchangeRatings(
    listener: Listener,
    key: string,
    changed: ReadonlyMap<string, SeekquelBook>,
    ratings: ReadonlyMap<string, number | null>,
  ): Promise<void> {
    const compared: readonly (readonly [string, string, Rated])[] = [
      ...Object.entries(listener.books).flatMap(([document, entry]) => (isFollowed(entry) ? [[document, entry.book.id, entry] as const] : [])),
      ...Object.entries(listener.shelved).map(([document, entry]) => [document, entry.bookId, entry] as const),
    ];

    for (const [document, bookId, entry] of compared) {
      const there = ratings.get(bookId);
      const here = changed.get(document);

      if (entry.rating !== null && there !== undefined && here?.paused !== true) {
        await this.exchangeRating(key, document, bookId, entry, entry.rating, here, there);
      }
    }
  }

  private async exchangeRating(
    key: string,
    document: string,
    bookId: string,
    entry: Rated,
    known: KnownRating,
    here: SeekquelBook | undefined,
    there: number | null,
  ): Promise<void> {
    const rating = here === undefined ? known.seekquel : here.rating;

    if (rating !== known.seekquel) {
      await this.rateSource(entry, bookId, rating, there);
    } else if (there !== known.source) {
      await this.rateSeekquel(key, document, entry, known, there);
    }
  }

  private async meetBooks(
    listener: Listener,
    key: string,
    changed: ReadonlyMap<string, SeekquelBook>,
    ratings: ReadonlyMap<string, number | null>,
  ): Promise<void> {
    const followed = Object.entries(listener.books)
      .flatMap(([document, entry]) =>
        isFollowed(entry) && entry.placed && entry.rating === null && ratings.has(entry.book.id)
          ? [{ document, book: entry.book, rating: ratings.get(entry.book.id) ?? null }]
          : [],
      )
      .slice(0, SHELF_BATCH);
    const questions: ShelfQuestion[] = [...followed, ...(await this.olderBooks(listener, changed, ratings, SHELF_BATCH - followed.length))];

    if (questions.length === 0) {
      return;
    }

    const answers = new Map((await this.seekquel.shelve(key, questions)).map((answer) => [answer.document, answer]));

    for (const question of questions) {
      const answer = answers.get(question.document);

      if (answer === undefined) {
        continue;
      }

      const followedEntry = listener.books[question.document];
      const entry = followedEntry ?? this.shelf(listener, question.document, question.book.id, answer.matched);

      if (answer.matched && followedEntry === undefined) {
        this.matched++;
      }

      if (!answer.matched && followedEntry !== undefined) {
        followedEntry.rating = { seekquel: null, source: question.rating };
      } else if (answer.matched && !answer.paused) {
        await this.firstRating(entry, question.book.id, answer.rating, question.rating);
      }
    }
  }

  private async olderBooks(
    listener: Listener,
    changed: ReadonlyMap<string, SeekquelBook>,
    ratings: ReadonlyMap<string, number | null>,
    room: number,
  ): Promise<readonly ShelfQuestion[]> {
    const due = [...ratings]
      .map(([bookId, rating]) => ({ bookId, rating, document: documentFor(this.source.key, bookId) }))
      .filter(({ document }) => listener.books[document] === undefined && this.isDue(listener.shelved[document], changed.get(document)))
      .sort((a, b) => Number(a.rating === null) - Number(b.rating === null))
      .slice(0, room);
    const questions: ShelfQuestion[] = [];

    for (const { bookId, rating, document } of due) {
      const book = await this.lookUp(bookId);

      if (book === null) {
        this.shelf(listener, document, bookId, false);
      } else {
        questions.push({ document, book, rating });
      }
    }

    return questions;
  }

  private async lookUp(bookId: string): Promise<SourceBook | null> {
    try {
      return await this.source.book(bookId);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === HTTP_TOO_MANY) {
        throw error;
      }

      return null;
    }
  }

  private isDue(entry: ShelvedBook | undefined, here: SeekquelBook | undefined): boolean {
    if (entry === undefined) {
      return true;
    }

    const unblocked = entry.matched && here !== undefined && !here.paused;

    return entry.rating === null && (entry.failedWrites > 0 || unblocked || this.now() - entry.askedAt >= SHELF_RETRY_MS);
  }

  private shelf(listener: Listener, document: string, bookId: string, matched: boolean): ShelvedBook {
    const failedWrites = listener.shelved[document]?.failedWrites ?? 0;

    return (listener.shelved[document] = { bookId, matched, askedAt: this.now(), rating: null, failedWrites });
  }

  private async firstRating(entry: Rated, bookId: string, here: number | null, there: number | null): Promise<void> {
    if (here !== null && there === null) {
      await this.rateSource(entry, bookId, here, there);
    } else {
      entry.rating = { seekquel: here, source: there };
    }
  }

  private async rateSource(entry: Rated, bookId: string, rating: number | null, there: number | null): Promise<void> {
    let stored = there;
    const settled = await this.attempt(entry, async () => {
      stored = await this.writer.rate(bookId, rating);
      this.rated++;
    });

    if (settled) {
      entry.rating = { seekquel: rating, source: stored };
    }
  }

  private async rateSeekquel(key: string, document: string, entry: Rated, known: KnownRating, there: number | null): Promise<void> {
    let stored = known.seekquel;
    const settled = await this.attempt(entry, async () => {
      stored = await this.seekquel.rate(key, document, there);
      this.rated++;
    });

    if (settled) {
      entry.rating = { seekquel: stored, source: there };
    }
  }

  private async attempt(entry: Writable, write: () => Promise<void>): Promise<boolean> {
    try {
      await write();
      entry.failedWrites = 0;

      return true;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === HTTP_TOO_MANY) {
        throw error;
      }

      if (error.status >= HTTP_SERVER_ERROR && ++entry.failedWrites < MAX_FAILED_WRITES) {
        this.held++;

        return false;
      }

      entry.failedWrites = 0;
      this.refused++;

      return true;
    }
  }
}

function isFollowed(entry: BookState): entry is FollowedBook {
  return entry.book !== null;
}

function statusChange(entry: FollowedBook, book: SeekquelBook): StatusChange | null {
  const changedAt = book.statusChangedAt;

  if (changedAt === null || changedAt <= (entry.statusHandledAt ?? 0) || changedAt <= (entry.sourceMovedAt ?? entry.lastSentAt ?? 0) || entry.finishPending) {
    return null;
  }

  if (book.status === FINISHED) {
    return entry.finishedInSource ? null : 'finish';
  }

  if (book.status === READING) {
    return entry.finishedInSource && (book.fraction ?? 0) <= FURTHEST_PLACE_WRITTEN ? 'restart' : null;
  }

  return isSetAside(book.status) && !entry.finishedInSource ? book.status : null;
}

function placeToWrite(entry: FollowedBook, book: SeekquelBook, change: StatusChange | null): number | null {
  const fraction = book.resumeTo;
  const moving = book.status === READING ? change === null : isSetAside(change);

  if (!moving || fraction === null || fraction > FURTHEST_PLACE_WRITTEN || entry.finishedInSource) {
    return null;
  }

  return entry.lastFraction !== null && Math.abs(entry.lastFraction - fraction) < MIN_FRACTION_DELTA ? null : fraction;
}

function isSetAside(status: string | null): status is SetAside {
  return status !== null && SET_ASIDE.has(status);
}
