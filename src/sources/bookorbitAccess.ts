import { asString, field, HttpError, requestJson, requestJsonResponse, UnreachableError, type Fetch } from '../http.js';
import type { SourceAccess } from '../state.js';
import { SignInRefusedError, type SignedIn } from './types.js';

const SERVICE = 'BookOrbit';
const PRODUCT_ID = 'bookorbit';
const API_KEY_PREFIX = 'bok_';
const REFRESH_COOKIE = 'refresh_token';
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const PROBE_TIMEOUT_MS = 3000;
const REFUSED_STATUSES: readonly number[] = [HTTP_UNAUTHORIZED, HTTP_FORBIDDEN];

export const BOOKORBIT_ADDRESSES: readonly string[] = [
  'http://bookorbit-app:3000',
  'http://bookorbit:3000',
  'http://bookorbit',
  'http://host.docker.internal:3000',
  'http://localhost:3000',
];

export async function isBookOrbit(fetcher: Fetch, url: string): Promise<boolean> {
  try {
    const identity = await requestJson(fetcher, {
      service: SERVICE,
      method: 'GET',
      url: `${url}/api/v1/server-identity`,
      timeoutMs: PROBE_TIMEOUT_MS,
    });

    return asString(field(identity, 'product')) === PRODUCT_ID;
  } catch (error) {
    if (error instanceof HttpError || error instanceof UnreachableError) {
      return false;
    }

    throw error;
  }
}

export async function signInToBookOrbit(fetcher: Fetch, url: string, username: string, password: string): Promise<SignedIn> {
  const apiKey = apiKeyFrom(username, password);

  if (apiKey !== null) {
    return signInWithApiKey(fetcher, url, apiKey, username);
  }

  let payload: unknown;
  let headers: Headers;

  try {
    ({ payload, headers } = await requestJsonResponse(fetcher, {
      service: SERVICE,
      method: 'POST',
      url: `${url}/api/v1/auth/login`,
      body: { username, password },
    }));
  } catch (error) {
    if (error instanceof HttpError && error.status === HTTP_UNAUTHORIZED) {
      throw new SignInRefusedError('BookOrbit did not accept that username and password.');
    }

    if (error instanceof HttpError && error.status === HTTP_FORBIDDEN) {
      throw new SignInRefusedError('BookOrbit does not allow password sign-in here. Paste a BookOrbit API key in the password box instead.');
    }

    throw error;
  }

  const token = asString(field(payload, 'accessToken'));

  if (token === null) {
    throw new SignInRefusedError('BookOrbit signed in but gave no token this version understands.');
  }

  const name = asString(field(field(payload, 'user'), 'username')) ?? username;

  return {
    access: { kind: 'bookorbit', url, token, refreshToken: cookieValue(headers, REFRESH_COOKIE) },
    name,
  };
}

export async function renewBookOrbit(fetcher: Fetch, access: SourceAccess): Promise<SourceAccess | null> {
  if (access.refreshToken === null) {
    return null;
  }

  try {
    const { payload, headers } = await requestJsonResponse(fetcher, {
      service: SERVICE,
      method: 'POST',
      url: `${access.url}/api/v1/auth/refresh`,
      headers: { Cookie: `${REFRESH_COOKIE}=${access.refreshToken}` },
    });
    const token = asString(field(payload, 'accessToken'));

    if (token === null) {
      return null;
    }

    return {
      kind: 'bookorbit',
      url: access.url,
      token,
      refreshToken: cookieValue(headers, REFRESH_COOKIE) ?? access.refreshToken,
    };
  } catch (error) {
    if (error instanceof HttpError && REFUSED_STATUSES.includes(error.status)) {
      return null;
    }

    throw error;
  }
}

async function signInWithApiKey(fetcher: Fetch, url: string, token: string, fallbackName: string): Promise<SignedIn> {
  let me: unknown;

  try {
    me = await requestJson(fetcher, {
      service: SERVICE,
      method: 'GET',
      url: `${url}/api/v1/auth/me`,
      token,
    });
  } catch (error) {
    if (error instanceof HttpError && (error.status === HTTP_UNAUTHORIZED || error.status === HTTP_FORBIDDEN)) {
      throw new SignInRefusedError('BookOrbit did not accept that API key.');
    }

    throw error;
  }

  const username = asString(field(me, 'username'));
  const fallback = fallbackName.trim().startsWith(API_KEY_PREFIX) ? null : asString(fallbackName);

  return {
    access: { kind: 'bookorbit', url, token, refreshToken: null },
    name: username ?? fallback,
  };
}

function apiKeyFrom(username: string, password: string): string | null {
  const fromPassword = password.trim();

  if (fromPassword.startsWith(API_KEY_PREFIX)) {
    return fromPassword;
  }

  const fromUsername = username.trim();

  return fromUsername.startsWith(API_KEY_PREFIX) ? fromUsername : null;
}

export function cookieValue(headers: Headers, name: string): string | null {
  const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const candidates = raw.length > 0 ? raw : splitSetCookieHeader(headers.get('set-cookie'));

  for (const header of candidates) {
    const pair = header.split(';', 1)[0]?.trim() ?? '';
    const equals = pair.indexOf('=');

    if (equals === -1) {
      continue;
    }

    if (pair.slice(0, equals).trim() === name) {
      const value = pair.slice(equals + 1).trim();

      if (value !== '') {
        return value;
      }
    }
  }

  return null;
}

function splitSetCookieHeader(value: string | null): string[] {
  return value === null ? [] : value.split(/,(?=\s*[^;,\s]+=)/);
}
