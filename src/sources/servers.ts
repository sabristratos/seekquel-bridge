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
  detect: isStoryteller,
  signIn: signInToStoryteller,
  source: (access, deps) => new StorytellerSource(access, deps.fetcher),
  live: () => null,
};

const bookorbit: ServerType = {
  kind: 'bookorbit',
  name: 'BookOrbit',
  usualAddresses: BOOKORBIT_ADDRESSES,
  signInNote: 'If your account signs in through SSO, paste a read-only BookOrbit API key in the password box.',
  expectation: 'Reading and listening time, your place in ebooks and audiobooks, and finished books.',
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

export async function findServers(fetcher: Fetch): Promise<FoundServer[]> {
  const found = await Promise.all(
    SERVER_TYPES.map(async (type) => {
      const answers = await Promise.all(type.usualAddresses.map((address) => type.detect(fetcher, address)));
      const at = answers.indexOf(true);

      return at === -1 ? null : { type, url: type.usualAddresses[at] ?? '' };
    }),
  );

  return found.filter((server): server is FoundServer => server !== null && server.url !== '');
}
