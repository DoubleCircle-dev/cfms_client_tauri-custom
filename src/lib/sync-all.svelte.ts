// CFMS Client — File sync engine.
//
// Every download goes through `syncFiles`. It executes a *plan*, which comes
// from one of two places:
//
//   * the whole server tree  → "sync all files"    (also reconciles deletions)
//   * the last update check  → "confirm updates"   (no re-scan)
//
// Both plans are compared against the download root by the same predicate and
// run through the same download loop, so the checker and the sync engine cannot
// disagree about which local files need fetching.

import { get } from 'svelte/store';
import { _ as t } from 'svelte-i18n';
import {
  checkDownloadsExist,
  computeLocalSha256,
  createDownloadPlaceholder,
  deleteDownloadDirectoryIfEmpty,
  deleteDownloadFile,
  downloadGitCommit,
  downloadGitInit,
  ensureDownloadSubdirectory,
  getDocument,
  listDirectory,
  listDownloadFiles,
  moveDownloadFile,
  type QueuedDocumentDownload,
} from '#lib/api/files.ts';
import { isDocumentAccessDenied } from '#lib/api/server-errors.ts';
import { getSyncGitTrackingEnabled, type SyncOverwriteStrategy } from '#lib/api/settings.ts';
import type { ServerDirectoryEntry, ServerDocumentEntry } from '#lib/api/types.ts';
import { deniedDocuments } from '#lib/denied-documents.svelte.ts';
import { dialogStore } from '#lib/shared/ui/dialogs.svelte.ts';
import { downloadStore, notificationStore } from '#lib/stores.svelte.ts';

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

