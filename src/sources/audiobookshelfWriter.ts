import type { AuthorisedClient } from './authorisedClient.js';
import type { SourceBook, SourceWriter } from './types.js';

export class AudiobookshelfWriter implements SourceWriter {
  constructor(private readonly client: AuthorisedClient) {}

  async place(book: SourceBook, fraction: number): Promise<number | null> {
    if (book.format !== 'audiobook' || book.durationSeconds === null) {
      return null;
    }

    await this.write(book.id, { currentTime: fraction * book.durationSeconds, duration: book.durationSeconds, progress: fraction });

    return fraction;
  }

  async finish(book: SourceBook, finishedAt: number): Promise<number | null> {
    await this.write(book.id, { isFinished: true, finishedAt });

    return 1;
  }

  async restart(book: SourceBook, fraction: number): Promise<number | null> {
    await this.write(book.id, { isFinished: false });

    if (book.format !== 'audiobook') {
      await this.write(book.id, { ebookProgress: 0, ebookLocation: null });

      return 0;
    }

    return fraction > 0 ? ((await this.place(book, fraction)) ?? 0) : 0;
  }

  async setAside(): Promise<void> {}

  async ratings(): Promise<ReadonlyMap<string, number | null>> {
    return new Map();
  }

  async rate(): Promise<number | null> {
    return null;
  }

  private async write(bookId: string, body: Readonly<Record<string, unknown>>): Promise<void> {
    await this.client.request('PATCH', `/api/me/progress/${encodeURIComponent(bookId)}`, body);
  }
}
