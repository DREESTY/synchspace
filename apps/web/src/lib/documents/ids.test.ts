import { describe, expect, it } from 'vitest';
import { isUuidV7, newDocumentId } from './ids';

describe('newDocumentId', () => {
  it('makes UUIDv7s carrying the creation time', () => {
    const at = Date.UTC(2026, 11, 11, 10, 0, 0);
    const id = newDocumentId(at);
    expect(isUuidV7(id)).toBe(true);
    expect(parseInt(id.replace(/-/g, '').slice(0, 12), 16)).toBe(at);
  });
  it('is unique and sorts by time', () => {
    const ids = Array.from({ length: 500 }, () => newDocumentId());
    expect(new Set(ids).size).toBe(500);
    expect(newDocumentId(1000) < newDocumentId(2000)).toBe(true);
  });
  it('rejects other versions', () => {
    expect(isUuidV7('3b241101-e2bb-4255-8caf-4136c566a962')).toBe(false);
  });
});
