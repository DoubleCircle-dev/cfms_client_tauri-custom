import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadTaskDto, ServerDocumentEntry } from '#lib/api.ts';
import { downloadStore } from '#lib/stores.svelte.ts';
import { deniedDocuments } from './denied-documents.svelte';
import {
  DENIED_FOLDER_MARKER_FILENAME,
  EMPTY_FOLDER_MARKER_FILENAME,
  EMPTY_SHA256,
  FOLDER_HOLDUP_MARKER_FILENAME,
  commitPendingFolderHistoryChanges,
  ensureDownloadFolderPlaceholder,
  makeDownloadPath,
  recordFolderHistoryMarker,
  readLocalDocumentStates,
  syncFiles,
} from './sync-all.svelte';

const files = vi.hoisted(() => ({
  checkDownloadsExist: vi.fn(),
  computeLocalSha256: vi.fn(),
  createDownloadPlaceholder: vi.fn(),
  deleteDownloadDirectoryIfEmpty: vi.fn(),
  deleteDownloadFile: vi.fn(),
  downloadGitCommit: vi.fn(),
  downloadGitInit: vi.fn(),
  getDocument: vi.fn(),
  ensureDownloadSubdirectory: vi.fn(),
  listDirectory: vi.fn(),
  listDownloadFiles: vi.fn(),
  moveDownloadFile: vi.fn(),
}));

const settings = vi.hoisted(() => ({
  getSyncGitTrackingEnabled: vi.fn(async () => false),
}));

const dialogs = vi.hoisted(() => ({
  choose: vi.fn(),
  confirm: vi.fn(async () => true),
  resolveConflicts: vi.fn(),
}));

vi.mock('#lib/api/files.ts', () => files);
vi.mock('#lib/api/settings.ts', () => settings);
vi.mock('#lib/shared/ui/dialogs.svelte.ts', () => ({ dialogStore: dialogs }));
// The engine only needs a formatter. Initialising the real locale in a unit test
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

function downloadTask(status: DownloadTaskDto['status']): DownloadTaskDto {
  return {
    task_id: 'task-1',
    file_id: 'd1',
    filename: 'a.txt',
    file_path: 'a.txt',
    status,
    progress: 0,
    current_bytes: 0,
    total_bytes: 0,
    message: null,
    error: null,
    created_at: Date.now(),
    started_at: null,
    completed_at: null,
    priority: 0,
    retry_count: 0,
    max_retries: 3,
    scheduled_time: null,
    stage: 0,
    bandwidth_limit: null,
    pause_position: null,
    supports_resume: true,
  };
}

