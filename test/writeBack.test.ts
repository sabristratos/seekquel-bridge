import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/http.js';
import type { SeekquelBook, SeekquelClient, ShelfQuestion } from '../src/seekquel.js';
import type { SetAside, SourceBook, SourceWriter } from '../src/sources/types.js';
import { newBook, newListener, type BookState, type Listener } from '../src/state.js';
import { WriteBack, type WriteReport } from '../src/writeBack.js';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const MINUTE = 60_000;
const DOCUMENT = 'bo:1';
const KEY = 'device-key';
const BOOK: SourceBook = { id: '1', title: 'Frankenstein', authors: 'Mary Shelley', format: 'epub', identifiers: null, durationSeconds: null, hasCover: true };

interface World {
  books: SeekquelBook[];
  nextSince: string | null;
  asked: (string | null)[];
  shelved: string[][];
  calls: string[];
  ratings: Map<string, number | null>;
  library: Map<string, SourceBook>;
  failWith: Error | null;
  roundTo: number;
  placeable: boolean;
  listener: Listener;
  entry: BookState;
  now: number;
}

function world(entry: Partial<BookState> = {}, book: SourceBook = BOOK): World {
  const listener = { ...newListener({ kind: 'bookorbit', url: 'http://bo.test', token: 't', refreshToken: null }, 'tester'), deviceKey: KEY, pairedAt: NOW - 1000 * MINUTE };
  const state: BookState = { ...newBook(book), placed: true, lastFraction: 0.2, startFraction: 0.2, sourceMovedAt: NOW - 60 * MINUTE, ...entry };

  listener.books[DOCUMENT] = state;

  return { books: [], nextSince: 'next', asked: [], shelved: [], calls: [], ratings: new Map(), library: new Map(), failWith: null, roundTo: 1, placeable: true, listener, entry: state, now: NOW };
}

function seekquelBook(change: Partial<SeekquelBook> = {}): SeekquelBook {
  return { document: DOCUMENT, status: 'reading', statusChangedAt: NOW - 100 * MINUTE, rating: null, fraction: 0.2, resumeTo: null, paused: false, ...change };
}

function run(scene: World): Promise<WriteReport> {
  const write = <T>(call: string, answer: T): Promise<T> => {
    scene.calls.push(call);

    return scene.failWith === null ? Promise.resolve(answer) : Promise.reject(scene.failWith);
  };
  const writer: SourceWriter = {
    place: (book, fraction) => write(`place ${book.id} ${fraction}`, scene.placeable ? fraction : null),
    finish: (book, at) => write(`finish ${book.id} ${new Date(at).toISOString()}`, 1),
    restart: (book, fraction) => write(`restart ${book.id} ${fraction}`, fraction),
    setAside: (book, status: SetAside) => write(`setAside ${book.id} ${status}`, undefined),
    ratings: async () => scene.ratings,
    rate: async (id, rating) => {
      const stored = rating === null ? null : Math.round(rating / scene.roundTo) * scene.roundTo;

      await write(`rate ${id} ${rating}`, null);
      scene.ratings.set(id, stored);

      return stored;
    },
  };
  const seekquel = {
    booksSince: async (_key: string, since: string | null) => {
      scene.asked.push(since);

      return { books: scene.books, nextSince: scene.nextSince };
    },
    pushPlace: async (_key: string, document: string, _book: SourceBook, fraction: number, seconds: number | null) => {
      scene.calls.push(`confirm ${document} ${fraction} ${seconds}`);
    },
    rate: async (_key: string, document: string, rating: number | null) => {
      scene.calls.push(`seekquel rate ${document} ${rating}`);

      return rating;
    },
    shelve: async (_key: string, questions: readonly ShelfQuestion[]) => {
      scene.shelved.push(questions.map((question) => question.document));

      return questions.map(({ document, rating }) => {
        const here = scene.books.find((book) => book.document === document);

        return { document, matched: true, paused: here?.paused === true, rating: here?.rating ?? rating };
      });
    },
  } as unknown as SeekquelClient;
  const source = { key: 'bo', writer, book: async (id: string) => scene.library.get(id) ?? null };

  return new WriteBack(source, seekquel, () => scene.now).run(scene.listener, KEY);
}

test('a further place is written once, reported back, and starts no reading of its own', async () => {
  const scene = world();
  scene.books = [seekquelBook({ resumeTo: 0.6 })];

  const report = await run(scene);

  assert.deepEqual(scene.calls, ['place 1 0.6', `confirm ${DOCUMENT} 0.6 null`]);
  assert.equal(report.places, 1);
  assert.equal(scene.entry.lastFraction, 0.6);
  assert.equal(scene.entry.startFraction, 0.6);

  scene.calls = [];
  await run(scene);

  assert.deepEqual(scene.calls, []);
});

test('an audiobook place is reported back in seconds', async () => {
  const scene = world({}, { ...BOOK, format: 'audiobook', durationSeconds: 36000 });
  scene.books = [seekquelBook({ resumeTo: 0.5 })];

  await run(scene);

  assert.equal(scene.calls[1], `confirm ${DOCUMENT} 0.5 18000`);
});

