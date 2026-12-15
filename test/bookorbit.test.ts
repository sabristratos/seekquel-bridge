import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { HttpError, UnreachableError } from '../src/http.js';
import { SeekquelClient } from '../src/seekquel.js';
import { BookOrbitSource, isoWeeksBetween, utcIsoWeek } from '../src/sources/bookorbit.js';
import { splitAcrossDays } from '../src/sources/values.js';
import { isBookOrbit, renewBookOrbit, signInToBookOrbit } from '../src/sources/bookorbitAccess.js';
import { detectServer } from '../src/sources/servers.js';
import { SignInRefusedError, SourceSignedOutError } from '../src/sources/types.js';
import { newListener, type Listener, type SourceAccess } from '../src/state.js';
import { isWaiting, localDate, Syncer } from '../src/sync.js';

const URL_HOME = 'http://bookorbit.test';
const SEEKQUEL_URL = 'http://seekquel.test/reading';
const PAIRED_AT = Date.parse('2026-11-21T08:00:00Z');
const AFTER_PAIRING = PAIRED_AT + 60_000;
const TODAY = localDate(AFTER_PAIRING);

function answer(status: number, body: unknown, headers?: Record<string, string | string[]>): Response {
  const responseHeaders = new Headers();

  for (const [key, value] of Object.entries(headers ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) {
        responseHeaders.append(key, item);
      }
    } else {
      responseHeaders.set(key, value);
    }
  }

  return new Response(body === null ? null : JSON.stringify(body), { status, headers: responseHeaders });
}

interface BookOrbitScene {
  queryItems: Record<string, unknown>[];
  books: Record<string, Record<string, unknown>>;
  audioProgress: Record<string, Record<string, unknown> | null>;
  textProgress: Record<string, Record<string, unknown>[]>;
  sittingsByWeek: Record<string, Record<string, unknown>[]>;
  seekquelStatus: number;
  sent: { method: string; path: string; body: Record<string, unknown> }[];
}

function epubItem(id: number, status: string, progress: number | null, updatedAt: number, libraryId = 1): Record<string, unknown> {
  return {
    id,
    libraryId,
    title: 'Piranesi',
    authors: ['Susanna Clarke'],
    files: [{ id: 10 + id, format: 'epub', role: 'primary', durationSeconds: null }],
    readingProgress: progress,
    readStatus: { status, source: 'auto', startedAt: null, finishedAt: null, updatedAt: new Date(updatedAt).toISOString() },
  };
}

function epubDetail(id: number, libraryId = 1): Record<string, unknown> {
  return {
    id,
    libraryId,
    title: 'Piranesi',
    authors: [{ id: 1, name: 'Susanna Clarke' }],
    isbn13: '9781635575644',
    isbn10: '163557564X',
    providerIds: { amazon: 'B0851B6W7L', audible: null },
    coverSource: 'extracted',
    covers: { ebook: { source: 'extracted' }, audio: null },
    files: [{ id: 10 + id, format: 'epub', role: 'primary', durationSeconds: null }],
    audioMetadata: null,
  };
}

function audioItem(id: number, status: string, progress: number | null, updatedAt: number, libraryId = 1): Record<string, unknown> {
  return {
    id,
    libraryId,
    title: 'Frankenstein',
    authors: ['Mary Shelley'],
    files: [{ id: 20 + id, format: 'mp3', role: 'primary', durationSeconds: 1800 }],
    readingProgress: progress,
    readStatus: { status, source: 'auto', startedAt: null, finishedAt: null, updatedAt: new Date(updatedAt).toISOString() },
  };
}

function audioDetail(id: number, libraryId = 1): Record<string, unknown> {
  return {
    id,
    libraryId,
    title: 'Frankenstein',
    authors: [{ id: 2, name: 'Mary Shelley' }],
    isbn13: null,
    isbn10: null,
    providerIds: { amazon: null, audible: 'B00AUDIO01' },
    coverSource: null,
    covers: { ebook: null, audio: null },
    files: [{ id: 20 + id, format: 'mp3', role: 'primary', durationSeconds: 1800 }],
    audioMetadata: { durationSeconds: 1800 },
  };
}

