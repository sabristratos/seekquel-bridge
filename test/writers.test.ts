import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { HttpError } from '../src/http.js';
import { ListenerRunner } from '../src/runner.js';
import { SeekquelClient } from '../src/seekquel.js';
import { AudiobookshelfWriter } from '../src/sources/audiobookshelfWriter.js';
import type { AuthorisedClient } from '../src/sources/authorisedClient.js';
import { BookOrbitWriter } from '../src/sources/bookorbitWriter.js';
import { GrimmoryWriter } from '../src/sources/grimmoryWriter.js';
import { StorytellerWriter } from '../src/sources/storytellerWriter.js';
import type { SourceBook } from '../src/sources/types.js';
import { newBook, newListener } from '../src/state.js';

const FINISHED_AT = Date.parse('2026-12-20T12:00:00Z');
const EBOOK: SourceBook = { id: '1', title: 'Emma', authors: null, format: 'epub', identifiers: null, durationSeconds: null, hasCover: false };
const AUDIOBOOK: SourceBook = { ...EBOOK, format: 'audiobook', durationSeconds: 1000 };

type Answer = unknown | ((body: unknown) => unknown);

function server(routes: Readonly<Record<string, Answer>>): { client: AuthorisedClient; sent: [string, unknown][] } {
  const sent: [string, unknown][] = [];
  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const route = `${method} ${path}`;

    if (method !== 'GET') {
      sent.push([route, body]);
    }

    const answer = routes[route];

    return typeof answer === 'function' ? answer(body) : answer ?? null;
  };

  return { client: { request, getOrNull: (path: string) => request('GET', path) } as unknown as AuthorisedClient, sent };
}

function refuse(status: number): () => never {
  return () => {
    throw new HttpError('Server', status, null, 'refused');
  };
}

test('Audiobookshelf takes a place in an audiobook, a finish and a fresh start, and no place in an ebook', async () => {
  const { client, sent } = server({});
  const writer = new AudiobookshelfWriter(client);

  assert.equal(await writer.place(AUDIOBOOK, 0.25), 0.25);
  assert.equal(await writer.place(EBOOK, 0.25), null);
  assert.equal(await writer.finish(AUDIOBOOK, FINISHED_AT), 1);
  assert.equal(await writer.restart(AUDIOBOOK, 0), 0);
  assert.deepEqual(sent, [
    ['PATCH /api/me/progress/1', { currentTime: 250, duration: 1000, progress: 0.25 }],
    ['PATCH /api/me/progress/1', { isFinished: true, finishedAt: FINISHED_AT }],
    ['PATCH /api/me/progress/1', { isFinished: false }],
  ]);
});

const POSITIONS = {
  positions: [
    { href: 'one.xhtml', type: 'text/html', locations: { progression: 0, position: 1, totalProgression: 0 } },
    { href: 'one.xhtml', type: 'text/html', locations: { progression: 0.5, position: 2, totalProgression: 0.25 } },
    { href: 'two.xhtml', type: 'text/html', locations: { progression: 0, position: 3, totalProgression: 0.5 } },
  ],
};
const STATUSES = [{ uuid: 'r', name: 'Reading' }, { uuid: 'd', name: 'Read' }];

test('Storyteller is given the spot in the right chapter, between two known positions', async () => {
  const { client, sent } = server({ 'GET /api/v2/books/1/read/~readium/positions.json': POSITIONS });
  const writer = new StorytellerWriter(client);

  assert.equal(await writer.place(EBOOK, 0.375), 0.375);
  assert.equal(await writer.place(EBOOK, 0.75), 0.75);

  const locators = sent.map(([, body]) => (body as { locator: { href: string; locations: Record<string, number> } }).locator);

  assert.deepEqual(locators.map((locator) => [locator.href, locator.locations.progression, locator.locations.totalProgression]), [
    ['one.xhtml', 0.75, 0.375],
    ['two.xhtml', 0.5, 0.75],
  ]);
});

test('Storyteller leaves a newer place alone, and a book it cannot open has no place', async () => {
  const newer = server({ 'GET /api/v2/books/1/read/~readium/positions.json': POSITIONS, 'POST /api/v2/books/1/positions': refuse(409) });

  assert.equal(await new StorytellerWriter(newer.client).place(EBOOK, 0.3), null);
  assert.equal(await new StorytellerWriter(server({}).client).place(EBOOK, 0.3), null);
});

