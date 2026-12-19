import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerDocumentEntry } from '#lib/api.ts';
import {
  EMPTY_SHA256,
  makeDownloadPath,
  readLocalDocumentStates,
  sanitizeDownloadPathSegment,
} from './sync-all.svelte';

const files = vi.hoisted(() => ({
  computeLocalSha256: vi.fn(),
  downloadGitCommit: vi.fn(),
  downloadGitInit: vi.fn(),
  listDirectory: vi.fn(),
}));

const settings = vi.hoisted(() => ({
  getSyncGitTrackingEnabled: vi.fn(async () => false),
}));

vi.mock('#lib/api/files.ts', () => files);
vi.mock('#lib/api/settings.ts', () => settings);
vi.mock('#lib/shared/ui/dialogs.svelte.ts', () => ({
  dialogStore: { resolveConflicts: vi.fn() },
}));
// The helpers only need a formatter. Initialising the real locale in a unit test
// is noise, and formatting throws while no locale is set.
vi.mock('svelte-i18n', () => ({
  _: {
    subscribe(run: (value: unknown) => void) {
      run((key: string) => key);
      return () => {};
    },
  },
}));

function doc(
  title: string,
  sha256: string | null = 'HASH',
  id = title,
  size: number | null = 1024,
): ServerDocumentEntry {
  return { id, title, size, last_modified: null, sha256 };
}

beforeEach(() => {
  for (const mock of Object.values(files)) mock.mockReset();
  settings.getSyncGitTrackingEnabled.mockReset();
  settings.getSyncGitTrackingEnabled.mockResolvedValue(false);
  files.computeLocalSha256.mockResolvedValue({});
});

describe('download path sanitisation', () => {
  it('matches the backend rules that decide the final write path', () => {
    expect(sanitizeDownloadPathSegment('CON.txt')).toBe('_CON.txt');
    expect(sanitizeDownloadPathSegment('name.')).toBe('name');
    expect(sanitizeDownloadPathSegment('  spaced  ')).toBe('spaced');
    expect(sanitizeDownloadPathSegment('a/b')).toBe('a b');
    expect(sanitizeDownloadPathSegment('..')).toBe('download');
    expect(sanitizeDownloadPathSegment('a\u0001b')).toBe('a b');
    expect(makeDownloadPath(['folder', 'CON.txt'])).toBe('folder/_CON.txt');
    expect(makeDownloadPath(['  spaced  ', ''])).toBe('spaced/download');
    expect(makeDownloadPath([])).toBe('download');
  });
});

describe('readLocalDocumentStates', () => {
  it('does not call the backend when the directory has no documents', async () => {
    await expect(readLocalDocumentStates([], ['any'])).resolves.toEqual([]);
    expect(files.computeLocalSha256).not.toHaveBeenCalled();
  });

  it('hashes exactly the download paths the sync engine uses', async () => {
    await readLocalDocumentStates([doc('read me.txt')], ['a/b', 'c']);

    // Sanitisation and joining must match `makeDownloadPath`, otherwise the
    // checker and the sync engine would disagree about which local file a
    // server document maps to.
    expect(files.computeLocalSha256).toHaveBeenCalledWith([
      makeDownloadPath(['a/b', 'c', 'read me.txt']),
    ]);
  });

  it('treats a matching hash as up to date', async () => {
    const [state] = await withLocalHashes([doc('a.txt', 'HASH')], { 'a.txt': 'HASH' });

    expect(state.isCurrent).toBe(true);
    expect(state.mismatched).toBe(false);
    expect(state.localHash).toBe('HASH');
  });

  it('flags a differing hash as outdated and mismatched', async () => {
    const [state] = await withLocalHashes([doc('a.txt', 'SERVER')], { 'a.txt': 'LOCAL' });

    expect(state.isCurrent).toBe(false);
    expect(state.mismatched).toBe(true);
  });

  it('treats a file missing from the download root as outdated, not mismatched', async () => {
    // `compute_local_sha256` omits files it cannot read, so an absent key means
    // "never downloaded".
    const [state] = await withLocalHashes([doc('a.txt', 'HASH')], {});

    expect(state.isCurrent).toBe(false);
    expect(state.mismatched).toBe(false);
    expect(state.localHash).toBeNull();
  });

  it('cannot call a document current when the server sends no hash', async () => {
    const [state] = await withLocalHashes([doc('a.txt', null)], { 'a.txt': 'LOCAL' });

    expect(state.isCurrent).toBe(false);
    expect(state.mismatched).toBe(false);
  });

  it('keeps each document paired with its own path', async () => {
    files.computeLocalSha256.mockResolvedValue({ 'x/one.txt': 'A', 'x/two.txt': 'B' });

    const states = await readLocalDocumentStates(
      [doc('one.txt', 'A', 'id-1'), doc('two.txt', 'OTHER', 'id-2')],
      ['x'],
    );

    expect(states.map((s) => [s.doc.id, s.path, s.isCurrent])).toEqual([
      ['id-1', 'x/one.txt', true],
      ['id-2', 'x/two.txt', false],
    ]);
  });

  it('accepts a zero byte revision with no server hash as current', async () => {
    // Uploaders never hash empty files, so the server reports NULL for them.
    // There is only one empty byte string, so the local digest alone settles it.
    const [state] = await withLocalHashes(
      [doc('empty.txt', null, 'e', 0)],
      { 'empty.txt': EMPTY_SHA256 },
    );

    expect(state.isCurrent).toBe(true);
    expect(state.existsLocally).toBe(true);
  });

  it('still fetches a zero byte revision the download root does not have', async () => {
    const [state] = await withLocalHashes([doc('empty.txt', null, 'e', 0)], {});

    expect(state.isCurrent).toBe(false);
    expect(state.existsLocally).toBe(false);
  });

  it('does not accept a digest-less non-empty revision', async () => {
    const [state] = await withLocalHashes([doc('a.bin', null, 'a', 4096)], { 'a.bin': 'LOCAL' });

    expect(state.isCurrent).toBe(false);
  });
});

/** Run the comparison with a canned local-hash response. */
async function withLocalHashes(
  documents: ServerDocumentEntry[],
  localHashes: Record<string, string>,
) {
  files.computeLocalSha256.mockResolvedValue(localHashes);
  return readLocalDocumentStates(documents, []);
}
