import { beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('#lib/shared/platform/native-core.ts', () => ({ invoke: native.invoke }));
vi.mock('#lib/shared/platform/native-events.ts', () => ({ listen: vi.fn() }));

import { applyFileUpdates, checkFileUpdates, type FileAutoCheckReport } from './file-auto-check';

function report(): FileAutoCheckReport {
  return {
    account: 'alice',
    serverAddress: 'wss://server.example',
    checkedAt: 1_000,
    nextCheckAt: 2_000,
    outdated: 1,
    denied: 0,
    dirs: 1,
    docs: 1,
    items: [
      { id: 'doc-1', title: 'a.txt', path: 'a.txt', sha256: 'HASH', existedLocally: false },
    ],
    deletions: [],
    deleted: 0,
    deletionsApplied: false,
    moved: 0,
    results: [],
    autoDownload: false,
    downloaded: 0,
    downloadFailed: 0,
    skipped: 0,
  };
}

beforeEach(() => {
  native.invoke.mockReset();
});

it('runs the interactive check through the native pipeline', async () => {
  const result = report();
  native.invoke.mockResolvedValueOnce(result);

  await expect(checkFileUpdates()).resolves.toBe(result);
  expect(native.invoke).toHaveBeenCalledWith('check_file_updates');
});

it('sends the confirmed plan to the native apply command', async () => {
  const result = {
    queued: 1,
    updated: 0,
    skipped: 0,
    denied: 0,
    failed: 0,
    deleted: 0,
    moved: 0,
    results: [],
    taskIds: ['t1'],
  };
  native.invoke.mockResolvedValueOnce(result);
  const request = {
    account: 'alice',
    serverAddress: 'wss://server.example',
    items: report().items,
    deletions: ['old.txt'],
    strategies: { 'doc-1': 'backup_rename' },
    deleteStale: true,
  };

  await expect(applyFileUpdates(request)).resolves.toBe(result);
  expect(native.invoke).toHaveBeenCalledWith('apply_file_updates', { request });
});

it('does not pretend a missing native result is an empty check', async () => {
  native.invoke.mockResolvedValueOnce(null);

  await expect(checkFileUpdates()).rejects.toThrow('File update check returned no result');
});
