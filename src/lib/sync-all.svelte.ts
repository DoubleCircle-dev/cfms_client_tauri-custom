// CFMS Client — File update helpers.
//
// The native file_auto_check service owns the check -> compare -> apply
// pipeline. The Webview still needs the same local-file reasoning for opening
// and displaying files: download path derivation, the server-versus-local
// comparison, and the conflict dialog. Keep those rules here, in one place.

import { get } from 'svelte/store';
import { _ as t } from 'svelte-i18n';
import {
  computeLocalSha256,
  listDirectory,
} from '#lib/api/files.ts';
import type { SyncOverwriteStrategy } from '#lib/api/settings.ts';
import type { ServerDocumentEntry } from '#lib/api/types.ts';
import { dialogStore } from '#lib/shared/ui/dialogs.svelte.ts';

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/;

/**
 * Mirror of the backend's `download_paths::sanitize_name`.
 *
 * The checker and the file writer must derive the same final path, including
 * the Windows-specific rules (reserved names, trailing dots/spaces and control
 * characters). Keep this in lockstep with the Rust implementation.
 */
export function sanitizeDownloadPathSegment(part: string) {
  const cleaned = part
    .replace(/[\\/:*?"<>|]|\p{Cc}/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .replace(/[. ]+$/g, '');
  if (!cleaned) return 'download';
  const stem = cleaned.split('.')[0].toUpperCase();
  return WINDOWS_RESERVED_NAME.test(stem) ? `_${cleaned}` : cleaned;
}

export function makeDownloadPath(parts: string[]) {
  const safeParts = parts.map(sanitizeDownloadPathSegment);
  return safeParts.length > 0 ? safeParts.join('/') : 'download';
}

// ---------------------------------------------------------------------------
// Server-vs-local comparison
//
// This block is the Webview's side of the single comparison rule the native
// checker also implements. Keep the digest rules identical on both sides.
// ---------------------------------------------------------------------------

/** SHA-256 of the empty byte string — the digest every zero byte file has. */
export const EMPTY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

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
// Conflict resolution and Git finalisation for the interactive apply
// ---------------------------------------------------------------------------

/** A local file the run would replace, as the conflict dialog needs to show it. */
export interface ConflictItem {
  docId: string;
  /** Download-root-relative path, which is also the display path. */
  path: string;
}

/**
 * Ask how to handle the files a manual update would replace.
 *
 * Resolves to one answer per document, or `null` when the user backs out — which
 * callers treat as "abort the whole run" rather than "pick a default", because a
 * cancelled confirm must leave the download root and the caller's queue exactly
 * as they were.
 */
export async function resolveConflictStrategies(
  conflicts: readonly ConflictItem[],
): Promise<ReadonlyMap<string, SyncOverwriteStrategy> | null> {
  return await dialogStore.resolveConflicts<SyncOverwriteStrategy>({
    title: get(t)('files.syncOverwriteTitle'),
    message: get(t)('files.syncOverwriteMessage', { values: { count: conflicts.length } }),
    items: conflicts.map((item) => ({ id: item.docId, label: item.path })),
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
}