function emptyScene(): BookOrbitScene {
  return {
    queryItems: [],
    books: { '1': epubDetail(1), '3': audioDetail(3) },
    audioProgress: {},
    textProgress: {},
    sittingsByWeek: {},
    seekquelStatus: 200,
    sent: [],
  };
}

function sceneFetcher(scene: BookOrbitScene): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));

    if (url.origin === URL_HOME) {
      if (url.pathname === '/api/v1/books/query') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { pagination?: { page?: number } };

        return answer(201, { items: (body.pagination?.page ?? 0) === 0 ? scene.queryItems : [], total: scene.queryItems.length });
      }

      if (url.pathname === '/api/v1/user-statistics/session-timeline') {
        const key = `${url.searchParams.get('year')}-${url.searchParams.get('week')}`;

        return answer(200, { items: scene.sittingsByWeek[key] ?? [] });
      }

      const audioMatch = /^\/api\/v1\/books\/([^/]+)\/audio-progress$/.exec(url.pathname);

      if (audioMatch !== null) {
        return answer(200, scene.audioProgress[decodeURIComponent(audioMatch[1] ?? '')] ?? null);
      }

      const textMatch = /^\/api\/v1\/books\/([^/]+)\/progress$/.exec(url.pathname);

      if (textMatch !== null) {
        return answer(200, scene.textProgress[decodeURIComponent(textMatch[1] ?? '')] ?? []);
      }

      const bookMatch = /^\/api\/v1\/books\/([^/]+)$/.exec(url.pathname);

      if (bookMatch !== null) {
        const found = scene.books[decodeURIComponent(bookMatch[1] ?? '')];

        return found === undefined ? answer(404, {}) : answer(200, found);
      }

      return answer(404, {});
    }

    if ((init?.method ?? 'GET') === 'GET') {
      return scene.seekquelStatus === 200
        ? answer(200, { match_status: 'matched', book: { status: 'reading' } })
        : answer(200, { match_status: 'unmatched', book: null });
    }

    scene.sent.push({
      method: init?.method ?? 'GET',
      path: url.pathname.replace('/reading', ''),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });

    return scene.seekquelStatus === 200 || (scene.seekquelStatus === 409 && url.pathname.endsWith('/progress'))
      ? answer(200, {})
      : answer(scene.seekquelStatus, { error: { type: 'document_not_linked' } });
  };
}

function pairedListener(): Listener {
  return {
    ...newListener({ kind: 'bookorbit', url: URL_HOME, token: 'bok_test_key', refreshToken: null }, 'tester'),
    deviceKey: 'device-key',
    pairedAt: PAIRED_AT,
  };
}

function runSync(scene: BookOrbitScene, listener: Listener, now = AFTER_PAIRING, libraries: readonly string[] = []): Promise<unknown> {
  const fetcher = sceneFetcher(scene);

  return new Syncer(
    new BookOrbitSource(listener.source, libraries, fetcher, async () => undefined, () => now),
    new SeekquelClient(SEEKQUEL_URL, fetcher),
    () => now,
  ).run(listener);
}

test('a BookOrbit server is told apart by its server-identity product name', async () => {
  const bookorbit: typeof fetch = async (input) =>
    new URL(String(input)).pathname === '/api/v1/server-identity'
      ? answer(200, { product: 'bookorbit', protocolVersion: 1 })
      : answer(404, {});
  const other: typeof fetch = async () => answer(200, { product: 'something-else' });

  assert.equal(await isBookOrbit(bookorbit, URL_HOME), true);
  assert.equal(await isBookOrbit(other, URL_HOME), false);
  assert.equal((await detectServer(bookorbit, URL_HOME))?.kind, 'bookorbit');
});

