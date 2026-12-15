import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/http.js';
import { GrimmorySource } from '../src/sources/grimmory.js';
import { isGrimmory, renewGrimmory, signInToGrimmory } from '../src/sources/grimmoryAccess.js';
import { detectServer } from '../src/sources/servers.js';
import { SignInRefusedError, SourceSignedOutError } from '../src/sources/types.js';
import type { SourceAccess } from '../src/state.js';
import { localDate } from '../src/sync.js';

const URL_HOME = 'http://grimmory.test';
const NOW = Date.parse('2026-12-14T12:00:00Z');
const EARLIER = NOW - 3_600_000;
const SINCE = NOW - 7_200_000;

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function epubBook(id: number, status: string, percentage: number, lastRead: number, libraryId = 1): Record<string, unknown> {
  return {
    id,
    libraryId,
    readStatus: status,
    lastReadTime: iso(lastRead),
    primaryFile: { bookType: 'EPUB' },
    epubProgress: { percentage },
    koreaderProgress: { percentage: 100 },
  };
}

function audioBook(id: number, status: string, percentage: number, positionMs: number, lastRead: number): Record<string, unknown> {
  return {
    id,
    libraryId: 1,
    readStatus: status,
    lastReadTime: iso(lastRead),
    primaryFile: { bookType: 'AUDIOBOOK' },
    audiobookProgress: { percentage, positionMs },
  };
}

interface Scene {
  books: Record<string, unknown>[];
  sessions: Record<string, Record<string, unknown>[]>;
  details: Record<string, Record<string, unknown>>;
  asked: string[];
}

function sceneFetcher(scene: Scene): typeof fetch {
  return async (input) => {
    const url = new URL(String(input));

    scene.asked.push(url.pathname);

    if (url.pathname === '/api/v1/books') {
      return answer(200, scene.books);
    }

    const sessions = /^\/api\/v1\/reading-sessions\/book\/([^/]+)$/.exec(url.pathname);

    if (sessions !== null) {
      return answer(200, { content: scene.sessions[sessions[1] ?? ''] ?? [] });
    }

    const detail = /^\/api\/v1\/books\/([^/]+)$/.exec(url.pathname);

    if (detail !== null) {
      const found = scene.details[detail[1] ?? ''];

      return found === undefined ? answer(404, {}) : answer(200, found);
    }

    return answer(404, {});
  };
}

function emptyScene(): Scene {
  return { books: [], sessions: {}, details: {}, asked: [] };
}

function source(scene: Scene, libraries: readonly string[] = []): GrimmorySource {
  const access: SourceAccess = { kind: 'grimmory', url: URL_HOME, token: 'access', refreshToken: 'refresh' };

  return new GrimmorySource(access, libraries, sceneFetcher(scene), async () => undefined, () => NOW);
}

test('a Grimmory server is told apart from other servers and from BookLore', async () => {
  const health = answer(200, { status: 200, message: 'Pong', data: { status: 'UP', version: '3.6.0' } });
  const grimmory: typeof fetch = async (input) =>
    new URL(String(input)).pathname === '/api/v1/healthcheck'
      ? health.clone()
      : answer(401, null, { 'www-authenticate': 'Basic realm="Grimmory OPDS"' });
  const booklore: typeof fetch = async (input) =>
    new URL(String(input)).pathname === '/api/v1/healthcheck'
      ? health.clone()
      : answer(401, null, { 'www-authenticate': 'Basic realm="Booklore OPDS"' });
  const other: typeof fetch = async () => answer(404, {});

  assert.equal(await isGrimmory(grimmory, URL_HOME), true);
  assert.equal(await isGrimmory(booklore, URL_HOME), false);
  assert.equal(await isGrimmory(other, URL_HOME), false);
  assert.equal((await detectServer(grimmory, URL_HOME))?.kind, 'grimmory');
});

test('signing in keeps both tokens, and a refused password says so', async () => {
  const fetcher: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { password?: string };

    return new URL(String(input)).pathname === '/api/v1/auth/login' && body.password === 'right'
      ? answer(200, { accessToken: 'a1', refreshToken: 'r1', expires: 7200 })
      : answer(401, {});
  };
  const signedIn = await signInToGrimmory(fetcher, URL_HOME, 'sabri', 'right');

  assert.deepEqual(signedIn.access, { kind: 'grimmory', url: URL_HOME, token: 'a1', refreshToken: 'r1' });
  assert.equal(signedIn.name, 'sabri');
  await assert.rejects(signInToGrimmory(fetcher, URL_HOME, 'sabri', 'wrong'), SignInRefusedError);
});

test('renewing stores the rotated refresh token, and a revoked one gives nothing', async () => {
  const fetcher: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { refreshToken?: string };

    return body.refreshToken === 'r1' ? answer(200, { accessToken: 'a2', refreshToken: 'r2' }) : answer(401, {});
  };

  assert.deepEqual(await renewGrimmory(fetcher, { kind: 'grimmory', url: URL_HOME, token: 'a1', refreshToken: 'r1' }), {
    kind: 'grimmory',
    url: URL_HOME,
    token: 'a2',
    refreshToken: 'r2',
  });
  assert.equal(await renewGrimmory(fetcher, { kind: 'grimmory', url: URL_HOME, token: 'a1', refreshToken: 'gone' }), null);
  assert.equal(await renewGrimmory(fetcher, { kind: 'grimmory', url: URL_HOME, token: 'a1', refreshToken: null }), null);
});