test('Storyteller finishes a book by place and status, even for an account that may not set a status', async () => {
  const allowed = server({ 'GET /api/v2/books/1/read/~readium/positions.json': POSITIONS, 'GET /api/v2/statuses': STATUSES });

  assert.equal(await new StorytellerWriter(allowed.client).finish(EBOOK), 1);
  assert.deepEqual(allowed.sent.at(-1), ['PUT /api/v2/books/1/status', { status: 'd' }]);

  const limited = server({
    'GET /api/v2/books/1/read/~readium/positions.json': POSITIONS,
    'GET /api/v2/statuses': STATUSES,
    'PUT /api/v2/books/1/status': refuse(403),
  });

  assert.equal(await new StorytellerWriter(limited.client).finish(EBOOK), 1);
});

test('Storyteller keeps the review a rating came with, and never deletes one', async () => {
  const reviewed = server({ 'GET /api/v2/user/ratings': [{ bookUuid: '1', rating: 3, review: 'Lovely' }] });
  const writer = new StorytellerWriter(reviewed.client);

  assert.equal(await writer.rate('1', 4.5), 4.5);
  assert.equal(await writer.rate('1', null), 3);
  assert.deepEqual(reviewed.sent, [['PUT /api/v2/books/1/rating', { rating: 4.5, review: 'Lovely' }]]);

  const plain = server({ 'GET /api/v2/user/ratings': [{ bookUuid: '1', rating: 3, review: null }] });

  assert.equal(await new StorytellerWriter(plain.client).rate('1', null), null);
  assert.deepEqual(plain.sent, [['DELETE /api/v2/books/1/rating', undefined]]);
});

test('BookOrbit finds the right audio file, keeps a book reading, and rates in whole stars', async () => {
  const detail = { files: [{ id: 7, durationSeconds: 400, format: 'mp3' }, { id: 8, durationSeconds: 600, format: 'mp3' }], readStatus: { status: 'read' } };
  const { client, sent } = server({ 'GET /api/v1/books/1': detail });
  const writer = new BookOrbitWriter(client);

  assert.equal(await writer.place(AUDIOBOOK, 0.7), 0.7);
  assert.deepEqual(sent, [
    ['PATCH /api/v1/books/1/audio-progress', { percentage: 70, currentFileId: 8, positionSeconds: 300 }],
    ['PATCH /api/v1/books/1/status', { status: 'reading' }],
  ]);
  assert.equal(await writer.rate('1', 4.5), 5);
  assert.equal(await writer.rate('1', 0.25), 1);
  assert.equal(await writer.rate('1', null), null);
});

test('BookOrbit writes no place it did not save or cannot hold', async () => {
  const text = { files: [{ id: 3, format: 'epub', role: 'primary' }], readStatus: { status: 'reading' } };
  const stale = server({ 'GET /api/v1/books/1': text, 'PUT /api/v1/reading-progress': { results: [{ status: 'conflict' }] } });
  const pdf = server({ 'GET /api/v1/books/1': { files: [{ id: 3, format: 'pdf', role: 'primary' }] } });

  assert.equal(await new BookOrbitWriter(stale.client).place(EBOOK, 0.4), null);
  assert.equal(await new BookOrbitWriter(pdf.client).place(EBOOK, 0.4), null);
  assert.deepEqual(pdf.sent, []);
});

test('BookOrbit finishes without a date when it refuses the one it is given', async () => {
  const { client, sent } = server({
    'PATCH /api/v1/books/1/status': (body: unknown) => ('finishedAt' in (body as object) ? refuse(400)() : null),
  });

  assert.equal(await new BookOrbitWriter(client).finish(EBOOK, FINISHED_AT), 1);
  assert.deepEqual(sent.map(([, body]) => body), [{ status: 'read', finishedAt: '2026-12-20' }, { status: 'read' }]);
});