test('signing in to BookOrbit with a password keeps the access token and refresh cookie, and refuses bad or disabled login', async () => {
  const fetcher: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { username?: string; password?: string };

    if (body.username === 'sso-only') {
      return answer(403, { message: 'Local auth disabled' });
    }

    if (body.password !== 'right') {
      return answer(401, { message: 'Invalid credentials' });
    }

    return answer(
      200,
      { accessToken: 'jwt-1', user: { username: 'tester' } },
      {
        'set-cookie': [
          'refresh_token=cookie-1; Max-Age=604799; Path=/api/v1/auth; HttpOnly',
          'access_token=jwt-1; Max-Age=900; Path=/api; HttpOnly',
        ],
      },
    );
  };

  const signedIn = await signInToBookOrbit(fetcher, URL_HOME, 'tester', 'right');

  assert.deepEqual(signedIn, {
    access: { kind: 'bookorbit', url: URL_HOME, token: 'jwt-1', refreshToken: 'cookie-1' },
    name: 'tester',
  });
  await assert.rejects(signInToBookOrbit(fetcher, URL_HOME, 'tester', 'wrong'), SignInRefusedError);
  await assert.rejects(signInToBookOrbit(fetcher, URL_HOME, 'sso-only', 'anything'), SignInRefusedError);
});

test('signing in to BookOrbit with a bok_ API key verifies it through /auth/me and sets no refresh token', async () => {
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(new URL(String(input)).pathname, '/api/v1/auth/me');

    return new Headers(init?.headers).get('Authorization') === 'Bearer bok_valid_key'
      ? answer(200, { username: 'sso-reader', authenticationMethod: 'api_key' })
      : answer(401, {});
  };

  const signedIn = await signInToBookOrbit(fetcher, URL_HOME, 'ignored', 'bok_valid_key');

  assert.deepEqual(signedIn, {
    access: { kind: 'bookorbit', url: URL_HOME, token: 'bok_valid_key', refreshToken: null },
    name: 'sso-reader',
  });
  await assert.rejects(signInToBookOrbit(fetcher, URL_HOME, 'reader', 'bok_bad_key'), SignInRefusedError);
});

test('an expired BookOrbit access token renews once across parallel calls with the rotating refresh cookie and signs out when renewal fails', async () => {
  const remembered: SourceAccess[] = [];
  let refreshCalls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const headers = new Headers(init?.headers);

    if (path === '/api/v1/auth/refresh') {
      refreshCalls++;
      assert.equal(headers.get('Cookie'), 'refresh_token=cookie-1');

      if (refreshCalls > 1) {
        return answer(401, {});
      }

      return answer(
        200,
        { accessToken: 'jwt-2' },
        { 'set-cookie': ['refresh_token=cookie-2; Max-Age=604799; Path=/api/v1/auth; HttpOnly'] },
      );
    }

    if (headers.get('Authorization') !== 'Bearer jwt-2') {
      return answer(401, {});
    }

    return path === '/api/v1/books/query' ? answer(201, { items: [] }) : answer(200, { items: [] });
  };
  const access: SourceAccess = { kind: 'bookorbit', url: URL_HOME, token: 'jwt-1', refreshToken: 'cookie-1' };
  const source = new BookOrbitSource(access, [], fetcher, async (saved) => void remembered.push({ ...saved }), () => AFTER_PAIRING);

  assert.deepEqual(await source.progressSince(PAIRED_AT), []);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(remembered, [{ kind: 'bookorbit', url: URL_HOME, token: 'jwt-2', refreshToken: 'cookie-2' }]);

  const signedOut = new BookOrbitSource(
    { kind: 'bookorbit', url: URL_HOME, token: 'bok_revoked', refreshToken: null },
    [],
    async () => answer(401, {}),
    async () => undefined,
    () => AFTER_PAIRING,
  );

  await assert.rejects(signedOut.progressSince(PAIRED_AT), SourceSignedOutError);
  assert.equal(await renewBookOrbit(async () => answer(401, {}), access), null);
  await assert.rejects(renewBookOrbit(async () => answer(429, {}), access), HttpError);
  await assert.rejects(renewBookOrbit(async () => answer(503, {}), access), HttpError);
});