beforeEach(() => {
  for (const mock of Object.values(files)) mock.mockReset();
  downloadStore.setAll([]);
  settings.getSyncGitTrackingEnabled.mockReset();
  settings.getSyncGitTrackingEnabled.mockResolvedValue(false);

  files.computeLocalSha256.mockResolvedValue({});
  files.checkDownloadsExist.mockResolvedValue([]);
  files.getDocument.mockResolvedValue(null);
  files.moveDownloadFile.mockResolvedValue(true);
  files.deleteDownloadDirectoryIfEmpty.mockResolvedValue(false);
  files.deleteDownloadFile.mockResolvedValue(true);
  files.createDownloadPlaceholder.mockResolvedValue(undefined);
  files.ensureDownloadSubdirectory.mockResolvedValue('');
  files.downloadGitInit.mockResolvedValue(undefined);
  files.downloadGitCommit.mockResolvedValue(null);

  // Default to "cancelled": a test that unexpectedly hits the prompt aborts
  // loudly instead of hanging on a modal nobody answers.
  dialogs.choose.mockResolvedValue(null);
  dialogs.resolveConflicts.mockResolvedValue(null);
  dialogs.confirm.mockResolvedValue(true);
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

describe('syncFiles (cached queue)', () => {
  it('does nothing for an empty queue', async () => {
    const result = await syncFiles({ queue: [] });

    expect(files.computeLocalSha256).not.toHaveBeenCalled();
    expect(result.changed).toBe(false);
  });

  it('executes deletions staged by the same recursive check', async () => {
    const result = await syncFiles({
      queue: [],
      stagedDeletions: ['archive/old.txt'],
      confirmDeletes: false,
    });

    expect(files.listDirectory).not.toHaveBeenCalled();
    expect(files.deleteDownloadFile).toHaveBeenCalledWith('archive/old.txt');
    expect(result.deleted).toBe(1);
  });

  it('does not execute a staged deletion beneath a held folder', async () => {
    files.checkDownloadsExist.mockResolvedValue([
      `archive/${FOLDER_HOLDUP_MARKER_FILENAME}`,
    ]);

    await syncFiles({
      queue: [],
      stagedDeletions: ['archive/old.txt'],
      confirmDeletes: false,
    });

    expect(files.deleteDownloadFile).not.toHaveBeenCalled();
  });

  it('fetches exactly the queued documents, into their recorded download paths', async () => {
    const result = await syncFiles({
      queue: [
        { docId: 'd1', path: '回响/index.png', sha256: 'S1' },
        { docId: 'd2', path: 'c.md', sha256: 'S2' },
      ],
    });

    expect(files.getDocument).toHaveBeenCalledTimes(2);
    expect(files.getDocument).toHaveBeenCalledWith('d1', '回响/index.png', undefined, true);
    expect(files.getDocument).toHaveBeenCalledWith('d2', 'c.md', undefined, true);
    expect(result.queued).toBe(2);
    expect(result.changed).toBe(true);
  });

  it('never re-walks the server tree or the download root', async () => {
    // The whole point of the cached queue: confirming an update must not repeat
    // the scan the check already performed.
    await syncFiles({ queue: [{ docId: 'd1', path: 'a.txt', sha256: 'S' }] });

    expect(files.listDirectory).not.toHaveBeenCalled();
    expect(files.listDownloadFiles).not.toHaveBeenCalled();
  });

  it('does not apply a queued update inside a folder marked to be held', async () => {
    files.checkDownloadsExist.mockResolvedValue([
      `archive/${FOLDER_HOLDUP_MARKER_FILENAME}`,
    ]);

    const result = await syncFiles({
      queue: [{ docId: 'd1', path: 'archive/old.txt', sha256: 'NEW' }],
    });

    expect(files.getDocument).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect(result.changed).toBe(false);
  });

  it('skips documents that became current since the check ran', async () => {
    files.computeLocalSha256.mockResolvedValue({ 'a.txt': 'SAME' });

    const result = await syncFiles({ queue: [{ docId: 'd1', path: 'a.txt', sha256: 'SAME' }] });

    expect(files.getDocument).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect(result.changed).toBe(false);
  });

  it('backs up an outdated local copy before replacing it', async () => {
    files.computeLocalSha256.mockResolvedValue({ 'a.txt': 'OLD' });

    await syncFiles({
      queue: [{ docId: 'd1', path: 'a.txt', sha256: 'NEW' }],
      overwriteStrategy: 'backup_rename',
    });

    expect(files.moveDownloadFile).toHaveBeenCalledWith('a.txt', expect.stringMatching(/^a\.txt\+\d{8}-\d{6}\.bak$/));
    // Renamed away, so the download writes a new file rather than overwriting.
    expect(files.getDocument).toHaveBeenCalledWith('d1', 'a.txt', undefined, true);
  });

  it('honours the configured strategy while git tracking is on', async () => {
    // Git tracking records the result in a commit; it must not override the
    // strategy the user picked.
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.computeLocalSha256.mockResolvedValue({ 'a.txt': 'OLD' });

    await syncFiles({
      queue: [{ docId: 'd1', path: 'a.txt', sha256: 'NEW' }],
      overwriteStrategy: 'backup_rename',
    });

    expect(files.moveDownloadFile).toHaveBeenCalledWith('a.txt', expect.stringMatching(/^a\.txt\+\d{8}-\d{6}\.bak$/));
  });

  it('leaves conflicting files alone under the skip strategy but still fetches new ones', async () => {
    files.computeLocalSha256.mockResolvedValue({ 'old.txt': 'OLD' });

    const result = await syncFiles({
      queue: [
        { docId: 'old', path: 'old.txt', sha256: 'NEW' },
        { docId: 'fresh', path: 'fresh.txt', sha256: 'F' },
      ],
      overwriteStrategy: 'skip',
    });

    expect(files.getDocument).toHaveBeenCalledTimes(1);
    expect(files.getDocument).toHaveBeenCalledWith('fresh', 'fresh.txt', undefined, true);
    expect(result.skipped).toBe(1);
    expect(result.queued).toBe(1);
  });

  it('mirrors an inaccessible document as a placeholder instead of dropping it', async () => {
    files.getDocument.mockRejectedValue('Server returned 403: access denied');

    await syncFiles({ queue: [{ docId: 'd1', path: 'secret.txt', sha256: 'S' }] });

    expect(files.createDownloadPlaceholder).toHaveBeenCalledWith('secret.txt');
  });

  it('records a denied download', async () => {
    deniedDocuments.clearAll();
    files.getDocument.mockRejectedValue('Server returned 403: access denied');

    const result = await syncFiles({ queue: [{ docId: 'd1', path: 'secret.txt', sha256: 'S' }] });

    expect(result.denied).toBe(1);
    // Nothing was written, so the run must not claim it changed anything.
    expect(result.changed).toBe(false);
    expect(deniedDocuments.isDenied('d1')).toBe(true);
  });

  it('keeps an existing placeholder instead of recreating it', async () => {
    deniedDocuments.clearAll();
    files.getDocument.mockRejectedValue('Server returned 403: access denied');
    files.checkDownloadsExist.mockResolvedValue(['secret.txt']);

    await syncFiles({ queue: [{ docId: 'd1', path: 'secret.txt', sha256: 'S' }] });

    expect(files.createDownloadPlaceholder).not.toHaveBeenCalled();
  });

  it('does nothing at all for an empty queue', async () => {
    deniedDocuments.clearAll();
    deniedDocuments.mark({ docId: 'd1', path: 'secret.txt' });

    const result = await syncFiles({ queue: [] });

    expect(files.getDocument).not.toHaveBeenCalled();
    expect(result.queued).toBe(0);
    expect(result.denied).toBe(0);
  });

  it('aborts the whole run when the conflict dialog is dismissed', async () => {
    // A cancelled confirm must not fall back to "skip": nothing is written at
    // all, so the caller can keep its queue and retry with another strategy.
    files.computeLocalSha256.mockResolvedValue({ 'old.txt': 'OLD' });
    dialogs.resolveConflicts.mockResolvedValue(null);

    const result = await syncFiles({
      queue: [
        { docId: 'old', path: 'old.txt', sha256: 'NEW' },
        { docId: 'fresh', path: 'fresh.txt', sha256: 'F' },
      ],
    });

    expect(dialogs.resolveConflicts).toHaveBeenCalledTimes(1);
    // Only the real conflict is offered; a missing file has nothing to decide.
    const options = dialogs.resolveConflicts.mock.calls[0][0] as {
      items: { id: string; label: string }[];
    };
    expect(options.items).toEqual([{ id: 'old', label: 'old.txt' }]);
    expect(files.getDocument).not.toHaveBeenCalled();
    expect(files.moveDownloadFile).not.toHaveBeenCalled();
    expect(result.cancelled).toBe(true);
    expect(result.changed).toBe(false);
  });

  it('applies one strategy per file when the dialog returns several', async () => {
    files.computeLocalSha256.mockResolvedValue({ 'a.txt': 'OLD', 'b.txt': 'OLD' });
    dialogs.resolveConflicts.mockResolvedValue(new Map([
      ['d1', 'force_overwrite'],
      ['d2', 'skip'],
    ]));

    const result = await syncFiles({
      queue: [
        { docId: 'd1', path: 'a.txt', sha256: 'NEW' },
        { docId: 'd2', path: 'b.txt', sha256: 'NEW' },
      ],
    });

    // The file answered "overwrite" is replaced in place, with no backup.
    expect(files.moveDownloadFile).not.toHaveBeenCalled();
    expect(files.getDocument).toHaveBeenCalledTimes(1);
    expect(files.getDocument).toHaveBeenCalledWith('d1', 'a.txt', undefined, true);
    expect(result.cancelled).toBe(false);
    expect(result.updated).toBe(1);
    expect(result.skipped).toBe(1);
  });

  it('commits a git snapshot only when something actually changed', async () => {
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);

    await syncFiles({ queue: [{ docId: 'd1', path: 'a.txt', sha256: 'S' }] });
    expect(files.downloadGitCommit).toHaveBeenCalledTimes(1);

    files.downloadGitCommit.mockClear();
    // Already current → nothing fetched → no commit.
    files.computeLocalSha256.mockResolvedValue({ 'b.txt': 'S' });
    await syncFiles({ queue: [{ docId: 'd2', path: 'b.txt', sha256: 'S' }] });
    expect(files.downloadGitCommit).not.toHaveBeenCalled();
  });

  it('waits for each queued download task to complete before committing', async () => {
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.computeLocalSha256.mockResolvedValue({ 'a.txt': 'OLD' });
    files.getDocument.mockImplementation(async () => {
      setTimeout(() => {
        downloadStore.upsert(downloadTask('pending'));
        setTimeout(() => downloadStore.markCompleted('task-1'), 25);
      }, 25);
      return {
        task_id: 'task-1',
        file_id: 'd1',
        filename: 'a.txt',
        file_path: 'a.txt',
      };
    });
    files.downloadGitCommit.mockImplementation(async () => {
      expect(downloadStore.tasks.get('task-1')?.status).toBe('completed');
      return 'snapshot';
    });

    const result = await syncFiles({
      queue: [{ docId: 'd1', path: 'a.txt', sha256: 'NEW' }],
      overwriteStrategy: 'force_overwrite',
    });

    expect(result.updated).toBe(1);
    expect(files.downloadGitCommit).toHaveBeenCalledOnce();
  });

  it('does not commit when a queued download task fails', async () => {
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.computeLocalSha256.mockResolvedValue({ 'a.txt': 'OLD' });
    files.getDocument.mockImplementation(async () => {
      downloadStore.upsert(downloadTask('failed'));
      return {
        task_id: 'task-1',
        file_id: 'd1',
        filename: 'a.txt',
        file_path: 'a.txt',
      };
    });
    const onError = vi.fn();

    const result = await syncFiles({
      queue: [{ docId: 'd1', path: 'a.txt', sha256: 'NEW' }],
      overwriteStrategy: 'force_overwrite',
      onError,
    });

    expect(result.failed).toBe(true);
    expect(files.downloadGitCommit).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('status "failed"'));
  });

  it('commits pending folder changes with confirmed file updates in one snapshot', async () => {
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.downloadGitCommit.mockResolvedValue('combined-commit');
    recordFolderHistoryMarker('* folder permission restored: locked');

    await syncFiles({ queue: [{ docId: 'd1', path: 'fresh.txt', sha256: 'S' }] });

    expect(files.downloadGitCommit).toHaveBeenCalledOnce();
    expect(files.downloadGitCommit.mock.calls[0][0]).toContain('+1');
    expect(files.downloadGitCommit.mock.calls[0][0]).toContain('*1');
  });
});

