import { createHash } from 'node:crypto';
import { MAX_DOCUMENT_LENGTH } from './constants.js';

const HASHED_ID_LENGTH = 48;

export function documentFor(sourceKey: string, bookId: string): string {
  const plain = `${sourceKey}:${bookId}`;

  if (plain.length <= MAX_DOCUMENT_LENGTH) {
    return plain;
  }

  return `${sourceKey}:${createHash('sha256').update(bookId).digest('hex').slice(0, HASHED_ID_LENGTH)}`;
}