test('BookOrbit ebook and audiobook reading sends place, duration, identifiers, day totals and finishes', async () => {
  const scene = emptyScene();
  const listener = pairedListener();
  const week = utcIsoWeek(AFTER_PAIRING);
  const weekKey = `${week.year}-${week.week}`;

  scene.queryItems = [epubItem(1, 'reading', 42, AFTER_PAIRING), audioItem(3, 'reading', 30, AFTER_PAIRING)];
  scene.audioProgress['3'] = { positionSeconds: 540, percentage: 30, updatedAt: new Date(AFTER_PAIRING).toISOString() };
  scene.sittingsByWeek[weekKey] = [
    {
      sessionId: 10,
      bookId: 1,
      startedAt: new Date(AFTER_PAIRING - 300_000).toISOString(),
      endedAt: new Date(AFTER_PAIRING).toISOString(),
      durationSeconds: 300,
    },
    {
      sessionId: 11,
      bookId: 3,
      startedAt: new Date(AFTER_PAIRING - 540_000).toISOString(),
      endedAt: new Date(AFTER_PAIRING).toISOString(),
      durationSeconds: 540,
    },
  ];

  await runSync(scene, listener);

  const progressCalls = scene.sent.filter((call) => call.path === '/progress');
  const sessionCalls = scene.sent.filter((call) => call.path === '/sessions');
  const statusCalls = scene.sent.filter((call) => call.path.endsWith('/status'));

  assert.equal(progressCalls.length, 2);
  assert.deepEqual(progressCalls[0]?.body.metadata, {
    title: 'Piranesi',
    authors: 'Susanna Clarke',
    format: 'epub',
    identifiers: 'isbn:9781635575644\nisbn:163557564X\nasin:B0851B6W7L',
    duration_seconds: null,
  });
  assert.equal(progressCalls[0]?.body.percentage, 0.42);
  assert.deepEqual(progressCalls[1]?.body.metadata, {
    title: 'Frankenstein',
    authors: 'Mary Shelley',
    format: 'audiobook',
    identifiers: 'asin:B00AUDIO01',
    duration_seconds: 1800,
  });
  assert.equal(progressCalls[1]?.body.progress, '540');
  assert.equal(progressCalls[1]?.body.percentage, 0.3);
  assert.equal(statusCalls.length, 2);
  assert.deepEqual(sessionCalls, [
    { method: 'POST', path: '/sessions', body: { document: 'bo:1', days: [{ date: TODAY, seconds: 300 }] } },
    { method: 'POST', path: '/sessions', body: { document: 'bo:3', days: [{ date: TODAY, seconds: 540 }] } },
  ]);

  scene.sent = [];
  await runSync(scene, listener);

  assert.deepEqual(scene.sent, []);
});

test('a finished BookOrbit book marks read once, and rereading opens a new read only after real reading', async () => {
  const scene = emptyScene();
  const listener = pairedListener();

  scene.queryItems = [epubItem(1, 'read', 99, AFTER_PAIRING)];
  await runSync(scene, listener, AFTER_PAIRING);

  assert.deepEqual(
    scene.sent.map((call) => [call.path, call.body.status ?? call.body.percentage]),
    [['/progress', 1], [`/documents/${encodeURIComponent('bo:1')}/status`, 'read']],
  );

  scene.sent = [];
  scene.queryItems = [epubItem(1, 'rereading', 2, AFTER_PAIRING + 5000)];
  await runSync(scene, listener, AFTER_PAIRING + 5000);

  assert.deepEqual(
    scene.sent.map((call) => call.path),
    ['/progress'],
  );

  scene.sent = [];
  scene.queryItems = [epubItem(1, 'rereading', 5, AFTER_PAIRING + 10_000)];
  await runSync(scene, listener, AFTER_PAIRING + 10_000);

  assert.deepEqual(
    scene.sent.map((call) => [call.path, call.body.status ?? call.body.percentage]),
    [['/progress', 0.05], [`/documents/${encodeURIComponent('bo:1')}/status`, 'reading']],
  );
});