test('a renewal the server could not answer is an error, never a signed-out reader', async () => {
  const access: SourceAccess = { kind: 'grimmory', url: URL_HOME, token: 'a1', refreshToken: 'r1' };

  await assert.rejects(renewGrimmory(async () => answer(429, {}), access), HttpError);
  await assert.rejects(renewGrimmory(async () => answer(503, {}), access), HttpError);
  assert.equal(await renewGrimmory(async () => answer(403, {}), access), null);
});

test('progress reads the place that matches the book file and treats READ as finished', async () => {
  const scene = emptyScene();

  scene.books = [
    epubBook(1, 'READING', 42.5, EARLIER),
    epubBook(2, 'READ', 100, EARLIER),
    audioBook(3, 'READING', 25, 450_000, EARLIER),
    epubBook(4, 'UNREAD', 0, EARLIER),
    epubBook(5, 'READING', 10, SINCE - 1000),
  ];

  const progress = await source(scene).progressSince(SINCE);
  const byBook = new Map(progress.map((entry) => [entry.bookId, entry]));

  assert.deepEqual([...byBook.keys()].sort(), ['1', '2', '3']);
  assert.equal(byBook.get('1')?.fraction, 0.425);
  assert.equal(byBook.get('1')?.finished, false);
  assert.equal(byBook.get('2')?.finished, true);
  assert.equal(byBook.get('2')?.fraction, 1);
  assert.equal(byBook.get('3')?.fraction, 0.25);
  assert.equal(byBook.get('3')?.positionSeconds, 450);
});

test('a place changed in the same second as the cursor is still read', async () => {
  const scene = emptyScene();

  scene.books = [epubBook(1, 'READING', 10, SINCE)];

  assert.deepEqual((await source(scene).progressSince(SINCE)).map((entry) => entry.bookId), ['1']);
});

test('a library filter keeps other libraries out', async () => {
  const scene = emptyScene();

  scene.books = [epubBook(1, 'READING', 10, EARLIER, 1), epubBook(2, 'READING', 10, EARLIER, 2)];

  assert.deepEqual((await source(scene, ['2']).progressSince(SINCE)).map((entry) => entry.bookId), ['2']);
});

test('sittings come from each book that may have new sessions, split by day', async () => {
  const scene = emptyScene();

  scene.books = [epubBook(1, 'READING', 10, EARLIER), epubBook(2, 'READ', 100, SINCE - 5000)];
  scene.sessions = {
    '1': [
      { id: 91, startTime: iso(EARLIER - 600_000), endTime: iso(EARLIER), durationSeconds: 600 },
      { id: 90, startTime: iso(SINCE - 900_000), endTime: iso(SINCE - 300_000), durationSeconds: 600 },
    ],
    '2': [{ id: 80, startTime: iso(EARLIER), endTime: iso(EARLIER + 60_000), durationSeconds: 60 }],
  };

  const sittings = await source(scene).sittingsSince(SINCE);

  assert.deepEqual(sittings, [
    { bookId: '1', sittingId: '91', date: localDate(EARLIER), seconds: 600, updatedAt: EARLIER },
  ]);
  assert.equal(scene.asked.some((path) => path.endsWith('/book/2')), false);
});

test('book details give title, authors, identifiers and audiobook length', async () => {
  const scene = emptyScene();

  scene.details['3'] = {
    id: 3,
    libraryId: 1,
    primaryFile: { bookType: 'AUDIOBOOK' },
    audiobookProgress: { percentage: 5, positionMs: 1000 },
    metadata: {
      title: 'Frankenstein',
      authors: ['Mary Shelley'],
      isbn13: '9780141439471',
      audibleId: 'B00AUDIO01',
      audiobookCoverUpdatedOn: iso(EARLIER),
      audiobookMetadata: { durationSeconds: 1800 },
    },
  };

  assert.deepEqual(await source(scene).book('3'), {
    id: '3',
    title: 'Frankenstein',
    authors: 'Mary Shelley',
    format: 'audiobook',
    identifiers: 'isbn:9780141439471\nasin:B00AUDIO01',
    durationSeconds: 1800,
    hasCover: true,
  });
  assert.equal(await source(scene).book('404'), null);
});

test('a cover falls back to the audiobook picture and gives nothing when there is none', async () => {
  const access: SourceAccess = { kind: 'grimmory', url: URL_HOME, token: 'access', refreshToken: null };
  const fetcher: typeof fetch = async (input) => {
    const path = new URL(String(input)).pathname;

    return path.endsWith('/book/2/audiobook-thumbnail')
      ? new Response('img', { status: 200, headers: { 'content-type': 'image/png' } })
      : answer(404, {});
  };
  const grimmory = new GrimmorySource(access, [], fetcher, async () => undefined, () => NOW);

  assert.equal((await grimmory.cover('2'))?.type, 'image/png');
  assert.equal(await grimmory.cover('1'), null);
});

test('a sign-in the server no longer accepts and cannot renew is a signed-out error', async () => {
  const access: SourceAccess = { kind: 'grimmory', url: URL_HOME, token: 'old', refreshToken: null };
  const refuse: typeof fetch = async () => answer(401, {});

  await assert.rejects(new GrimmorySource(access, [], refuse, async () => undefined, () => NOW).progressSince(SINCE), SourceSignedOutError);
});
