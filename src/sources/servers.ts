import { lookup } from 'node:dns/promises';
import type { Fetch } from '../http.js';
import { AudiobookshelfSource } from './audiobookshelf.js';
import { isAudiobookshelf, signIn as signInToAudiobookshelf, USUAL_ADDRESSES as AUDIOBOOKSHELF_ADDRESSES } from './audiobookshelfAccess.js';
import { AudiobookshelfLive } from './audiobookshelfLive.js';
import { BookOrbitSource } from './bookorbit.js';
import { BOOKORBIT_ADDRESSES, isBookOrbit, signInToBookOrbit } from './bookorbitAccess.js';
import { BookOrbitLive } from './bookorbitLive.js';
import { GrimmorySource } from './grimmory.js';
import { GRIMMORY_ADDRESSES, isGrimmory, signInToGrimmory } from './grimmoryAccess.js';
import { StorytellerSource } from './storyteller.js';
import { isStoryteller, signInToStoryteller, STORYTELLER_ADDRESSES } from './storytellerAccess.js';
import type { ServerKind, ServerType } from './types.js';

const HOSTS_TRIED_FIRST: readonly string[] = ['host.docker.internal', 'localhost'];

export interface FoundServer {
  readonly type: ServerType;
  readonly url: string;
}

const audiobookshelf: ServerType = {
  kind: 'audiobookshelf',
  name: 'Audiobookshelf',
  usualAddresses: AUDIOBOOKSHELF_ADDRESSES,
  signInNote: null,
  expectation: 'Listening time, your place in audiobooks and ebooks, and finished books.',
  takesBack: 'your place in audiobooks and finished books',
  detect: isAudiobookshelf,
  signIn: signInToAudiobookshelf,
  source: (access, deps) => new AudiobookshelfSource(access, deps.config.audiobookshelf.libraries, deps.fetcher, deps.remember),
  live: (access, onChange) => new AudiobookshelfLive(access, onChange),
};

const storyteller: ServerType = {
  kind: 'storyteller',
  name: 'Storyteller',
  usualAddresses: STORYTELLER_ADDRESSES,
  signInNote: null,
  expectation: 'Your place and finished books. Storyteller keeps no reading time, so none is sent.',
  takesBack: 'your place in ebooks, finished books and ratings',
  detect: isStoryteller,
  signIn: signInToStoryteller,
  source: (access, deps) => new StorytellerSource(access, deps.fetcher),
  live: () => null,
};

const bookorbit: ServerType = {
  kind: 'bookorbit',
  name: 'BookOrbit',
  usualAddresses: BOOKORBIT_ADDRESSES,
  signInNote: 'If your account signs in through SSO, paste a BookOrbit API key in the password box. A read-only key works, but Seekquel can then change nothing in BookOrbit.',
  expectation: 'Reading and listening time, your place in ebooks and audiobooks, and finished books.',
  takesBack: 'your place, finished, paused and abandoned books, and ratings in whole stars',
  detect: isBookOrbit,
  signIn: signInToBookOrbit,
  source: (access, deps) => new BookOrbitSource(access, deps.config.bookorbit.libraries, deps.fetcher, deps.remember),
  live: (access, onChange) => new BookOrbitLive(access, onChange),
};

const grimmory: ServerType = {
  kind: 'grimmory',
  name: 'Grimmory',
  usualAddresses: GRIMMORY_ADDRESSES,
  signInNote: 'Use an account that has a Grimmory password. Accounts that only sign in through SSO cannot connect.',
  expectation:
    "Your place and finished books come from any app. Reading time only comes from Grimmory's own reader, so a book read through KOReader or Kobo sync shows a place but no time.",
  takesBack: 'your place, finished, paused and abandoned books, and ratings',
  detect: isGrimmory,
  signIn: signInToGrimmory,
  source: (access, deps) => new GrimmorySource(access, deps.config.grimmory.libraries, deps.fetcher, deps.remember),
  live: () => null,
};

export const SERVER_TYPES: readonly ServerType[] = [audiobookshelf, storyteller, bookorbit, grimmory];

export function serverType(kind: ServerKind): ServerType {
  return SERVER_TYPES.find((type) => type.kind === kind) ?? audiobookshelf;
}

export async function detectServer(fetcher: Fetch, url: string): Promise<ServerType | null> {
  for (const type of SERVER_TYPES) {
    if (await type.detect(fetcher, url)) {
      return type;
    }
  }

  return null;
}

export type Resolves = (host: string) => Promise<boolean>;

export async function findServers(fetcher: Fetch, onFound: (servers: FoundServer[]) => void, resolves: Resolves = hostResolves): Promise<void> {
  const answering = new Set<string>();
  const addresses = SERVER_TYPES.flatMap((type) => type.usualAddresses.map((url) => ({ type, url, host: new URL(url).hostname })));
  const hosts = new Set([...HOSTS_TRIED_FIRST, ...addresses.map((address) => address.host)]);

  for (const host of hosts) {
    if (!(await resolves(host))) {
      continue;
    }

    const answered = await Promise.all(
      addresses.filter((address) => address.host === host).map(async ({ type, url }) => ((await type.detect(fetcher, url)) ? url : null)),
    );
    const found = answered.filter((url): url is string => url !== null);

    if (found.length > 0) {
      found.forEach((url) => answering.add(url));
      onFound(
        SERVER_TYPES.flatMap((type) => {
          const url = type.usualAddresses.find((address) => answering.has(address));

          return url === undefined ? [] : [{ type, url }];
        }),
      );
    }
  }
}

async function hostResolves(host: string): Promise<boolean> {
  return lookup(host).then(
    () => true,
    () => false,
  );
}
