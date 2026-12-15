import { REQUEST_TIMEOUT_MS } from '../constants.js';
import { HttpError, requestJson, type Fetch } from '../http.js';
import type { SourceAccess } from '../state.js';
import { SourceSignedOutError } from './types.js';

const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;

export type Renew = (fetcher: Fetch, access: SourceAccess) => Promise<SourceAccess | null>;

export class AuthorisedClient {
  private renewing: Promise<boolean> | null = null;

  constructor(
    private readonly service: string,
    private readonly access: SourceAccess,
    private readonly fetcher: Fetch,
    private readonly remember: (access: SourceAccess) => Promise<void>,
    private readonly renew: Renew,
  ) {}

  async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const token = this.access.token;

    try {
      return await this.ask(method, path, body);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== HTTP_UNAUTHORIZED) {
        throw error;
      }
    }

    if (!(await this.tryRenew(token))) {
      throw this.signedOut();
    }

    try {
      return await this.ask(method, path, body);
    } catch (error) {
      if (error instanceof HttpError && error.status === HTTP_UNAUTHORIZED) {
        throw this.signedOut();
      }

      throw error;
    }
  }

  async getOrNull(path: string): Promise<unknown> {
    try {
      return await this.request('GET', path);
    } catch (error) {
      if (error instanceof HttpError && error.status === HTTP_NOT_FOUND) {
        return null;
      }

      throw error;
    }
  }

  async raw(path: string): Promise<Response> {
    const token = this.access.token;
    const response = await this.fetchRaw(path);

    if (response.status === HTTP_UNAUTHORIZED && (await this.tryRenew(token))) {
      return this.fetchRaw(path);
    }

    return response;
  }

  private fetchRaw(path: string): Promise<Response> {
    return this.fetcher(`${this.access.url}${path}`, {
      headers: { Authorization: `Bearer ${this.access.token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  private signedOut(): SourceSignedOutError {
    return new SourceSignedOutError(`${this.service} no longer accepts this sign-in. Sign in again on the status page.`);
  }

  private tryRenew(failedToken: string): Promise<boolean> {
    if (this.access.token !== failedToken) {
      return Promise.resolve(true);
    }

    if (this.renewing !== null) {
      return this.renewing;
    }

    const pending = this.renewNow().finally(() => {
      this.renewing = null;
    });

    this.renewing = pending;

    return pending;
  }

  private async renewNow(): Promise<boolean> {
    const renewed = await this.renew(this.fetcher, this.access);

    if (renewed === null) {
      return false;
    }

    this.access.token = renewed.token;
    this.access.refreshToken = renewed.refreshToken;
    await this.remember(this.access);

    return true;
  }

  private ask(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    return requestJson(this.fetcher, {
      service: this.service,
      method,
      url: `${this.access.url}${path}`,
      token: this.access.token,
      ...(body === undefined ? {} : { body }),
    });
  }
}