test('a BookOrbit sitting on an already-reading book registers it even when readStatus.updatedAt did not advance, while a pre-pairing finish does not re-finish', async () => {
  const scene = emptyScene();
  const listener = pairedListener();
  const week = utcIsoWeek(AFTER_PAIRING);
  const weekKey = `${week.year}-${week.week}`;

  scene.queryItems = [
    epubItem(1, 'reading', 60, PAIRED_AT - 3_600_000),
    { ...epubItem(2, 'read', 100, PAIRED_AT - 86_400_000), title: 'Already Finished' },
  ];
  scene.books['2'] = { ...epubDetail(2), title: 'Already Finished' };
  scene.sittingsByWeek[weekKey] = [
    {
      sessionId: 40,
      bookId: 1,
      startedAt: new Date(AFTER_PAIRING - 240_000).toISOString(),
      endedAt: new Date(AFTER_PAIRING).toISOString(),
      durationSeconds: 240,
    },
    {
      sessionId: 41,
      bookId: 2,
      startedAt: new Date(AFTER_PAIRING - 120_000).toISOString(),
      endedAt: new Date(AFTER_PAIRING).toISOString(),
      durationSeconds: 120,
    },
  ];

  await runSync(scene, listener);

  assert.deepEqual(
    scene.sent.map((call) => `${call.method} ${call.path}`),
    ['PUT /progress', `PUT /documents/${encodeURIComponent('bo:1')}/status`, 'POST /sessions'],
  );
  assert.equal(scene.sent[0]?.body.document, 'bo:1');
  assert.equal(scene.sent[0]?.body.percentage, 0.6);
  assert.deepEqual(scene.sent[2]?.body, { document: 'bo:1', days: [{ date: TODAY, seconds: 240 }] });
});

test('a BookOrbit book with both ebook and audiobook picks the format with newer progress', async () => {
  const scene = emptyScene();
  const hybridBook: Record<string, unknown> = {
    ...epubDetail(9),
    id: 9,
    files: [
      { id: 91, format: 'epub', role: 'primary', durationSeconds: null },
      { id: 92, format: 'm4b', role: 'secondary', durationSeconds: 7200 },
    ],
    audioMetadata: { durationSeconds: 7200 },
  };
  scene.books['9'] = hybridBook;
  scene.audioProgress['9'] = { positionSeconds: 1200, percentage: 16.7, updatedAt: new Date(AFTER_PAIRING + 5000).toISOString() };
  scene.textProgress['9'] = [{ fileId: 91, percentage: 10, updatedAt: new Date(AFTER_PAIRING).toISOString() }];

  const source = new BookOrbitSource(pairedListener().source, [], sceneFetcher(scene), async () => undefined, () => AFTER_PAIRING + 5000);
  const asAudio = await source.book('9');

  assert.equal(asAudio?.format, 'audiobook');
  assert.equal(asAudio?.durationSeconds, 7200);

  scene.textProgress['9'] = [{ fileId: 91, percentage: 55, updatedAt: new Date(AFTER_PAIRING + 10_000).toISOString() }];
  const asEpub = await source.book('9');

  assert.equal(asEpub?.format, 'epub');
  assert.equal(asEpub?.durationSeconds, null);
});

test('BookOrbit library allowlist, settled put-back books and unmatched books behave properly', async () => {
  const scene = emptyScene();
  const listener = pairedListener();

  scene.queryItems = [epubItem(1, 'reading', 20, AFTER_PAIRING, 1), audioItem(3, 'reading', 30, AFTER_PAIRING, 2)];
  scene.books['4'] = { ...epubDetail(4, 1), readStatus: { status: 'want_to_read' } };
  const week = utcIsoWeek(AFTER_PAIRING);
  scene.sittingsByWeek[`${week.year}-${week.week}`] = [
    {
      sessionId: 77,
      bookId: 4,
      startedAt: new Date(AFTER_PAIRING - 300_000).toISOString(),
      endedAt: new Date(AFTER_PAIRING).toISOString(),
      durationSeconds: 300,
    },
  ];
  scene.seekquelStatus = 409;

  await runSync(scene, listener, AFTER_PAIRING, ['1']);

  assert.deepEqual(Object.keys(listener.books), ['bo:1', 'bo:4']);
  assert.equal(listener.books['bo:1']?.book?.title, 'Piranesi');
  assert.equal(isWaiting(listener.books['bo:1']!, TODAY), true);
  assert.equal(listener.books['bo:3'], undefined);
  assert.deepEqual(
    scene.sent.map((call) => call.body.document),
    ['bo:1'],
  );
});

