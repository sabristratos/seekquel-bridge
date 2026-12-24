import { asArray, asNumber, asString, field, HttpError } from '../http.js';
import type { AuthorisedClient } from './authorisedClient.js';
import type { SourceBook, SourceWriter } from './types.js';
import { clamp } from './values.js';

const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const READING = 'Reading';
const READ = 'Read';

interface Spot {
  readonly locator: Readonly<Record<string, unknown>>;
  readonly total: number;
  readonly progression: number;
  readonly href: string | null;
}

export class StorytellerWriter implements SourceWriter {
  constructor(private readonly client: AuthorisedClient) {}

  async place(book: SourceBook, fraction: number): Promise<number | null> {
    if (book.format !== 'epub') {
      return null;
    }

    const answer = await this.client.getOrNull(`/api/v2/books/${encodeURIComponent(book.id)}/read/~readium/positions.json`);
    const locator = locatorAt(asArray(field(answer, 'positions')).flatMap(spotOf), fraction);

    if (locator === null) {
      return null;
    }

    try {
      await this.client.request('POST', `/api/v2/books/${encodeURIComponent(book.id)}/positions`, { locator, timestamp: Date.now() });
    } catch (error) {
      if (error instanceof HttpError && error.status === HTTP_CONFLICT) {
        return null;
      }

      throw error;
    }

    return fraction;
  }

  async finish(book: SourceBook): Promise<number | null> {
    const place = await this.place(book, 1);

    await this.setStatus(book.id, READ);

    return place;
  }

  async restart(book: SourceBook, fraction: number): Promise<number | null> {
    const place = await this.place(book, fraction);

    await this.setStatus(book.id, READING);

    return place;
  }

  async setAside(): Promise<void> {}

  async ratings(): Promise<ReadonlyMap<string, number | null>> {
    const [books, rated] = await Promise.all([this.client.request('GET', '/api/v2/books'), this.rated()]);

    return new Map(
      asArray(books).flatMap((book) => {
        const id = asString(field(book, 'uuid'));

        return id === null ? [] : [[id, stars(rated.get(id))] as const];
      }),
    );
  }

  async rate(bookId: string, rating: number | null): Promise<number | null> {
    const path = `/api/v2/books/${encodeURIComponent(bookId)}/rating`;
    const current = (await this.rated()).get(bookId);
    const review = asString(field(current, 'review'));

    if (rating !== null) {
      await this.client.request('PUT', path, { rating, review });

      return rating;
    }

    if (review !== null) {
      return stars(current);
    }

    if (current !== undefined) {
      await this.client.request('DELETE', path);
    }

    return null;
  }

  private async rated(): Promise<ReadonlyMap<string, unknown>> {
    return new Map(
      asArray(await this.client.request('GET', '/api/v2/user/ratings')).flatMap((entry) => {
        const id = asString(field(entry, 'bookUuid'));

        return id === null ? [] : [[id, entry] as const];
      }),
    );
  }

  private async setStatus(bookId: string, name: string): Promise<void> {
    const statuses = asArray(await this.client.getOrNull('/api/v2/statuses'));
    const status = asString(field(statuses.find((entry) => asString(field(entry, 'name')) === name), 'uuid'));

    if (status === null) {
      return;
    }

    try {
      await this.client.request('PUT', `/api/v2/books/${encodeURIComponent(bookId)}/status`, { status });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== HTTP_FORBIDDEN) {
        throw error;
      }
    }
  }
}

function stars(entry: unknown): number | null {
  const rating = asNumber(field(entry, 'rating'));

  return rating === null || rating <= 0 ? null : rating;
}

function spotOf(entry: unknown): Spot[] {
  const locations = field(entry, 'locations');
  const total = asNumber(field(locations, 'totalProgression'));

  if (total === null) {
    return [];
  }

  return [
    {
      locator: entry as Readonly<Record<string, unknown>>,
      total,
      progression: asNumber(field(locations, 'progression')) ?? 0,
      href: asString(field(entry, 'href')),
    },
  ];
}

function locatorAt(spots: readonly Spot[], fraction: number): Readonly<Record<string, unknown>> | null {
  const index = spots.reduce((last, spot, at) => (spot.total <= fraction ? at : last), -1);
  const spot = spots[index];

  if (spot === undefined) {
    return null;
  }

  const next = spots[index + 1];
  const endTotal = next?.total ?? 1;
  const endProgression = next?.href === spot.href && next !== undefined ? next.progression : 1;
  const share = endTotal > spot.total ? clamp((fraction - spot.total) / (endTotal - spot.total)) : 0;

  return {
    ...spot.locator,
    locations: {
      ...(field(spot.locator, 'locations') as Readonly<Record<string, unknown>>),
      progression: spot.progression + share * (endProgression - spot.progression),
      totalProgression: fraction,
    },
  };
}