test('a place near the end is left alone, because the server would call it finished', async () => {
  const scene = world();
  scene.books = [seekquelBook({ resumeTo: 0.985 })];

  await run(scene);

  assert.deepEqual(scene.calls, []);
});

test('a place the server cannot take is not reported back', async () => {
  const scene = world();
  scene.placeable = false;
  scene.books = [seekquelBook({ resumeTo: 0.6 })];

  const report = await run(scene);

  assert.deepEqual(scene.calls, ['place 1 0.6']);
  assert.equal(report.places, 0);
  assert.equal(scene.entry.lastFraction, 0.2);
});

test('a book being read on the server right now waits, and is written once it goes quiet', async () => {
  const scene = world({ sourceMovedAt: NOW - MINUTE });
  scene.books = [seekquelBook({ resumeTo: 0.6 })];

  const report = await run(scene);

  assert.deepEqual(scene.calls, []);
  assert.equal(report.held, 1);
  assert.equal(scene.listener.returnSince, null);

  scene.now = NOW + 10 * MINUTE;
  await run(scene);

  assert.equal(scene.calls[0], 'place 1 0.6');
  assert.equal(scene.listener.returnSince, 'next');
});

test('a book finished in Seekquel is finished on the server on that day, once, and never sent back as news', async () => {
  const scene = world();
  scene.books = [seekquelBook({ status: 'read', statusChangedAt: NOW - 10 * MINUTE, fraction: 1 })];

  await run(scene);
  await run(scene);

  assert.deepEqual(scene.calls, ['finish 1 2026-12-24T11:50:00.000Z']);
  assert.equal(scene.entry.finishedSent, true);
  assert.equal(scene.entry.finishedInSource, true);
  assert.equal(scene.entry.finishPending, false);
});

test('a finish older than the last reading on the server is not written', async () => {
  const scene = world({ sourceMovedAt: NOW - 20 * MINUTE });
  scene.books = [seekquelBook({ status: 'read', statusChangedAt: NOW - 30 * MINUTE, fraction: 1 })];

  await run(scene);

  assert.deepEqual(scene.calls, []);
});

test('a finish the server itself made is never written back to it', async () => {
  const scene = world({ finishedInSource: true, finishedSent: true, lastFraction: 1 });
  scene.books = [seekquelBook({ status: 'read', statusChangedAt: NOW - 10 * MINUTE, fraction: 1 })];

  await run(scene);

  assert.deepEqual(scene.calls, []);
});

test('reading again in Seekquel starts the book again on the server', async () => {
  const scene = world({ finishedInSource: true, finishedSent: true, lastFraction: 1, startFraction: null });
  scene.books = [seekquelBook({ statusChangedAt: NOW - 10 * MINUTE, fraction: 0.03 })];

  await run(scene);
  await run(scene);

  assert.deepEqual(scene.calls, ['restart 1 0.03', `confirm ${DOCUMENT} 0.03 null`]);
  assert.equal(scene.entry.finishedInSource, false);
  assert.equal(scene.entry.lastFraction, 0.03);
});

test('a finish still waiting to reach Seekquel is not undone by its older state', async () => {
  const scene = world({ finishedInSource: true, finishPending: true, lastFraction: 1 });
  scene.books = [seekquelBook({ statusChangedAt: NOW - 10 * MINUTE })];

  await run(scene);

  assert.deepEqual(scene.calls, []);
});

for (const status of ['paused', 'did_not_finish'] as const) {
  test(`a book set to ${status} takes its further place first and its status last`, async () => {
    const scene = world();
    scene.books = [seekquelBook({ status, statusChangedAt: NOW - 10 * MINUTE, resumeTo: 0.4 })];

    await run(scene);
    await run(scene);

    assert.deepEqual(scene.calls, ['place 1 0.4', `confirm ${DOCUMENT} 0.4 null`, `setAside 1 ${status}`]);
  });
}

test('a book moved to want to read changes nothing on the server', async () => {
  const scene = world();
  scene.books = [seekquelBook({ status: 'want_to_read', statusChangedAt: NOW - 10 * MINUTE })];

  await run(scene);

  assert.deepEqual(scene.calls, []);
});

test('a book kept out of syncing, and one this account never opened, are left alone', async () => {
  const scene = world();
  scene.ratings.set('1', 2);
  scene.books = [seekquelBook({ paused: true, resumeTo: 0.6, rating: 5 }), seekquelBook({ document: 'bo:other', resumeTo: 0.6, rating: 5 })];

  await run(scene);

  assert.deepEqual(scene.calls, []);
});

test('a first look fills whichever side has no rating and changes neither one that has', async () => {
  const empty = world();
  empty.ratings.set('1', null);
  empty.books = [seekquelBook({ rating: 4 })];
  await run(empty);

  assert.deepEqual(empty.calls, ['rate 1 4']);

  const rated = world();
  rated.ratings.set('1', 3);
  rated.books = [seekquelBook({ rating: null })];
  await run(rated);

  const both = world();
  both.ratings.set('1', 3);
  both.books = [seekquelBook({ rating: 5 })];
  await run(both);

  assert.deepEqual([rated.calls, both.calls], [[], []]);
  assert.deepEqual(rated.entry.rating, { seekquel: 3, source: 3 });
  assert.deepEqual(both.entry.rating, { seekquel: 5, source: 3 });
});

