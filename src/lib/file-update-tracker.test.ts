// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sharedSettings = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
}));
vi.mock('#lib/api/settings.ts', () => ({
  getSetting: sharedSettings.get,
  setSetting: sharedSettings.set,
}));
import { fileUpdateTracker } from './file-update-tracker.svelte';
import type { ExtensionCheckHistoryRecord, FileAutoCheckReport } from './file-auto-check';

const HISTORY_KEY_PREFIX = 'cfms:file-check-history:v1';
let testScope = 0;

function scopeFor(serverAddress: string, username: string) {
  return { serverAddress, username };
}

beforeEach(() => {
  window.localStorage.clear();
  const scope = scopeFor('reset', `test-${++testScope}`);
  fileUpdateTracker.useAccountScope(scope);
  sharedSettings.get.mockReset();
  sharedSettings.get.mockResolvedValue(null);
  sharedSettings.set.mockReset();
  sharedSettings.set.mockResolvedValue(undefined);
});

afterEach(() => {
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  Reflect.deleteProperty(window, '__CFMS_BROWSER_PREVIEW__');
  Reflect.deleteProperty(window, '__CFMS_PREVIEW_MODE__');
});

describe('check history scoping', () => {
  it('stores each account under its own key', () => {
    fileUpdateTracker.useAccountScope(scopeFor('wss://server.example:5104', 'alice'));
    fileUpdateTracker.addCheckHistory({ outdated: 1, denied: 0, dirs: 0, docs: 1, items: [], hidden: 0 });

    expect(Object.keys(window.localStorage)).toEqual([
      `${HISTORY_KEY_PREFIX}:${encodeURIComponent('wss://server.example:5104')}:alice`,
    ]);
  });

  it('never shows one account the history of another', () => {
    fileUpdateTracker.useAccountScope(scopeFor('wss://a', 'alice'));
    fileUpdateTracker.addCheckHistory({ outdated: 3, denied: 0, dirs: 1, docs: 5, items: [], hidden: 0 });

    // Same server, different user.
    fileUpdateTracker.useAccountScope(scopeFor('wss://a', 'bob'));
    expect(fileUpdateTracker.checkHistory).toEqual([]);
    fileUpdateTracker.addCheckHistory({ outdated: 0, denied: 0, dirs: 2, docs: 9, items: [], hidden: 0 });

    // Same user, different server.
    fileUpdateTracker.useAccountScope(scopeFor('wss://b', 'alice'));
    expect(fileUpdateTracker.checkHistory).toEqual([]);

    // Back to the first account: only its own entries come back.
    fileUpdateTracker.useAccountScope(scopeFor('wss://a', 'alice'));
    expect(fileUpdateTracker.checkHistory.map((e) => [e.changed, e.dirs, e.docs])).toEqual([
      [3, 1, 5],
    ]);
  });

  it('keeps a repeated scope call from wiping the loaded log', () => {
    fileUpdateTracker.useAccountScope(scopeFor('wss://a', 'alice'));
    fileUpdateTracker.addCheckHistory({ outdated: 2, denied: 0, dirs: 0, docs: 2, items: [], hidden: 0 });

    fileUpdateTracker.useAccountScope(scopeFor('wss://a', 'alice'));

    expect(fileUpdateTracker.checkHistory).toHaveLength(1);
  });

  it('records successful access-rule changes as account-scoped history entries', () => {
    fileUpdateTracker.useAccountScope(scopeFor('wss://a', 'alice'));
    fileUpdateTracker.addAccessRulesHistory([
      { id: 'document:d1', title: 'Report.md', path: 'Notes/Report.md', kind: 'permission_changed' },
    ]);

    expect(fileUpdateTracker.checkHistory.at(-1)).toMatchObject({
      eventType: 'access_rules',
      changed: 0,
      items: [
        { id: 'document:d1', title: 'Report.md', path: 'Notes/Report.md', kind: 'permission_changed' },
      ],
    });
    expect(JSON.parse(window.localStorage.getItem(
      `${HISTORY_KEY_PREFIX}:wss%3A%2F%2Fa:alice`,
    )!)).toMatchObject([{ eventType: 'access_rules' }]);

    fileUpdateTracker.useAccountScope(scopeFor('wss://a', 'bob'));
    expect(fileUpdateTracker.checkHistory).toEqual([]);
  });

  it('restores older history records as check entries', () => {
    const key = `${HISTORY_KEY_PREFIX}:wss%3A%2F%2Fold:alice`;
    window.localStorage.setItem(key, JSON.stringify([
      { time: 1, changed: 2, dirs: 1, docs: 3, items: [], hidden: 0, denied: 0 },
    ]));

    fileUpdateTracker.useAccountScope(scopeFor('wss://old', 'alice'));

    expect(fileUpdateTracker.checkHistory[0]?.eventType).toBe('check');
  });

  it('uses shared device settings in the native client instead of origin-local storage', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    const key = `${HISTORY_KEY_PREFIX}:wss%3A%2F%2Fshared:alice`;
    sharedSettings.get.mockResolvedValue(JSON.stringify([
      { time: 1, changed: 2, dirs: 1, docs: 3, items: [], hidden: 0, denied: 0 },
    ]));
    fileUpdateTracker.useAccountScope(scopeFor('wss://shared', 'alice'));
    await vi.waitFor(() => expect(fileUpdateTracker.checkHistory).toHaveLength(1));

    fileUpdateTracker.addAccessRulesHistory([
      { id: 'directory:d1', title: 'Docs', path: 'Docs', kind: 'permission_changed' },
    ]);
    await vi.waitFor(() => {
      expect(sharedSettings.set).toHaveBeenCalled();
      expect(JSON.parse(sharedSettings.set.mock.lastCall![1])).toHaveLength(2);
    });

    expect(sharedSettings.get).toHaveBeenCalledWith(key);
    expect(window.localStorage.getItem(key)).toBeNull();

    await fileUpdateTracker.setCheckHistoryLimit(42);
    expect(sharedSettings.set).toHaveBeenCalledWith(`${key}:limit`, '42');
    await fileUpdateTracker.clearCheckHistory();
    expect(sharedSettings.set).toHaveBeenCalledWith(key, '[]');
  });

  it('restores a customized retention limit from shared settings', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    const key = `${HISTORY_KEY_PREFIX}:wss%3A%2F%2Fretention:alice`;
    sharedSettings.get.mockImplementation(async (settingKey: string) =>
      settingKey === `${key}:limit` ? '42' : '[]');

    fileUpdateTracker.useAccountScope(scopeFor('wss://retention', 'alice'));
    await vi.waitFor(() => expect(fileUpdateTracker.checkHistoryLimit).toBe(42));

    fileUpdateTracker.addCheckHistory({
      outdated: 1,
      denied: 0,
      dirs: 0,
      docs: 1,
      items: [],
      hidden: 0,
    });
    await vi.waitFor(() => {
      expect(sharedSettings.set.mock.calls.some(([settingKey, value]) =>
        settingKey === key && JSON.parse(value).length === 1,
      )).toBe(true);
    });
  });

  it('merges browser history into the shared bridge history without duplicates', async () => {
    Object.defineProperty(window, '__CFMS_BROWSER_PREVIEW__', { configurable: true, value: true });
    Object.defineProperty(window, '__CFMS_PREVIEW_MODE__', { configurable: true, value: 'live' });
    const key = `${HISTORY_KEY_PREFIX}:wss%3A%2F%2Fbridge:alice`;
    const sharedEntry = { time: 1, eventType: 'check', changed: 1, dirs: 1, docs: 2, items: [], hidden: 0, denied: 0 };
    const legacyEntry = { time: 2, eventType: 'access_rules', changed: 0, dirs: 0, docs: 0, items: [], hidden: 0, denied: 0 };
    sharedSettings.get.mockResolvedValue(JSON.stringify([sharedEntry]));
    window.localStorage.setItem(key, JSON.stringify([sharedEntry, legacyEntry]));

    fileUpdateTracker.useAccountScope(scopeFor('wss://bridge', 'alice'));
    await vi.waitFor(() => expect(fileUpdateTracker.checkHistory).toHaveLength(2));
    await vi.waitFor(() => expect(sharedSettings.set).toHaveBeenCalled());

    expect(fileUpdateTracker.checkHistory.map((entry) => entry.time)).toEqual([1, 2]);
    expect(JSON.parse(sharedSettings.set.mock.lastCall![1])).toHaveLength(2);
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it('does not write history to a shared key while logged out', () => {
    fileUpdateTracker.useAccountScope(null);
    fileUpdateTracker.addCheckHistory({ outdated: 1, denied: 0, dirs: 1, docs: 1, items: [], hidden: 0 });

    expect(fileUpdateTracker.checkHistory).toHaveLength(1);
    expect(Object.keys(window.localStorage)).toEqual([]);
  });

  it('applies a validated per-account limit and keeps the newest entries', async () => {
    const scope = scopeFor('wss://limit.example', 'alice');
    fileUpdateTracker.useAccountScope(scope);
    for (const changed of [1, 2, 3]) {
      fileUpdateTracker.addCheckHistory({
        outdated: changed,
        denied: 0,
        dirs: 0,
        docs: 0,
        items: [],
        hidden: 0,
      });
    }

    await fileUpdateTracker.setCheckHistoryLimit(2);

    expect(fileUpdateTracker.checkHistoryLimit).toBe(2);
    expect(fileUpdateTracker.checkHistory.map((entry) => entry.changed)).toEqual([2, 3]);
    expect(window.localStorage.getItem(
      `${HISTORY_KEY_PREFIX}:wss%3A%2F%2Flimit.example:alice:limit`,
    )).toBe('2');
    await expect(fileUpdateTracker.setCheckHistoryLimit(501)).rejects.toThrow(RangeError);
    expect(fileUpdateTracker.checkHistoryLimit).toBe(2);
  });

  it('clears only the current account log', async () => {
    const scope = scopeFor('wss://clear.example', 'alice');
    fileUpdateTracker.useAccountScope(scope);
    fileUpdateTracker.addCheckHistory({
      outdated: 1,
      denied: 0,
      dirs: 0,
      docs: 1,
      items: [],
      hidden: 0,
    });
    const key = `${HISTORY_KEY_PREFIX}:wss%3A%2F%2Fclear.example:alice`;

    await fileUpdateTracker.clearCheckHistory();

    expect(fileUpdateTracker.checkHistory).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual([]);

    fileUpdateTracker.useAccountScope(scopeFor('wss://clear.example', 'bob'));
    expect(fileUpdateTracker.checkHistory).toEqual([]);
  });
});

