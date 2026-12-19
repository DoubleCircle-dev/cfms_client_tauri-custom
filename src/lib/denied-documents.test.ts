// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import { deniedDocuments } from './denied-documents.svelte';

const KEY_PREFIX = 'cfms:denied-documents:v1';

function scopeFor(serverAddress: string, username: string) {
  return { serverAddress, username };
}

beforeEach(() => {
  // Point the store at a throwaway account, then empty it: switching scope only
  // clears the records when the key actually changes, so a repeated scope call
  // (which production relies on) would leave the previous test's records behind.
  deniedDocuments.useAccountScope(scopeFor('reset', 'reset'));
  deniedDocuments.clearAll();
  window.localStorage.clear();
});

describe('denied documents', () => {
  it('stores each account under its own key', () => {
    deniedDocuments.useAccountScope(scopeFor('wss://server.example:5104', 'alice'));
    deniedDocuments.mark({ docId: 'd1', path: 'a/b.txt' });

    expect(Object.keys(window.localStorage)).toEqual([
      `${KEY_PREFIX}:${encodeURIComponent('wss://server.example:5104')}:alice`,
    ]);
  });

  it('never shows one account the denials of another', () => {
    deniedDocuments.useAccountScope(scopeFor('wss://a', 'alice'));
    deniedDocuments.mark({ docId: 'd1', path: 'a/b.txt' });

    // Same server, different user — and the same document is not denied to them.
    deniedDocuments.useAccountScope(scopeFor('wss://a', 'bob'));
    expect(deniedDocuments.isDenied('d1')).toBe(false);

    deniedDocuments.useAccountScope(scopeFor('wss://a', 'alice'));
    expect(deniedDocuments.isDenied('d1')).toBe(true);
  });

  it('forgets a record when the document is fetchable again', () => {
    deniedDocuments.mark({ docId: 'd1', path: 'a/b.txt' });
    deniedDocuments.clear('d1');

    expect(deniedDocuments.isDenied('d1')).toBe(false);
    expect(deniedDocuments.count).toBe(0);
  });
});