test('books the server already had are looked up once, rated ones first, and never followed', async () => {
  const scene = world();
  scene.ratings.set('2', null).set('3', 4);
  scene.library.set('2', { ...BOOK, id: '2' }).set('3', { ...BOOK, id: '3' });

  const report = await run(scene);
  await run(scene);

  assert.deepEqual(scene.shelved, [['bo:3', 'bo:2']]);
  assert.equal(report.matched, 2);
  assert.deepEqual(scene.calls, []);
  assert.deepEqual(Object.keys(scene.listener.books), [DOCUMENT]);
  assert.deepEqual(scene.listener.shelved['bo:3']?.rating, { seekquel: 4, source: 4 });
});

test('an older book rated later on either side reaches the other', async () => {
  const scene = world();
  scene.ratings.set('2', null);
  scene.library.set('2', { ...BOOK, id: '2' });
  await run(scene);

  scene.ratings.set('2', 3);
  await run(scene);
  assert.deepEqual(scene.calls, ['seekquel rate bo:2 3']);

  scene.calls = [];
  scene.books = [seekquelBook({ document: 'bo:2', rating: 5, resumeTo: 0.6, status: 'read' })];
  await run(scene);
  assert.deepEqual(scene.calls, ['rate 2 5']);
});

test('older books are sent a batch at a time', async () => {
  const scene = world();

  for (let id = 2; id <= 61; id++) {
    scene.ratings.set(String(id), null);
    scene.library.set(String(id), { ...BOOK, id: String(id) });
  }

  await run(scene);
  await run(scene);
  await run(scene);

  assert.deepEqual(scene.shelved.map((batch) => batch.length), [50, 10]);
});

test('a rating changed on either side reaches the other, rounded or not, and never bounces', async () => {
  const scene = world();
  scene.ratings.set('1', null);
  scene.books = [seekquelBook({ rating: 4.5 })];

  await run(scene);
  assert.equal(scene.ratings.get('1'), 5);

  await run(scene);
  scene.books = [];
  await run(scene);
  assert.deepEqual(scene.calls, ['rate 1 4.5']);

  scene.ratings.set('1', 2);
  scene.calls = [];
  await run(scene);
  assert.deepEqual(scene.calls, [`seekquel rate ${DOCUMENT} 2`]);

  scene.books = [seekquelBook({ rating: 2 })];
  await run(scene);
  assert.deepEqual(scene.calls, [`seekquel rate ${DOCUMENT} 2`]);

  scene.books = [seekquelBook({ rating: null })];
  await run(scene);
  assert.equal(scene.ratings.get('1'), null);
});

test('when both sides changed the rating, Seekquel wins', async () => {
  const scene = world({ rating: { seekquel: 3, source: 3 } });
  scene.ratings.set('1', 1);
  scene.books = [seekquelBook({ rating: 5 })];

  await run(scene);

  assert.deepEqual(scene.calls, ['rate 1 5']);
});

test('a server that refuses a rating is asked once, and the rest still goes through', async () => {
  const scene = world();
  scene.ratings.set('1', null);
  scene.failWith = new HttpError('BookOrbit', 403, null, 'refused');
  scene.books = [seekquelBook({ rating: 4 })];

  const report = await run(scene);
  await run(scene);

  assert.equal(report.refused, 1);
  assert.deepEqual(scene.calls, ['rate 1 4']);
  assert.equal(scene.listener.returnSince, 'next');
});

test('a server in trouble is tried again, and given up on after five passes', async () => {
  const scene = world();
  scene.failWith = new HttpError('BookOrbit', 500, null, 'broken');
  scene.books = [seekquelBook({ resumeTo: 0.6 })];

  for (let pass = 0; pass < 4; pass++) {
    assert.equal((await run(scene)).held, 1);
    assert.equal(scene.listener.returnSince, null);
  }

  assert.equal((await run(scene)).refused, 1);
  assert.equal(scene.listener.returnSince, 'next');
});

test('being told to slow down, or losing the network, stops the pass and forgets nothing', async () => {
  for (const error of [new HttpError('BookOrbit', 429, null, 'slow down'), new Error('offline')]) {
    const scene = world();
    scene.failWith = error;
    scene.books = [seekquelBook({ resumeTo: 0.6 })];

    await assert.rejects(run(scene));
    assert.equal(scene.listener.returnSince, null);

    scene.failWith = null;
    await run(scene);
    assert.equal(scene.entry.lastFraction, 0.6);
  }
});

test('the first look asks for everything and later ones only for changes', async () => {
  const scene = world();

  await run(scene);
  await run(scene);

  assert.deepEqual(scene.asked, [null, 'next']);
});
