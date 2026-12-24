import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Fetch } from '../src/http.js';
import { findServers, type FoundServer } from '../src/sources/servers.js';

const AUDIOBOOKSHELF_STATUS = JSON.stringify({ app: 'audiobookshelf' });

function answeringAt(urls: readonly string[], asked: string[]): Fetch {
  return async (input) => {
    const url = String(input);

    asked.push(url);

    return urls.some((address) => url === `${address}/status`) ? new Response(AUDIOBOOKSHELF_STATUS, { status: 200 }) : new Response('{}', { status: 404 });
  };
}

test('names are looked up one at a time, so a sign-in is never kept waiting behind them', async () => {
  let running = 0;
  let most = 0;
  const looked: string[] = [];

  await findServers(answeringAt([], []), () => assert.fail('Nothing answers here.'), async (host) => {
    looked.push(host);
    running++;
    most = Math.max(most, running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;

    return false;
  });

  assert.equal(most, 1);
  assert.equal(new Set(looked).size, looked.length);
  assert.deepEqual(looked.slice(0, 2), ['host.docker.internal', 'localhost']);
});

test('a name that does not exist is never asked, and what is found is offered at once and then by its own name', async () => {
  const asked: string[] = [];
  const offered: FoundServer[][] = [];

  await findServers(
    answeringAt(['http://host.docker.internal:13378', 'http://audiobookshelf'], asked),
    (servers) => offered.push(servers),
    async (host) => host === 'host.docker.internal' || host === 'audiobookshelf',
  );

  assert.deepEqual(offered.map((servers) => servers.map((server) => server.url)), [['http://host.docker.internal:13378'], ['http://audiobookshelf']]);
  assert.equal(asked.some((url) => url.includes('localhost') || url.includes('grimmory:')), false);
});