test('ISO week enumeration crosses week and year boundaries cleanly and deduplicates overlapping sessions', async () => {
  assert.deepEqual(isoWeeksBetween(Date.parse('2026-12-30T10:00:00Z'), Date.parse('2027-01-03T10:00:00Z')), [
    { year: 2026, week: 53 },
  ]);
  assert.deepEqual(isoWeeksBetween(Date.parse('2026-12-31T23:00:00Z'), Date.parse('2027-01-04T01:00:00Z')), [
    { year: 2026, week: 53 },
    { year: 2027, week: 1 },
  ]);

  const scene = emptyScene();
  const sundayEnd = Date.parse('2026-11-22T23:55:00Z');
  const mondayStart = Date.parse('2026-11-23T00:10:00Z');
  const overlapSession = {
    sessionId: 99,
    bookId: 1,
    startedAt: new Date(sundayEnd).toISOString(),
    endedAt: new Date(mondayStart).toISOString(),
    durationSeconds: 900,
  };
  scene.sittingsByWeek['2026-47'] = [overlapSession];
  scene.sittingsByWeek['2026-48'] = [overlapSession];

  const source = new BookOrbitSource(pairedListener().source, [], sceneFetcher(scene), async () => undefined, () => mondayStart + 60_000);
  const sittings = await source.sittingsSince(sundayEnd - 60_000);

  assert.equal(
    sittings.reduce((sum, entry) => sum + entry.seconds, 0),
    900,
  );
});

test('a sitting crossing local midnight splits proportionally across days with deterministic ids', () => {
  const start = new Date(2026, 10, 21, 23, 45, 0).getTime();
  const end = new Date(2026, 10, 22, 0, 15, 0).getTime();
  const slices = splitAcrossDays('1', '55', start, end, 1800);

  assert.deepEqual(slices, [
    { bookId: '1', sittingId: '55:2026-11-21', date: '2026-11-21', seconds: 900, updatedAt: end },
    { bookId: '1', sittingId: '55:2026-11-22', date: '2026-11-22', seconds: 900, updatedAt: end },
  ]);

  const sameDay = splitAcrossDays('1', '56', new Date(2026, 10, 21, 14, 0, 0).getTime(), new Date(2026, 10, 21, 14, 10, 0).getTime(), 600);

  assert.deepEqual(sameDay, [
    { bookId: '1', sittingId: '56', date: '2026-11-21', seconds: 600, updatedAt: new Date(2026, 10, 21, 14, 10, 0).getTime() },
  ]);
  assert.deepEqual(splitAcrossDays('1', '57', start, end, 0), []);
});

test('an unreachable BookOrbit server throws UnreachableError, cover renews on 401 and config reads BOOKORBIT env vars', async () => {
  const offline = new BookOrbitSource(
    pairedListener().source,
    [],
    async () => {
      throw new TypeError('fetch failed');
    },
    async () => undefined,
  );

  await assert.rejects(offline.progressSince(0), UnreachableError);
  assert.equal(await offline.cover('1'), null);

  let coverCalls = 0;
  const coverFetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;

    if (path === '/api/v1/auth/refresh') {
      return answer(200, { accessToken: 'jwt-2' });
    }

    coverCalls++;

    return new Headers(init?.headers).get('Authorization') === 'Bearer jwt-2'
      ? new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
      : answer(401, {});
  };
  const coverSource = new BookOrbitSource(
    { kind: 'bookorbit', url: URL_HOME, token: 'jwt-1', refreshToken: 'cookie-1' },
    [],
    coverFetcher,
    async () => undefined,
  );
  const image = await coverSource.cover('1');

  assert.equal(coverCalls, 2);
  assert.equal(image?.type, 'image/jpeg');
  assert.equal(image?.bytes.length, 3);

  const config = loadConfig({
    BOOKORBIT_URL: 'http://bookorbit-app:3000/',
    BOOKORBIT_TOKEN: 'bok_env_key',
    BOOKORBIT_LIBRARIES: '1, 2',
  });

  assert.deepEqual(config.bookorbit, {
    url: 'http://bookorbit-app:3000',
    token: 'bok_env_key',
    libraries: ['1', '2'],
  });
});