describe('background check reports', () => {
  function report(overrides: Partial<FileAutoCheckReport> = {}): FileAutoCheckReport {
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
        {
          id: 'doc-1',
          title: 'a.txt',
          path: 'a.txt',
          sha256: 'HASH',
          existedLocally: false,
        },
      ],
      autoDownload: false,
      deletions: [],
      deleted: 0,
      deletionsApplied: false,
      downloaded: 0,
      downloadFailed: 0,
      skipped: 0,
      moved: 0,
      results: [],
      ...overrides,
    };
  }

  beforeEach(() => {
    fileUpdateTracker.useAccountScope(scopeFor('wss://server.example', 'alice'));
    // Each case starts from a clean queue and timer: both are module state that
    // the previous case populated.
    fileUpdateTracker.clearPendingUpdates();
    fileUpdateTracker.clearSchedule();
  });

  it('mirrors the schedule the service publishes', () => {
    fileUpdateTracker.applySchedule({ lastCheckAt: 1_000, nextCheckAt: 2_000 });

    expect(fileUpdateTracker.lastCheckTime).toBe(1_000);
    expect(fileUpdateTracker.nextCheckTime).toBe(2_000);
    expect(fileUpdateTracker.isPolling).toBe(true);

    fileUpdateTracker.clearSchedule();

    expect(fileUpdateTracker.isPolling).toBe(false);
  });

  it('records the report and queues its updates when auto-download is off', () => {
    const applied = fileUpdateTracker.applyAutoCheckReport(report({
      deletions: ['archive/old.txt'],
    }));

    expect(applied).toBe(true);
    expect(fileUpdateTracker.checkHistory.at(-1)).toMatchObject({ changed: 1, docs: 1 });
    expect([...fileUpdateTracker.pendingUpdates].map((item) => item.id)).toEqual(['doc-1']);
    expect(fileUpdateTracker.pendingDeletions).toEqual(['archive/old.txt']);
    expect(fileUpdateTracker.nextCheckTime).toBe(2_000);
  });

  it('records denied documents in the check history even when nothing is outdated', () => {
    fileUpdateTracker.applyManualCheckReport(report({
      outdated: 0,
      denied: 1,
      items: [],
      deniedItems: [{ id: 'locked', title: 'locked.txt', path: 'docs/locked.txt' }],
    }));

    const entry = fileUpdateTracker.checkHistory.at(-1)!;
    expect(entry.denied).toBe(1);
    expect(entry.items).toEqual([
      { id: 'locked', title: 'locked.txt', path: 'docs/locked.txt', kind: 'denied' },
    ]);
  });

  it('records a denied update once instead of listing it as both update and denial', () => {
    fileUpdateTracker.applyManualCheckReport(report({
      denied: 1,
      deniedItems: [{ id: 'doc-1', title: 'a.txt', path: 'a.txt' }],
    }));

    expect(fileUpdateTracker.checkHistory.at(-1)!.items).toEqual([
      { id: 'doc-1', title: 'a.txt', path: 'a.txt', kind: 'denied' },
    ]);
  });

  it('keeps a manual check pending without moving the background timer', () => {
    fileUpdateTracker.applySchedule({ lastCheckAt: 100, nextCheckAt: 200 });

    const applied = fileUpdateTracker.applyManualCheckReport(report({
      items: [{ id: 'doc-manual', title: 'a.txt', path: 'a.txt', sha256: 'HASH', existedLocally: true }],
      deletions: ['archive/old.txt'],
    }));

    expect(applied).toBe(true);
    expect(fileUpdateTracker.nextCheckTime).toBe(200);
    expect(fileUpdateTracker.pendingUpdates).toEqual([
      expect.objectContaining({ id: 'doc-manual', existedLocally: true }),
    ]);
    expect(fileUpdateTracker.pendingDeletions).toEqual(['archive/old.txt']);
    expect(fileUpdateTracker.recentlyUpdatedDocumentIds.has('doc-manual')).toBe(false);
  });

  it('does not re-queue updates the service already downloaded', () => {
    fileUpdateTracker.applyAutoCheckReport(report({
      autoDownload: true,
      downloaded: 1,
      items: [{ id: 'doc-2', title: 'b.txt', path: 'b.txt', sha256: 'HASH', existedLocally: true }],
      results: [{ id: 'doc-2', path: 'b.txt', status: 'updated', moved: false }],
    }));

    expect(fileUpdateTracker.pendingUpdates).toEqual([]);
    expect(fileUpdateTracker.pendingDeletions).toEqual([]);
  });

  it('keeps failed, skipped and denied items in the pending queue', () => {
    const item = (id: string) => ({
      id,
      title: `${id}.txt`,
      path: `${id}.txt`,
      sha256: 'HASH',
      existedLocally: true,
    });
    fileUpdateTracker.applyAutoCheckReport(report({
      autoDownload: true,
      items: [item('failed'), item('skipped'), item('denied'), item('updated')],
      results: [
        { id: 'failed', path: 'failed.txt', status: 'failed', error: 'boom', moved: false },
        { id: 'skipped', path: 'skipped.txt', status: 'skipped', moved: false },
        { id: 'denied', path: 'denied.txt', status: 'denied', moved: false },
        { id: 'updated', path: 'updated.txt', status: 'updated', moved: false },
      ],
      deletions: ['gone.txt'],
      deletionsApplied: false,
    }));

    expect([...fileUpdateTracker.pendingUpdates].map((entry) => entry.id)).toEqual([
      'failed',
      'skipped',
      'denied',
    ]);
    expect(fileUpdateTracker.pendingDeletions).toEqual(['gone.txt']);
  });

  it('applies each report once', () => {
    expect(fileUpdateTracker.applyAutoCheckReport(report())).toBe(true);
    expect(fileUpdateTracker.applyAutoCheckReport(report())).toBe(false);
    expect(fileUpdateTracker.checkHistory).toHaveLength(1);
  });

  it('ignores a report for another account, including its schedule', () => {
    const applied = fileUpdateTracker.applyAutoCheckReport(report({ account: 'bob' }));

    expect(applied).toBe(false);
    expect(fileUpdateTracker.checkHistory).toHaveLength(0);
    expect(fileUpdateTracker.pendingUpdates).toEqual([]);
    expect(fileUpdateTracker.nextCheckTime).toBe(0);
  });

  it('ignores the same username reported from another server', () => {
    const applied = fileUpdateTracker.applyAutoCheckReport(
      report({ serverAddress: 'wss://other.example' }),
    );

    expect(applied).toBe(false);
    expect(fileUpdateTracker.checkHistory).toHaveLength(0);
  });

  it('drops pending work when the account scope changes', () => {
    fileUpdateTracker.applyManualCheckReport(report());
    expect(fileUpdateTracker.pendingUpdates).toHaveLength(1);

    fileUpdateTracker.useAccountScope(scopeFor('wss://server.example', 'bob'));

    expect(fileUpdateTracker.pendingUpdates).toEqual([]);
    expect(fileUpdateTracker.pendingDeletions).toEqual([]);
  });

  describe('extension check records', () => {
    function record(overrides: Partial<ExtensionCheckHistoryRecord> = {}): ExtensionCheckHistoryRecord {
      return {
        schemaVersion: 1,
        extensionId: 'ext.sync',
        taskId: 'task-1',
        account: 'alice',
        serverAddress: 'wss://server.example',
        checkedAt: 5_000,
        noUpdates: false,
        scope: { kind: 'folder', folderPath: 'docs' },
        updates: {
          count: 1,
          items: [{ id: 'd1', title: 'a.txt', path: 'docs/a.txt', kind: 'modified' }],
          hidden: 0,
        },
        denied: {
          count: 1,
          items: [{ id: 'd2', title: 'b.txt', path: 'docs/b.txt' }],
          hidden: 0,
        },
        dirs: 1,
        docs: 2,
        ...overrides,
      };
    }

    it('records updates, denied content, scope and source', () => {
      expect(fileUpdateTracker.addExtensionCheckHistory(record())).toBe(true);

      const entry = fileUpdateTracker.checkHistory.at(-1)!;
      expect(entry).toMatchObject({
        time: 5_000,
        changed: 1,
        denied: 1,
        noUpdates: false,
        scopePath: 'docs',
        source: { extensionId: 'ext.sync', taskId: 'task-1' },
      });
      expect(entry.items.map((item) => item.kind)).toEqual(['modified', 'denied']);
      expect(fileUpdateTracker.pendingUpdates).toEqual([]);
    });

    it('records a no-updates check', () => {
      fileUpdateTracker.addExtensionCheckHistory(record({
        noUpdates: true,
        scope: { kind: 'all', folderPath: null },
        updates: { count: 0, items: [], hidden: 0 },
        denied: { count: 0, items: [], hidden: 0 },
      }));

      const entry = fileUpdateTracker.checkHistory.at(-1)!;
      expect(entry).toMatchObject({ changed: 0, denied: 0, noUpdates: true });
      expect(entry.scopePath).toBeUndefined();
    });

    it('ignores another account, server or schema', () => {
      expect(fileUpdateTracker.addExtensionCheckHistory(record({ account: 'bob' }))).toBe(false);
      expect(fileUpdateTracker.addExtensionCheckHistory(
        record({ serverAddress: 'wss://other.example' }),
      )).toBe(false);
      expect(fileUpdateTracker.addExtensionCheckHistory(
        { ...record(), schemaVersion: 2 } as unknown as ExtensionCheckHistoryRecord,
      )).toBe(false);
      expect(fileUpdateTracker.checkHistory).toHaveLength(0);
    });
  });
});