test('Grimmory takes half stars as tenths, an audio place inside its own track, and only an EPUB place', async () => {
  const { client, sent } = server({
    'GET /api/v1/audiobooks/1/info': { bookFileId: 5, folderBased: true, tracks: [{ index: 0, durationMs: 400_000 }, { index: 1, durationMs: 600_000 }] },
    'GET /api/v1/books/1': { primaryFile: { id: 9, bookType: 'PDF' } },
  });
  const writer = new GrimmoryWriter(client, async () => [{ id: 1, personalRating: 9 }, { id: 2, personalRating: null }], () => undefined);

  assert.equal(await writer.place(AUDIOBOOK, 0.70004), 0.7);
  assert.equal(await writer.place(EBOOK, 0.4), null);
  assert.equal(await writer.rate('1', 4.5), 4.5);
  assert.equal(await writer.rate('1', null), null);
  assert.deepEqual([...(await writer.ratings())], [['1', 4.5], ['2', null]]);
  assert.deepEqual(sent, [
    ['POST /api/v1/books/progress', { bookId: 1, fileProgress: { bookFileId: 5, positionData: '300000', positionHref: '1', progressPercent: 70 } }],
    ['PUT /api/v1/books/personal-rating', { ids: [1], rating: 9 }],
    ['POST /api/v1/books/reset-personal-rating', [1]],
  ]);
});

test('every page of changed books is read, and the next look starts from the first page', async () => {
  const asked: string[] = [];
  const pages = [
    { data: [{ document: 'a', book: { status: 'reading', percentage: 0.4 }, resume: null }], meta: { next_cursor: 'c2' }, next_since: 'first' },
    { data: [{ document: 'unplaced', book: null }, { document: 'b', book: { status: 'read' }, resume: { to_percentage: 0.6 } }], meta: { next_cursor: null }, next_since: 'second' },
  ];
  const client = new SeekquelClient('http://seekquel.test/reading', async (url) => {
    asked.push(String(url));

    return new Response(JSON.stringify(pages[asked.length - 1]), { status: 200 });
  });
  const { books, nextSince } = await client.booksSince('key', '2026-12-24T10:00:00+00:00');

  assert.deepEqual(books.map((book) => book.document), ['a', 'b']);
  assert.equal(nextSince, 'first');
  assert.match(asked[0] ?? '', /since=2026-12-24T10%3A00%3A00%2B00%3A00/);
  assert.match(asked[1] ?? '', /cursor=c2/);
});

test('nothing is asked or written while the switch is off, a refusal is told, and switching off forgets the cursor', async () => {
  const answer = { writeBack: false, reachable: true };
  const calls: string[] = [];
  const listener = { ...newListener({ kind: 'audiobookshelf', url: 'http://abs.test', token: 't', refreshToken: null }, 'jo'), deviceKey: 'key', pairedAt: 1, returnSince: 'old' };
  const document = 'abs:1';

  listener.books[document] = { ...newBook(AUDIOBOOK), placed: true, lastFraction: 0.1 };

  const seekquel = {
    describeDevice: async () => {
      if (!answer.reachable) {
        throw new Error('Seekquel did not answer.');
      }

      return { latestVersion: null, writeBack: answer.writeBack };
    },
    booksSince: async () => {
      calls.push('asked');

      return { books: [{ document, status: 'reading', statusChangedAt: null, rating: null, fraction: 0.5, resumeTo: 0.5, paused: false }], nextSince: 'new' };
    },
  } as unknown as SeekquelClient;
  const runner = new ListenerRunner(listener, {
    config: loadConfig({}),
    seekquel,
    fetcher: async (_url, init) => new Response(init?.method === 'PATCH' ? '{}' : '{"mediaProgress":[],"sessions":[],"numPages":0}', { status: init?.method === 'PATCH' ? 403 : 200 }),
    now: () => Date.parse('2026-12-24T12:00:00Z'),
    save: async () => undefined,
    log: () => undefined,
  });

  runner.checkNow();
  await runner.tick();
  assert.deepEqual([calls.length, listener.returnSince, runner.problem], [0, null, null]);

  answer.writeBack = true;
  runner.checkNow();
  await runner.tick();
  assert.deepEqual([calls.length, listener.returnSince, runner.updatesRefused, runner.lastSyncOk], [1, 'new', true, true]);

  answer.reachable = false;
  runner.checkNow();
  await runner.tick();
  assert.deepEqual([calls.length, listener.returnSince, runner.lastSyncOk], [1, 'new', true]);

  answer.reachable = true;
  answer.writeBack = false;
  runner.checkNow();
  await runner.tick();
  runner.stop();
  assert.deepEqual([calls.length, listener.returnSince, runner.updatesRefused], [1, null, false]);
});