export function sanitizeDownloadPathSegment(part: string) {
  return part
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function makeDownloadPath(parts: string[]) {
  const safeParts = parts.map(sanitizeDownloadPathSegment).filter(Boolean);
  return safeParts.length > 0 ? safeParts.join('/') : 'download';
}

/** `<name>+YYYYMMDD-HHMMSS.bak`, the snapshot suffix `backupSuffixFor` builds. */
const BACKUP_SUFFIX_RE = /\+\d{8}-\d{6}(\.bak)?$/;

/**
 * Whether a path is a snapshot this engine wrote before replacing a locally
 * modified file.
 *
 * The whole point of the "keep the old version" strategy is that the previous
 * revision survives. The server never lists these names, so the sync has to
 * recognise them itself or it will clean up its own backups on the next run —
 * silently, because git tracking skips the delete confirmation.
 *
 * The `.bak` extension is also what the download-root `.gitignore` excludes, so
 * these files stay out of the version history. The bare `+timestamp` form is
 * still matched so snapshots written before the extension existed are not
 * mistaken for strays.
 */
export function isSyncBackupPath(path: string): boolean {
  return BACKUP_SUFFIX_RE.test(path);
}

// ---------------------------------------------------------------------------
// Server-vs-local comparison
//
// This block is the *only* place that decides whether a local file still is the
// revision the server holds. The update checker, the file list badges, the
// single-file download and the batch download all call in here, so they can
// never disagree about which files still need fetching.
// ---------------------------------------------------------------------------

/** SHA-256 of the empty byte string — the digest every zero byte file has. */
export const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** Git-trackable markers that distinguish empty folders from denied folders. */
export const EMPTY_FOLDER_MARKER_FILENAME = '.cfms-empty-folder';
export const DENIED_FOLDER_MARKER_FILENAME = '.cfms-no-folder-access';
export const FOLDER_HOLDUP_MARKER_FILENAME = '.cfms-folder-holdup';

function heldFoldersFromPaths(paths: readonly string[]): Set<string> {
  return new Set(
    paths
      .map(path => path.replace(/\\/g, '/'))
      .filter(path => path === FOLDER_HOLDUP_MARKER_FILENAME || path.endsWith(`/${FOLDER_HOLDUP_MARKER_FILENAME}`))
      .map(path => path === FOLDER_HOLDUP_MARKER_FILENAME
        ? ''
        : path.slice(0, -FOLDER_HOLDUP_MARKER_FILENAME.length - 1)),
  );
}

function isPathHeld(path: string, heldFolders: ReadonlySet<string>): boolean {
  const normalizedPath = path.replace(/\\/g, '/');
  for (const folder of heldFolders) {
    if (folder === '' || normalizedPath === folder || normalizedPath.startsWith(`${folder}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a local copy is *provably* the server revision.
 *
 * Matching digests are proof. A zero byte revision is proof too: there is
 * exactly one empty byte string, so a zero byte server file and a zero byte
 * local file are the same file, even though the server reports a null digest
 * for it — uploaders skip hashing empty files, so the column stays NULL.
 * Without that rule every empty file would look outdated on every single check
 * and be re-fetched forever.
 *
 * A digest-less *non-empty* revision proves nothing, so it stays "needs
 * download" rather than being guessed at from size or timestamp.
 */
export function isLocalCopyCurrent(
  localHash: string | null,
  serverHash: string | null | undefined,
  serverSize: number | null | undefined,
): boolean {
  if (serverHash != null) return localHash === serverHash;
  return serverSize === 0 && localHash === EMPTY_SHA256;
}

/** How one server document compares with its local copy in the download root. */
export interface LocalDocumentState {
  doc: ServerDocumentEntry;
  /** Path inside the download root. */
  path: string;
  /** SHA-256 of the local copy, or `null` when nothing is at `path` yet. */
  localHash: string | null;
  /** A local copy occupies `path`. */
  existsLocally: boolean;
  /** The server proved the local copy matches its revision. */
  isCurrent: boolean;
  /** Both hashes are known and differ — the local copy was edited or is stale. */
  mismatched: boolean;
}

/**
 * Compare one server directory's documents against the local download root.
 *
 * `compute_local_sha256` skips files it cannot read, so a path missing from the
 * response means "never downloaded" — one backend call covers both existence and
 * content. Throws only when the call itself fails; callers decide whether an
 * unreadable directory should stop the run or merely be reported.
 */
export async function readLocalDocumentStates(
  documents: ServerDocumentEntry[],
  pathParts: string[],
): Promise<LocalDocumentState[]> {
  if (documents.length === 0) return [];

  const paths = documents.map((doc) => makeDownloadPath([...pathParts, doc.title]));
  const localHashes = await computeLocalSha256(paths);

  return documents.map((doc, index) => describeLocalState(doc, paths[index], localHashes[paths[index]] ?? null));
}

/** Compare a single server document against its local copy. */
export async function readLocalDocumentState(
  doc: ServerDocumentEntry,
  pathParts: string[],
): Promise<LocalDocumentState> {
  const [state] = await readLocalDocumentStates([doc], pathParts);
  return state;
}

/**
 * Re-read one document's server-side revision.
 *
 * Callers that only hold a remembered reference (a favourite, a recent visit, a
 * table row) have no digest to compare against, so they look the document up in
 * its parent directory first. Returns `null` when the server no longer lists it.
 */
export async function loadServerDocument(
  documentId: string,
  parentId: string | null,
): Promise<ServerDocumentEntry | null> {
  const response = await listDirectory(parentId);
  return response.documents.find((doc) => doc.id === documentId) ?? null;
}

/** Treat every document as absent locally — used when the hash pass itself fails. */
function assumeNothingIsLocal(documents: ServerDocumentEntry[], pathParts: string[]): LocalDocumentState[] {
  return documents.map((doc) => describeLocalState(doc, makeDownloadPath([...pathParts, doc.title]), null));
}

/** The single place a comparison result is turned into flags. */
function describeLocalState(
  doc: ServerDocumentEntry,
  path: string,
  localHash: string | null,
): LocalDocumentState {
  const serverHash = doc.sha256;
  return {
    doc,
    path,
    localHash,
    existsLocally: localHash != null,
    isCurrent: isLocalCopyCurrent(localHash, serverHash, doc.size),
    mismatched: localHash != null && serverHash != null && localHash !== serverHash,
  };
}

// ---------------------------------------------------------------------------
// Sync state (shared across pages)
// ---------------------------------------------------------------------------

class SyncAllCoordinator {
  /** Whether a sync is currently running (shared across all pages). */
  busy = $state(false);

  /**
   * Atomically claim the sync lock. The sync used to do
   * `if (busy) return; busy = true` across an await boundary, which let two
   * runs interleave — the automatic-download run would then silently no-op.
   */
  acquire(): boolean {
    if (this.busy) return false;
    this.busy = true;
    return true;
  }

  release() {
    this.busy = false;
  }
}

export const syncAllCoordinator = new SyncAllCoordinator();

// ---------------------------------------------------------------------------
// Download plumbing
// ---------------------------------------------------------------------------

const DOWNLOAD_BATCH_SIZE = 25;
const DOWNLOAD_BATCH_DELAY_MS = 2500;
let pendingFolderHistoryMarkers: string[] = [];

export function recordFolderHistoryMarker(marker: string) {
  if (!pendingFolderHistoryMarkers.includes(marker)) {
    pendingFolderHistoryMarkers = [...pendingFolderHistoryMarkers, marker];
  }
}

interface DownloadRunner {
  /** Rate limit: pause every `DOWNLOAD_BATCH_SIZE` requests. */
  throttle(): Promise<void>;
  /** Fetch one document, retrying once when the server rate limits us. */
  download(docId: string, path: string): Promise<QueuedDocumentDownload | null>;
}

/**
 * Rate-limited document fetcher.
 *
 * `getDocument` resolves as soon as the transfer is queued, so callers must not
 * assume the file is on disk yet — see `waitForActiveDownloads`.
 */
function createDownloadRunner(): DownloadRunner {
  let requestCount = 0;

  async function throttle() {
    requestCount++;
    if (requestCount > 0 && requestCount % DOWNLOAD_BATCH_SIZE === 0) {
      console.log(`%c[cfms:sync] Throttling — %d requests sent, pausing %ds…`, 'color:#ffb74d', requestCount, DOWNLOAD_BATCH_DELAY_MS / 1000);
      await new Promise(r => setTimeout(r, DOWNLOAD_BATCH_DELAY_MS));
    }
  }

  async function download(docId: string, path: string): Promise<QueuedDocumentDownload | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await throttle();
        return await getDocument(docId, path, undefined, true);
      } catch (err) {
        const msg = String(err);
        if (msg.includes('429') && attempt === 0) {
          const match = msg.match(/retry_after_seconds["']?\s*:\s*(\d+)/);
          const waitSec = match ? parseInt(match[1], 10) : 3;
          console.log(`%c[cfms:sync] Rate limited, retrying in ${waitSec}s…`, 'color:#ffb74d');
          await new Promise(r => setTimeout(r, waitSec * 1000 + 500));
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  return { throttle, download };
}

/**
 * Mirror an inaccessible document as the same-named placeholder the local tree
 * shows in its place.
 *
 * Nothing is asked of the server when the stand-in is already there — which is
 * the usual case, since a refused document is re-tested on every check and most
 * answers end where the previous one did. Asking first also keeps the call
 * idempotent for callers that cannot tell a fresh placeholder from an old one.
 *
 * Returns whether a file had to be created.
 */
export async function ensureDownloadPlaceholder(path: string): Promise<boolean> {
  if (!path || path === 'download') return false;
  try {
    if ((await checkDownloadsExist([path])).includes(path)) return false;
  } catch (err) {
    // Could not ask — let the backend create-or-keep the file itself.
    console.warn(`%c[cfms:sync] Could not check for a placeholder at ${path}:`, 'color:#ffb74d', err);
  }
  try {
    await createDownloadPlaceholder(path);
    return true;
  } catch (err) {
    console.warn(`%c[cfms:sync] Placeholder failed for ${path}:`, 'color:#ffb74d', err);
    return false;
  }
}

/**
 * Keep a server folder visible locally without representing it as a file at
 * the folder's own path, which would prevent later downloads into that folder.
 */
export async function ensureDownloadFolderPlaceholder(
  path: string,
  markerFilename: string,
): Promise<boolean> {
  if (!path || path === 'download') return false;
  try {
    await ensureDownloadSubdirectory(path);
    const created = await ensureDownloadPlaceholder(`${path}/${markerFilename}`);
    if (created) {
      const marker = markerFilename === DENIED_FOLDER_MARKER_FILENAME
        ? `* folder permission denied: ${path}`
        : `* new empty folder: ${path}`;
      recordFolderHistoryMarker(marker);
    }
    return created;
  } catch (err) {
    console.warn(`%c[cfms:sync] Folder placeholder failed for ${path}:`, 'color:#ffb74d', err);
    return false;
  }
}

/**
 * Ask how to handle the files a manual sync would replace.
 *
 * Resolves to one answer per document, or `null` when the user backs out — which
 * callers treat as "abort the whole run" rather than "pick a default", because a
 * cancelled confirm must leave the download root and the caller's queue exactly
 * as they were.
 */
export async function resolveConflictStrategies(
  conflicts: readonly ConflictItem[],
): Promise<ReadonlyMap<string, SyncOverwriteStrategy> | null> {
  const result = await dialogStore.resolveConflicts<SyncOverwriteStrategy>({
    title: get(t)('files.syncOverwriteTitle'),
    message: get(t)('files.syncOverwriteMessage', { values: { count: conflicts.length } }),
    items: conflicts.map(item => ({ id: item.docId, label: item.path })),
    defaultStrategy: 'backup_rename',
    listLabel: get(t)('files.syncConflictListLabel', { values: { count: conflicts.length } }),
    confirmLabel: get(t)('files.syncConflictApply'),
    cancelLabel: get(t)('common.cancel'),
    strategies: [
      {
        value: 'backup_rename',
        label: get(t)('settings.fileSync.overwriteBackup'),
        allLabel: get(t)('files.syncConflictAllBackup'),
        icon: 'history',
      },
      {
        value: 'force_overwrite',
        label: get(t)('settings.fileSync.overwriteForce'),
        allLabel: get(t)('files.syncConflictAllOverwrite'),
        icon: 'arrowSync',
        intent: 'danger',
      },
      {
        value: 'skip',
        label: get(t)('settings.fileSync.overwriteSkip'),
        allLabel: get(t)('files.syncConflictAllSkip'),
        icon: 'dismiss',
      },
    ],
  });
  return result;
}

/**
 * Resolve whether the download root is git-versioned and initialise the repo.
 *
 * Git tracking is an explicit user setting (Settings > File Sync); the repo is
 * created lazily, and a failed init only disables tracking for this run — the
 * settings toggle itself reports that failure and reverts.
 */
async function resolveGitTracking(override?: boolean): Promise<boolean> {
  let hasGit = override ?? await getSyncGitTrackingEnabled().catch(() => false);
  if (hasGit) {
    try {
      await downloadGitInit();
    } catch (err) {
      console.warn('%c[cfms:sync] Git init failed, tracking disabled for this run:', 'color:#ffb74d', err);
      hasGit = false;
    }
  }
  return hasGit;
}

/** Snapshot the download root once the transfers have landed on disk. */
async function commitSyncSnapshot(summary: string): Promise<boolean | null> {
  // `getDocument` resolves before the transfer finishes, so committing straight
  // away would snapshot half-written files.
  const activeCount = downloadStore.activeTasks.length;
  if (activeCount > 0) {
    console.log('%c[cfms:sync] Waiting for %d active download(s) to finish before git commit…', 'color:#4fc3f7', activeCount);
    await waitForActiveDownloads();
  }
  try {
    const commitMsg = `sync ${localTimestamp()}: ${summary}`;
    const hash = await downloadGitCommit(commitMsg);
    if (hash) {
      console.log(`%c[cfms:sync] Git commit: ${hash.slice(0, 7)} — ${commitMsg}`, 'color:#a5d6a7');
      return true;
    }
    return false;
  } catch (gitErr) {
    console.warn('%c[cfms:sync] Git tracking skipped:', 'color:#ffb74d', gitErr);
    return null;
  }
}

/**
 * Wait for the downloads a native update application queued, then record the
 * result in the download-root Git repository when tracking is enabled.
 *
 * The manual update flow confirms its plan through the backend (the same
 * executor the background service uses); this keeps the UI-specific parts —
 * waiting for bytes and the optional snapshot commit — on the frontend.
 */
export async function finalizeAppliedFileUpdates(
  taskIds: Iterable<string>,
  summary: string,
): Promise<boolean> {
  await waitForActiveDownloads(new Set(taskIds));
  const hasGit = await resolveGitTracking();
  if (!hasGit) return false;
  return (await commitSyncSnapshot(summary)) === true;
}

/**
 * Commit folder-state events discovered by the update checker even when no
 * document update was queued.
 */
export async function commitPendingFolderHistoryChanges(): Promise<boolean> {
  if (pendingFolderHistoryMarkers.length === 0) return false;
  const enabled = await getSyncGitTrackingEnabled().catch(() => false);
  if (!enabled) return false;

  try {
    await downloadGitInit();
  } catch (err) {
    console.warn('%c[cfms:sync] Could not initialise Git for folder history:', 'color:#ffb74d', err);
    return false;
  }

  const committed = await commitSyncSnapshot(`*${pendingFolderHistoryMarkers.length}`);
  if (committed !== true) return false;
  pendingFolderHistoryMarkers = [];
  return true;
}

// ---------------------------------------------------------------------------
// Plans
//
// A plan is everything the engine knows before it touches the disk. Building it
// is the only part that differs between the two sync modes; executing it is
// shared.
// ---------------------------------------------------------------------------

/** One cached check hit: fetch this document into this path. */
export interface QueuedDownload {
  /** Server document id. */
  docId: string;
  /** Destination inside the download root, already sanitised. */
  path: string;
  /** Server revision hash, when the server reports one. */
  sha256?: string | null;
  /** Server revision size, which settles zero byte revisions. */
  size?: number | null;
}

/** One document a plan wants on disk. */
interface PlannedDownload {
  docId: string;
  path: string;
  /** A local file already occupies `path`. */
  existsLocally: boolean;
  /** Server revision hash, used to recognise a renamed document. */
  serverHash?: string | null;
}

interface SyncPlan {
  downloads: PlannedDownload[];
  /** Local files the server no longer has. */
  deletions: string[];
  /** Local files that are really the same document under a new name. */
  moves: { from: string; to: string; download: PlannedDownload }[];
  /** Documents left alone while planning. */
  skipped: number;
  /** Folder markers created while mirroring empty or inaccessible folders. */
  folderMarkersCreated: number;
  /** Human-readable folder events to annotate in the Git commit message. */
  folderHistoryMarkers: string[];
}

/**
 * Plan from the cached results of the last check.
 *
 * The check already walked the server tree and hashed the download root, so
 * this only checks hold markers for queued paths and hashes those paths.
 * The complete tree was already staged, so this mode applies the recorded
 * deletions without repeating the server walk.
 */
async function planQueuedSync(
  queued: readonly QueuedDownload[],
  stagedDeletions: readonly string[] = [],
): Promise<SyncPlan> {
  const plan: SyncPlan = {
    downloads: [],
    deletions: [],
    moves: [],
    skipped: 0,
    folderMarkersCreated: 0,
    folderHistoryMarkers: [],
  };

  const markerPaths = new Set<string>();
  for (const path of [...queued.map(item => item.path), ...stagedDeletions]) {
    const parts = path.replace(/\\/g, '/').split('/');
    for (let depth = 0; depth < parts.length; depth++) {
      markerPaths.add([...parts.slice(0, depth), FOLDER_HOLDUP_MARKER_FILENAME].join('/'));
    }
  }
  const existingMarkers = await checkDownloadsExist([...markerPaths]);
  const heldFolders = heldFoldersFromPaths(existingMarkers);

  let localHashes: Record<string, string> = {};
  try {
    localHashes = await computeLocalSha256([
      ...queued.map((item) => item.path),
      ...stagedDeletions,
    ]);
  } catch {
    /* unreadable pass: treat every path as absent and fetch it */
  }

  for (const item of queued) {
    if (isPathHeld(item.path, heldFolders)) {
      plan.skipped++;
      continue;
    }
    // The check may be minutes old, and the server reports no hash for some
    // documents — both cases are handled by the shared predicate.
    const localHash = localHashes[item.path] ?? null;
    if (isLocalCopyCurrent(localHash, item.sha256, item.size)) {
      plan.skipped++;
      continue;
    }
    plan.downloads.push({
      docId: item.docId,
      path: item.path,
      existsLocally: localHash != null,
      serverHash: item.sha256,
    });
  }

  const newDownloads = plan.downloads.filter(item => !item.existsLocally);
  const unmatchedDeletions: string[] = [];
  for (const path of stagedDeletions) {
    if (isPathHeld(path, heldFolders)) continue;
    const hash = localHashes[path];
    if (hash) {
      const index = newDownloads.findIndex(item =>
        item.serverHash != null && item.serverHash === hash,
      );
      if (index >= 0) {
        const [download] = newDownloads.splice(index, 1);
        plan.moves.push({ from: path, to: download.path, download });
        continue;
      }
    }
    unmatchedDeletions.push(path);
  }
  plan.deletions = unmatchedDeletions;

  return plan;
}

/**
 * Walk the whole server tree and plan against it, including the local files the
 * server no longer has.
 */
async function planServerSync(runner: DownloadRunner): Promise<SyncPlan> {
  const plan: SyncPlan = {
    downloads: [],
    deletions: [],
    moves: [],
    skipped: 0,
    folderMarkersCreated: 0,
    folderHistoryMarkers: [],
  };
  const serverPaths = new Set<string>();  // every path the server has
  const walkedDirs = new Set<string>();   // dirs that were listed successfully
  const failedDirs = new Set<string>();   // dirs that could not be listed
  const allLocalFiles = (await listDownloadFiles()).map(path => path.replace(/\\/g, '/'));
  const heldFolders = heldFoldersFromPaths(allLocalFiles);

  async function listWithRetry(dirId: string | null) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await runner.throttle();
        return await listDirectory(dirId);
      } catch (err) {
        const msg = String(err);
        if ((msg.includes('429') || msg.includes('503')) && attempt === 0) {
          const match = msg.match(/retry_after_seconds["']?\s*:\s*(\d+)/);
          const waitSec = match ? parseInt(match[1], 10) : 3;
          console.log(`%c[cfms:sync] Rate limited (list), retrying in ${waitSec}s…`, 'color:#ffb74d');
          await new Promise(r => setTimeout(r, waitSec * 1000 + 500));
          continue;
        }
        throw err;
      }
    }
    throw new Error('listDirectory failed after retries');
  }

  async function walk(dirId: string | null, pathParts: string[]) {
    const dirPath = pathParts.map(sanitizeDownloadPathSegment).filter(Boolean).join('/');
    if (isPathHeld(dirPath, heldFolders)) return;

    let resp: { folders: ServerDirectoryEntry[]; documents: ServerDocumentEntry[] };
    try {
      resp = await listWithRetry(dirId);
    } catch (err) {
      // Never delete anything under a directory we could not list — otherwise
      // a transient failure would make the deletion step treat its files as gone.
      const dirPath = makeDownloadPath(pathParts);
      failedDirs.add(dirPath);
      // A folder that exists on the server but is inaccessible (permission
      // denied) is mirrored locally with a marker so the local tree reflects
      // the server instead of silently dropping it.
      // Again, only a refusal aimed at this folder counts: an envelope-level
      // rejection would otherwise litter the tree with stand-ins for the whole
      // library.
      if (isDocumentAccessDenied(err) && dirPath !== 'download') {
        await ensureDownloadFolderPlaceholder(dirPath, DENIED_FOLDER_MARKER_FILENAME);
        serverPaths.add(`${dirPath}/${DENIED_FOLDER_MARKER_FILENAME}`);
        console.warn(`%c[cfms:sync] Access denied — placeholder created: ${dirPath}`, 'color:#ef9a9a');
      } else {
        console.warn(`%c[cfms:sync] Skipping unreachable directory (files preserved): ${dirPath || '/'}`, 'color:#ffb74d');
      }
      return;
    }
    // Record that this directory was successfully enumerated, so the deletion
    // step only removes files whose parent directory we actually inspected.
    walkedDirs.add(makeDownloadPath(pathParts));
    if (
      pathParts.length > 0
      && resp.folders.length === 0
      && resp.documents.length === 0
    ) {
      const dirPath = makeDownloadPath(pathParts);
      await ensureDownloadFolderPlaceholder(dirPath, EMPTY_FOLDER_MARKER_FILENAME);
      serverPaths.add(`${dirPath}/${EMPTY_FOLDER_MARKER_FILENAME}`);
    }

    let states: LocalDocumentState[];
    try {
      states = await readLocalDocumentStates(resp.documents, pathParts);
    } catch {
      // A failing hash pass is treated as "nothing is local yet", so the sync
      // re-fetches instead of silently skipping files it could not verify.
      states = assumeNothingIsLocal(resp.documents, pathParts);
    }

    for (const state of states) {
      serverPaths.add(state.path);
      if (isPathHeld(state.path, heldFolders)) continue;
      // Outdated means "the server could not prove the local copy is current" —
      // including documents the server reports no hash for.
      if (state.isCurrent) {
        plan.skipped++;
        continue;
      }
      plan.downloads.push({
        docId: state.doc.id,
        path: state.path,
        existsLocally: state.existsLocally,
        serverHash: state.doc.sha256,
      });
    }

    for (const f of resp.folders) {
      await walk(f.id, [...pathParts, f.name]);
    }
  }

  /**
   * Decide whether a local file must be preserved because its disappearance
   * from the server cannot be confirmed. Walks the ancestor chain upward:
   *  - any ancestor that failed to list (rate limit, access denied) → preserve;
   *  - no successfully listed ancestor at all (root list failed) → preserve;
   *  - otherwise the file's parent was listed directly (normal case) or is
   *    absent from a listed parent — i.e. its folder was deleted server-side,
   *    so the file becomes a deletion candidate.
   * Empty directories are pruned after their files are deleted or moved.
   */
  function shouldPreserveLocalFile(parentDir: string): boolean {
    let dir = parentDir;
    while (true) {
      if (failedDirs.has(dir)) return true;
      if (walkedDirs.has(dir)) return false;
      if (dir === 'download') return true; // root was never listed
      dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : 'download';
    }
  }

  await walk(null, []);

  // --- Local files the server no longer has ---
  const deleteCandidates: string[] = [];
  for (const localPath of allLocalFiles) {
    // Never treat git metadata as a syncable file, even if an older or
    // external listing surfaces it — deleting from .git destroys the repo,
    // and .gitignore keeps large downloads out of the repo.
    if (localPath === '.git' || localPath.startsWith('.git/') || localPath === '.gitignore') continue;
    if (isPathHeld(localPath, heldFolders)) continue;
    // A snapshot this engine wrote when it replaced a locally modified file is
    // user data, not a stray. The server will never list it, so without this
    // rule the very next full sync deletes the backup it just made — silently,
    // whenever git tracking skips the delete confirmation.
    if (isSyncBackupPath(localPath)) continue;
    if (serverPaths.has(localPath)) continue;
    const parentDir = localPath.includes('/')
      ? localPath.slice(0, localPath.lastIndexOf('/'))
      : 'download';
    if (shouldPreserveLocalFile(parentDir)) continue;
    if (
      localPath.endsWith(`/${DENIED_FOLDER_MARKER_FILENAME}`)
      && walkedDirs.has(parentDir)
    ) {
      const folderPath = parentDir;
      const marker = `* folder permission restored: ${folderPath}`;
      if (!pendingFolderHistoryMarkers.includes(marker)) {
        pendingFolderHistoryMarkers = [...pendingFolderHistoryMarkers, marker];
      }
    }
    deleteCandidates.push(localPath);
  }
  plan.folderHistoryMarkers = [...pendingFolderHistoryMarkers];

  // Compute SHA-256 of deletion candidates so we can detect server-side moves
  // (same content at a different path) and avoid delete + re-download.
  let deleteHashes: Record<string, string> = {};
  if (deleteCandidates.length > 0) {
    try {
      deleteHashes = await computeLocalSha256(deleteCandidates);
    } catch { /* ignore */ }
  }

  // Match deletion candidates against brand-new server files by content hash.
  const newDownloads = plan.downloads.filter(d => !d.existsLocally);
  for (const candidate of deleteCandidates) {
    const hash = deleteHashes[candidate];
    if (hash) {
      const idx = newDownloads.findIndex(d => d.serverHash != null && d.serverHash === hash);
      if (idx >= 0) {
        const download = newDownloads.splice(idx, 1)[0];
        plan.moves.push({ from: candidate, to: download.path, download });
        continue;
      }
    }
    plan.deletions.push(candidate);
  }

  return plan;
}

// ---------------------------------------------------------------------------
// Execution — the one entry point
// ---------------------------------------------------------------------------

export interface SyncOptions {
  /**
   * Cached results from the last update check. When given, exactly those
   * documents are fetched and the server tree is **not** walked again;
   * deletions and renames are skipped because deciding them needs the complete
   * tree.
   */
  queue?: readonly QueuedDownload[];
  /** Ask for confirmation before deleting stale local files. Default true. */
  confirmDeletes?: boolean;
  /** Whether the download root is versioned with git. Overrides the stored setting. */
  gitTracking?: boolean;
  /** Deletions staged by a completed recursive update check. */
  stagedDeletions?: readonly string[];
  /**
   * How to handle files whose server revision differs from the local copy.
   * Automatic downloads pass the stored setting; manual syncs omit it and are
   * prompted once instead.
   */
  overwriteStrategy?: SyncOverwriteStrategy;
  /**
   * Per-document decisions, taking precedence over `overwriteStrategy`.
   *
   * This is what the conflict dialog fills in when the user gives individual
   * files different answers; anything absent falls back to the single strategy.
   */
  strategies?: ReadonlyMap<string, SyncOverwriteStrategy>;
  /**
   * Resolve the conflicts a manual run found, returning a strategy per document
   * or `null` to abort.
   *
   * The engine stays free of UI: the caller decides how the question is asked,
   * and the built-in prompt is only the default.
   */
  resolveConflicts?: (conflicts: readonly ConflictItem[]) => Promise<ReadonlyMap<string, SyncOverwriteStrategy> | null>;
  /** Called with a status message when the summary is ready. */
  /**
   * Progress and outcome messages. `level` is part of the message rather than
   * something the caller infers from the text: only the sync knows whether a
   * run went through cleanly, and every page has to show the same words in the
   * same colour.
   */
  onStatus?: (message: string, level: 'success' | 'warning') => void;
  /** Called with an error message on failure. */
  onError?: (message: string) => void;
  /** Called when downloaded-file indicators should be refreshed. */
  onRefresh?: () => Promise<void> | void;
}

/** A local file the run would replace, as the conflict dialog needs to show it. */
export interface ConflictItem {
  docId: string;
  /** Download-root-relative path, which is also the display path. */
  path: string;
}

export interface SyncAllResult {
  queued: number;
  updated: number;
  deleted: number;
  moved: number;
  skipped: number;
  /** Documents the server refused to hand over; nothing was written. */
  denied: number;
  changed: boolean;
  /** The run did not finish, either because it was cancelled or failed. */
  cancelled: boolean;
  failed: boolean;
}

/**
 * Mirror an inaccessible document as the same-named placeholder the local tree
 * shows in its place, and say whether the stand-in had to be created — the
 * caller reports that as a write, and a stand-in that was already there is not
 * one.
 */
async function ensurePlaceholder(path: string): Promise<boolean> {
  return ensureDownloadPlaceholder(path);
}

/**
 * Fetch everything the current plan says is missing or outdated.
 *
 * Omit `queue` to reconcile against the whole server tree (deletions and
 * renames included); pass the cached check results to apply just those.
 */
export async function syncFiles(options: SyncOptions = {}): Promise<SyncAllResult> {
  const { queue, onStatus, onError, onRefresh } = options;
  const confirmDeletes = options.confirmDeletes ?? true;

  // Nothing queued → nothing to do, and no backend call at all. Documents the
  // server refuses are not retried here: the check that builds the plan asks
  // the server which of them are readable now, so a restored permission turns
  // into an ordinary queued update rather than a blind download attempt.
  if (
    queue
    && queue.length === 0
    && (options.stagedDeletions?.length ?? 0) === 0
    && pendingFolderHistoryMarkers.length === 0
  ) return emptyResult();
  if (!syncAllCoordinator.acquire()) return emptyResult();

  const runner = createDownloadRunner();
  const backupSuffix = backupSuffixFor();
  const startTime = performance.now();

  let queued = 0;
  let updated = 0;
  let deleted = 0;
  let moved = 0;
  let skipped = 0;
  let denied = 0;
  const downloadTaskIds = new Set<string>();

  try {
    const hasGit = await resolveGitTracking(options.gitTracking);

    // The configured strategy always applies; only when none is set does the run
    // ask once (or fall back to keeping a backup). Git tracking no longer forces
    // an overwrite — it only records whatever happened in a commit.
    let strategy: SyncOverwriteStrategy | null = options.overwriteStrategy ?? null;

    console.log(`%c[cfms:sync] ${queue ? 'Applying cached update check' : 'Full recursive sync'} starting (throttled: %d per %ds)…`, 'color:#4fc3f7', DOWNLOAD_BATCH_SIZE, DOWNLOAD_BATCH_DELAY_MS / 1000);

    const pendingMarkersAtStart = pendingFolderHistoryMarkers.length;
    const plan = queue
      ? await planQueuedSync(queue, options.stagedDeletions)
      : await planServerSync(runner);
    plan.folderMarkersCreated = pendingFolderHistoryMarkers.length - pendingMarkersAtStart;
    plan.folderHistoryMarkers = [...pendingFolderHistoryMarkers];
    skipped += plan.skipped;

    // Manual syncs (no preset strategy) ask for the files they would replace.
    // Cancelling aborts the run: nothing is written and the caller keeps its
    // queue, so the same check can still be applied later.
    const conflicting = plan.downloads.filter(d => d.existsLocally);
    let perDocument = options.strategies ?? null;
    if (strategy === null && perDocument === null) {
      if (conflicting.length === 0) {
        strategy = 'backup_rename';
      } else {
        const resolve = options.resolveConflicts ?? resolveConflictStrategies;
        perDocument = await resolve(conflicting.map(d => ({ docId: d.docId, path: d.path })));
        if (perDocument === null) return { ...emptyResult(), cancelled: true };
        // A run that resolved per file still needs an answer for the files that
        // need no decision — "keep the old copy" is exactly what they want.
        strategy = 'backup_rename';
      }
    }

    /** The decision that applies to one planned download. */
    const decisionFor = (d: PlannedDownload): SyncOverwriteStrategy =>
      perDocument?.get(d.docId) ?? strategy ?? 'backup_rename';

    // "Skip" leaves existing local copies alone and only fills in what is
    // missing.
    const outstanding = plan.downloads.filter(
      d => decisionFor(d) !== 'skip' || !d.existsLocally,
    );
    skipped += plan.downloads.length - outstanding.length;

    const directoriesToPrune = new Set<string>();
    const addDirectoryAncestors = (localPath: string) => {
      const parts = localPath.split('/');
      parts.pop();
      while (parts.length > 0) {
        directoriesToPrune.add(parts.join('/'));
        parts.pop();
      }
    };

    // Execute moves first (non-destructive, no confirmation needed).
    for (const move of plan.moves) {
      const downloadIndex = outstanding.findIndex(
        download => download.docId === move.download.docId && download.path === move.download.path,
      );
      if (downloadIndex >= 0) outstanding.splice(downloadIndex, 1);
      try {
        if (await moveDownloadFile(move.from, move.to)) {
          moved++;
          addDirectoryAncestors(move.from);
          console.log(`%c[cfms:sync] Moved: ${move.from} → ${move.to}`, 'color:#4fc3f7');
          continue;
        }
      } catch { /* fall through: delete + download instead */ }
      // Source file vanished — fall back to delete + download.
      plan.deletions.push(move.from);
      outstanding.push(move.download);
    }

    // Confirm and execute deletions.
    if (plan.deletions.length > 0) {
      const fileList = plan.deletions.slice(0, 8).join('\n')
        + (plan.deletions.length > 8 ? `\n… +${plan.deletions.length - 8} more` : '');
      // With git tracking, deletions are recorded in the sync commit, so they
      // apply directly without an extra confirmation prompt.
      let confirmed = !confirmDeletes || hasGit;
      if (confirmDeletes && !hasGit) {
        confirmed = await dialogStore.confirm({
          title: get(t)('files.syncDeleteTitle'),
          message: `${get(t)('files.syncDeleteMessage', { values: { count: plan.deletions.length } })}\n\n${fileList}`,
          confirmLabel: get(t)('common.delete'),
          cancelLabel: get(t)('common.cancel'),
          danger: true,
        });
      }
      if (confirmed) {
        for (const localPath of plan.deletions) {
          try {
            if (await deleteDownloadFile(localPath)) {
              deleted++;
              addDirectoryAncestors(localPath);
              console.log(`%c[cfms:sync] Removed: ${localPath}`, 'color:#ef9a9a');
            }
          } catch { /* ignore */ }
        }
      }
    }
    for (const directory of [...directoriesToPrune].sort(
      (a, b) => b.split('/').length - a.split('/').length,
    )) {
      try {
        await deleteDownloadDirectoryIfEmpty(directory);
      } catch (err) {
        console.warn(`%c[cfms:sync] Could not remove empty directory ${directory}:`, 'color:#ffb74d', err);
      }
    }

    // Execute downloads.
    for (const d of outstanding) {
      try {
        if (decisionFor(d) === 'backup_rename' && d.existsLocally) {
          // Keep the outdated copy under a timestamped name before replacing it.
          // `getDocument` always truncates and rewrites the target, so moving the
          // old copy aside *is* the overwrite policy — there is no flag to send.
          const backupPath = `${d.path}${backupSuffix}`;
          try {
            if (await moveDownloadFile(d.path, backupPath)) {
              console.log(`%c[cfms:sync] Backup: ${d.path} → ${backupPath}`, 'color:#ffb74d');
            }
          } catch { /* rename failed — fall through and overwrite */ }
        }
        const queuedDownload = await runner.download(d.docId, d.path);
        if (queuedDownload?.task_id) downloadTaskIds.add(queuedDownload.task_id);
        // The bytes are on their way, so whatever stood in for them before is
        // gone: forget the denial or the next check would keep ignoring it.
        deniedDocuments.clear(d.docId);
        if (d.existsLocally) updated++; else queued++;
      } catch (err) {
        // A document that exists on the server but cannot be downloaded
        // (permission denied) is mirrored locally as a same-named empty
        // placeholder file instead of being silently skipped. Recording it is
        // what stops this same failure from being offered as an update forever.
        //
        // Only a refusal aimed at *this document* qualifies: a rate limit, a
        // dropped session or a banned subnet fails every request alike, and
        // mirroring those would fill the download root with stand-ins for files
        // that are perfectly reachable.
        if (isDocumentAccessDenied(err)) {
          const created = await ensurePlaceholder(d.path);
          deniedDocuments.mark({ docId: d.docId, path: d.path });
          denied++;
          console.warn(
            `%c[cfms:sync] Access denied — placeholder ${created ? 'created' : 'kept'}: ${d.path}`,
            'color:#ef9a9a',
          );
        } else {
          console.warn(`%c[cfms:sync] Failed to fetch ${d.path}:`, 'color:#f44336', err);
        }
      }
    }

    const elapsed = ((performance.now() - startTime) / 1000).toFixed(1);
    const counters: string[] = [];
    if (queued > 0) counters.push(`${queued} downloaded`);
    if (updated > 0) counters.push(`${updated} updated`);
    if (deleted > 0) counters.push(`${deleted} deleted`);
    if (moved > 0) counters.push(`${moved} moved`);
    if (plan.folderMarkersCreated > 0) counters.push(`${plan.folderMarkersCreated} folder markers`);
    if (skipped > 0) counters.push(`${skipped} skipped`);
    if (denied > 0) counters.push(`${denied} denied`);
    console.log(`%c[cfms:sync] Done in ${elapsed}s: ${counters.join(', ') || 'nothing to do'}`, 'color:#4caf50');

    const changed = queued + updated + deleted + moved
      + (hasGit ? plan.folderHistoryMarkers.length : plan.folderMarkersCreated) > 0;
    if (changed) {
      if (queued + updated + moved + deleted > 0) {
        onStatus?.(get(t)('files.syncCompleted', { values: { downloaded: queued, updated, moved, deleted } }), 'success');
      } else {
        onStatus?.(
          get(t)('files.syncFoldersMirrored', {
            values: { count: plan.folderHistoryMarkers.length },
          }),
          'success',
        );
      }
    } else if (denied > 0) {
      // Saying "everything is up to date" while a document was refused would be
      // a lie the user cannot act on; name the reason instead.
      onStatus?.(get(t)('files.syncAllDenied', { values: { count: denied } }), 'warning');
    } else {
      onStatus?.(get(t)('files.syncAllUpToDate'), 'success');
    }
    // `getDocument` resolves before the bytes land on disk, so the download
    // indicators must wait for the queue to drain — otherwise every freshly
    // fetched file is briefly reported as "not downloaded locally".
    if (changed) await waitForActiveDownloads(downloadTaskIds);
    await onRefresh?.();

    // --- Git version tracking (only when the user keeps a repo in the download root) ---
    if (changed && hasGit) {
      const msgParts: string[] = [];
      if (queued > 0) msgParts.push(`+${queued}`);
      if (updated > 0) msgParts.push(`~${updated}`);
      if (deleted > 0) msgParts.push(`-${deleted}`);
      if (moved > 0) msgParts.push(`→${moved}`);
      if (plan.folderHistoryMarkers.length > 0) {
        msgParts.push(`*${plan.folderHistoryMarkers.length}`);
      }
      if ((await commitSyncSnapshot(msgParts.join('\n'))) !== null) {
        pendingFolderHistoryMarkers = [];
      }
    }

    return { queued, updated, deleted, moved, skipped, denied, changed, cancelled: false, failed: false };
  } catch (err) {
    const message = String(err);
    onError?.(message);
    notificationStore.error(message, 5000);
    return { ...emptyResult(), failed: true };
  } finally {
    syncAllCoordinator.release();
  }
}

function emptyResult(): SyncAllResult {
  return {
    queued: 0,
    updated: 0,
    deleted: 0,
    moved: 0,
    skipped: 0,
    denied: 0,
    changed: false,
    cancelled: false,
    failed: false,
  };
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss` (local timezone). */
function localTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Filename-safe timestamp (`YYYYMMDD-HHmmss`) for pre-update backup copies. */
function backupTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Suffix for the snapshot written before a locally modified file is replaced.
 *
 * `<name>+<timestamp>.bak` keeps every run's snapshot separate, and the `.bak`
 * extension is what the download-root `.gitignore` excludes so backups never
 * enter the version history.
 */
function backupSuffixFor(): string {
  return `+${backupTimestamp()}.bak`;
}

/** Wait until every newly queued task and all active downloads have settled. */
export function waitForActiveDownloads(
  taskIds: ReadonlySet<string> = new Set(),
  maxWaitMs = 300_000,
): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      try {
        const active = downloadStore.activeTasks.length;
        const pendingTaskIds: string[] = [];
        for (const taskId of taskIds) {
          const task = downloadStore.tasks.get(taskId);
          if (!task || task.status === 'pending' || task.status === 'scheduled'
            || task.status === 'downloading' || task.status === 'decrypting'
            || task.status === 'verifying') {
            pendingTaskIds.push(taskId);
            continue;
          }
          if (task.status !== 'completed') {
            throw new Error(
              `Download task ${taskId} ended with status "${task.status}"${task.error ? `: ${task.error}` : ''}`,
            );
          }
        }
        if (active === 0 && pendingTaskIds.length === 0) {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for ${pendingTaskIds.length} queued download task(s) and ${active} active download(s) to finish`,
          );
        }
        setTimeout(check, 250);
      } catch (err) {
        reject(err);
      }
    };
    check();
  });
}