describe('ensureDownloadFolderPlaceholder', () => {
  it('creates a local folder and a marker inside it', async () => {
    await expect(
      ensureDownloadFolderPlaceholder('archive/empty', EMPTY_FOLDER_MARKER_FILENAME),
    ).resolves.toBe(true);

    expect(files.ensureDownloadSubdirectory).toHaveBeenCalledWith('archive/empty');
    expect(files.checkDownloadsExist).toHaveBeenCalledWith([
      `archive/empty/${EMPTY_FOLDER_MARKER_FILENAME}`,
    ]);
    expect(files.createDownloadPlaceholder).toHaveBeenCalledWith(
      `archive/empty/${EMPTY_FOLDER_MARKER_FILENAME}`,
    );

    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.downloadGitCommit.mockResolvedValue('folder-marker-commit');
    const committed = await commitPendingFolderHistoryChanges();

    expect(committed).toBe(true);
    expect(files.downloadGitInit).toHaveBeenCalledOnce();
    expect(files.downloadGitCommit).toHaveBeenCalledWith(
      expect.stringContaining('*1'),
    );
    expect(files.downloadGitCommit.mock.calls[0][0]).not.toContain('archive/empty');
  });
});

describe('syncFiles (full server walk)', () => {
  /** Serve one directory holding `documents` and a download root holding `local`. */
  function serve(documents: ServerDocumentEntry[], local: Record<string, string>) {
    files.listDirectory.mockResolvedValue({ folders: [], documents });
    files.computeLocalSha256.mockResolvedValue(local);
    files.listDownloadFiles.mockResolvedValue(Object.keys(local));
  }

  it('retries a previously denied document found in a directory listing', async () => {
    deniedDocuments.clearAll();
    deniedDocuments.mark({ docId: 'd1', path: 'report.txt' });
    serve([doc('report.txt', 'NEW', 'd1')], {});

    await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.getDocument).toHaveBeenCalledWith('d1', 'report.txt', undefined, true);
    expect(deniedDocuments.isDenied('d1')).toBe(false);
  });

  it('leaves a placeholder inside an empty server folder', async () => {
    files.listDownloadFiles.mockResolvedValue([]);
    files.listDirectory.mockImplementation(async (id: string | null) =>
      id === null
        ? { folders: [{ id: 'empty-folder', name: 'archive', created_time: null }], documents: [] }
        : { folders: [], documents: [] },
    );

    await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.ensureDownloadSubdirectory).toHaveBeenCalledWith('archive');
    expect(files.createDownloadPlaceholder).toHaveBeenCalledWith(
      `archive/${EMPTY_FOLDER_MARKER_FILENAME}`,
    );
  });

  it('preserves a held folder and downloads the renamed server folder instead of migrating its files', async () => {
    files.listDirectory.mockImplementation(async (id: string | null) =>
      id === null
        ? { folders: [{ id: 'new-folder', name: 'new-name', created_time: null }], documents: [] }
        : { folders: [], documents: [doc('file.txt', 'SAME')] },
    );
    files.listDownloadFiles.mockResolvedValue([
      `old-name/${FOLDER_HOLDUP_MARKER_FILENAME}`,
      'old-name/sub/file.txt',
    ]);
    files.computeLocalSha256.mockImplementation(async (paths: string[]) =>
      Object.fromEntries(paths.includes('old-name/sub/file.txt')
        ? [['old-name/sub/file.txt', 'SAME']]
        : []),
    );

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.deleteDownloadFile).not.toHaveBeenCalled();
    expect(files.moveDownloadFile).not.toHaveBeenCalled();
    expect(files.getDocument).toHaveBeenCalledWith('file.txt', 'new-name/file.txt', undefined, true);
    expect(result.deleted).toBe(0);
    expect(result.moved).toBe(0);
    expect(result.queued).toBe(1);
  });

  it('migrates matching files from a missing folder when there is no hold marker', async () => {
    files.listDirectory.mockImplementation(async (id: string | null) =>
      id === null
        ? { folders: [{ id: 'new-folder', name: 'new-name', created_time: null }], documents: [] }
        : { folders: [], documents: [doc('file.txt', 'SAME')] },
    );
    files.listDownloadFiles.mockResolvedValue(['old-name/sub/file.txt']);
    files.computeLocalSha256.mockImplementation(async (paths: string[]) =>
      Object.fromEntries(paths.includes('old-name/sub/file.txt')
        ? [['old-name/sub/file.txt', 'SAME']]
        : []),
    );

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.moveDownloadFile).toHaveBeenCalledWith(
      'old-name/sub/file.txt',
      'new-name/file.txt',
    );
    expect(files.getDocument).not.toHaveBeenCalled();
    expect(result.moved).toBe(1);
    expect(result.deleted).toBe(0);
    expect(files.deleteDownloadDirectoryIfEmpty).toHaveBeenNthCalledWith(1, 'old-name/sub');
    expect(files.deleteDownloadDirectoryIfEmpty).toHaveBeenNthCalledWith(2, 'old-name');
  });

  it('does not overwrite content inside a held folder that is still listed on the server', async () => {
    files.listDirectory.mockImplementation(async (id: string | null) =>
      id === null
        ? { folders: [{ id: 'held', name: 'archive', created_time: null }], documents: [] }
        : { folders: [], documents: [doc('file.txt', 'NEW')] },
    );
    files.listDownloadFiles.mockResolvedValue([
      `archive/${FOLDER_HOLDUP_MARKER_FILENAME}`,
      'archive/file.txt',
    ]);

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.listDirectory).toHaveBeenCalledTimes(1);
    expect(files.getDocument).not.toHaveBeenCalled();
    expect(files.deleteDownloadFile).not.toHaveBeenCalled();
    expect(result.changed).toBe(false);
  });

  it('commits new folder markers when Git tracking is enabled', async () => {
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.downloadGitCommit.mockResolvedValue('folder-marker-commit');
    files.listDownloadFiles.mockResolvedValue([]);
    files.listDirectory.mockImplementation(async (id: string | null) =>
      id === null
        ? { folders: [{ id: 'empty-folder', name: 'archive', created_time: null }], documents: [] }
        : { folders: [], documents: [] },
    );

    const result = await syncFiles();

    expect(result.changed).toBe(true);
    expect(files.downloadGitCommit).toHaveBeenCalledWith(
      expect.stringContaining('*1'),
    );
    expect(files.downloadGitCommit.mock.calls[0][0]).not.toContain('archive');
  });

  it('records folder permission changes with an asterisk in Git history', async () => {
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.downloadGitCommit.mockResolvedValue('permission-commit');
    files.listDownloadFiles.mockResolvedValue(['locked/.cfms-no-folder-access']);
    files.listDirectory.mockImplementation(async (id: string | null) =>
      id === null
        ? { folders: [{ id: 'locked', name: 'locked', created_time: null }], documents: [] }
        : { folders: [], documents: [] },
    );

    await syncFiles();

    expect(files.downloadGitCommit).toHaveBeenCalledWith(
      expect.stringContaining('*2'),
    );
    expect(files.downloadGitCommit.mock.calls[0][0]).not.toContain('locked');
  });

  it('removes the empty-folder marker when server content appears', async () => {
    const markerPath = `archive/${EMPTY_FOLDER_MARKER_FILENAME}`;
    files.listDirectory.mockImplementation(async (id: string | null) =>
      id === null
        ? { folders: [{ id: 'folder', name: 'archive', created_time: null }], documents: [] }
        : { folders: [], documents: [doc('readme.txt')] },
    );
    files.listDownloadFiles.mockResolvedValue([markerPath]);

    await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.deleteDownloadFile).toHaveBeenCalledWith(markerPath);
    expect(files.getDocument).toHaveBeenCalledWith('readme.txt', 'archive/readme.txt', undefined, true);
  });

  it('deletes the marker through the normal deletion flow when its folder is gone', async () => {
    const markerPath = `archive/${EMPTY_FOLDER_MARKER_FILENAME}`;
    files.listDirectory.mockResolvedValue({ folders: [], documents: [] });
    files.listDownloadFiles.mockResolvedValue([markerPath]);

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.deleteDownloadFile).toHaveBeenCalledWith(markerPath);
    expect(files.deleteDownloadDirectoryIfEmpty).toHaveBeenCalledWith('archive');
    expect(result.deleted).toBe(1);
  });

  it('uses a distinct marker for denied folders', async () => {
    settings.getSyncGitTrackingEnabled.mockResolvedValue(true);
    files.downloadGitCommit.mockResolvedValue('denied-folder-commit');
    files.listDownloadFiles.mockResolvedValue([]);
    files.listDirectory.mockImplementation(async (id: string | null) => {
      if (id === null) {
        return { folders: [{ id: 'locked', name: 'locked', created_time: null }], documents: [] };
      }
      throw new Error('Server returned 403: access denied');
    });

    await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.createDownloadPlaceholder).toHaveBeenCalledWith(
      `locked/${DENIED_FOLDER_MARKER_FILENAME}`,
    );
    expect(DENIED_FOLDER_MARKER_FILENAME).not.toBe(EMPTY_FOLDER_MARKER_FILENAME);
    expect(files.downloadGitCommit).toHaveBeenCalledWith(
      expect.stringContaining('*1'),
    );
    expect(files.downloadGitCommit.mock.calls[0][0]).not.toContain('locked');
  });

  it('removes a denied-folder marker when that folder is no longer on the server', async () => {
    const markerPath = `locked/${DENIED_FOLDER_MARKER_FILENAME}`;
    files.listDirectory.mockResolvedValue({ folders: [], documents: [] });
    files.listDownloadFiles.mockResolvedValue([markerPath]);

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.deleteDownloadFile).toHaveBeenCalledWith(markerPath);
    expect(files.deleteDownloadDirectoryIfEmpty).toHaveBeenCalledWith('locked');
    expect(result.deleted).toBe(1);
  });

  it('fetches a document the server cannot prove is current, even when a local copy exists', async () => {
    // Regression: the cached-queue path re-fetched documents the server sends no
    // hash for, while the full walk treated them as up to date and reported
    // "all files are up to date" without downloading anything.
    serve([doc('a.txt', null)], { 'a.txt': 'LOCAL' });

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.getDocument).toHaveBeenCalledWith('a.txt', 'a.txt', undefined, true);
    expect(result.updated).toBe(1);
    expect(result.changed).toBe(true);
  });

  it('leaves a document the server proves is current alone', async () => {
    serve([doc('a.txt', 'SAME')], { 'a.txt': 'SAME' });

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.getDocument).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect(result.changed).toBe(false);
  });

  it('keeps the backups it made instead of deleting them as strays', async () => {
    // Regression: the timestamped snapshot the engine writes is never on the
    // server, so the next full sync deleted the backup it had just created --
    // without asking, because git tracking skips the delete confirmation.
    serve([doc('a.txt', 'SAME')], { 'a.txt': 'SAME' });
    files.listDownloadFiles.mockResolvedValue([
      'a.txt',
      'a.txt+20260912-053811.bak',
      'a/b.txt+20260912-053811.bak',
      // Snapshots written before the `.bak` extension existed are still the
      // engine's own, so they must not be swept up either.
      'a.txt+20260912-053156',
    ]);

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.deleteDownloadFile).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
  });

  it('names the snapshot it keeps with a .bak extension', async () => {
    // The extension is what the download-root .gitignore excludes, so it also
    // decides whether the backup enters the version history.
    serve([doc('a.txt', 'NEW')], { 'a.txt': 'OLD' });

    await syncFiles({ overwriteStrategy: 'backup_rename' });

    expect(files.moveDownloadFile).toHaveBeenCalledWith(
      'a.txt',
      expect.stringMatching(/^a\.txt\+\d{8}-\d{6}\.bak$/),
    );
  });

  it('still deletes a local file the server no longer has', async () => {
    serve([doc('a.txt', 'SAME')], { 'a.txt': 'SAME' });
    files.listDownloadFiles.mockResolvedValue(['a.txt', 'gone.txt']);
    // The server never hashed `gone.txt`, so it is not in the local map either.
    files.computeLocalSha256.mockResolvedValue({ 'a.txt': 'SAME' });

    const result = await syncFiles({ overwriteStrategy: 'force_overwrite' });

    expect(files.deleteDownloadFile).toHaveBeenCalledWith('gone.txt');
    expect(result.deleted).toBe(1);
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
