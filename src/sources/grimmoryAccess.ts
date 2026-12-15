import { asString, field, HttpError, requestJson, UnreachableError, type Fetch } from '../http.js';
import type { SourceAccess } from '../state.js';
import { SignInRefusedError, type SignedIn } from './types.js';

const SERVICE = 'Grimmory';
const PRODUCT_REALM = 'grimmory';
const FOREIGN_REALM = 'booklore';
const HEALTHY_STATUS = 'UP';
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY = 429;
const PROBE_TIMEOUT_MS = 3000;
const REFUSED_STATUSES: readonly number[] = [HTTP_UNAUTHORIZED, HTTP_FORBIDDEN];

export const GRIMMORY_ADDRESSES: readonly string[] = [
  'http://grimmory:6060',
  'http://grimmory-app:6060',
  'http://host.docker.internal:6060',
  'http://localhost:6060',
];

export async function isGrimmory(fetcher: Fetch, url: string): Promise<boolean> {
  try {
    const health = await requestJson(fetcher, {
      service: SERVICE,
      method: 'GET',
      url: `${url}/api/v1/healthcheck`,
      timeoutMs: PROBE_TIMEOUT_MS,
    });

    if (asString(field(field(health, 'data'), 'status')) !== HEALTHY_STATUS) {
      return false;
    }

    return !(await opdsRealm(fetcher, url)).includes(FOREIGN_REALM);
  } catch (error) {
    if (error instanceof HttpError || error instanceof UnreachableError) {
      return false;
    }

    throw error;
  }
}

export async function signInToGrimmory(fetcher: Fetch, url: string, username: string, password: string): Promise<SignedIn> {
  let payload: unknown;

  try {
    payload = await requestJson(fetcher, {
      service: SERVICE,
      method: 'POST',
      url: `${url}/api/v1/auth/login`,
      body: { username, password },
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === HTTP_UNAUTHORIZED) {
      throw new SignInRefusedError('Grimmory did not accept that username and password.');
    }

    if (error instanceof HttpError && error.status === HTTP_FORBIDDEN) {
      throw new SignInRefusedError('Grimmory does not allow password sign-in for this account. Use an account that has a Grimmory password.');
    }

    if (error instanceof HttpError && error.status === HTTP_TOO_MANY) {
      throw new SignInRefusedError('Grimmory has had too many sign-in attempts. Wait a few minutes and try again.');
    }

    throw error;
  }

  const token = asString(field(payload, 'accessToken'));

  if (token === null) {
    throw new SignInRefusedError('Grimmory signed in but gave no token this version understands.');
  }

  return {
    access: { kind: 'grimmory', url, token, refreshToken: asString(field(payload, 'refreshToken')) },
    name: username,
  };
}

export async function renewGrimmory(fetcher: Fetch, access: SourceAccess): Promise<SourceAccess | null> {
  if (access.refreshToken === null) {
    return null;
  }

  try {
    const payload = await requestJson(fetcher, {
      service: SERVICE,
      method: 'POST',
      url: `${access.url}/api/v1/auth/refresh`,
      body: { refreshToken: access.refreshToken },
    });
    const token = asString(field(payload, 'accessToken'));

    if (token === null) {
      return null;
    }

    return {
      kind: 'grimmory',
      url: access.url,
      token,
      refreshToken: asString(field(payload, 'refreshToken')) ?? access.refreshToken,
    };
  } catch (error) {
    if (error instanceof HttpError && REFUSED_STATUSES.includes(error.status)) {
      return null;
    }

    throw error;
  }
}

async function opdsRealm(fetcher: Fetch, url: string): Promise<string> {
  try {
    const response = await fetcher(`${url}/api/v1/opds/catalog`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });

    return (response.headers.get('www-authenticate') ?? PRODUCT_REALM).toLowerCase();
  } catch (cause) {
    throw new UnreachableError(SERVICE, cause);
  }
}
