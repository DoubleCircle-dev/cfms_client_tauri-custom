import { expect, it, vi } from 'vitest';
import { getDocument } from './files';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

it('preserves the distinction between document names and relative download paths', async () => {
  await getDocument('single', '回响/index.png');
  expect(invoke).toHaveBeenLastCalledWith('get_document', expect.objectContaining({
    documentId: 'single',
    filename: '回响/index.png',
    relativePath: false,
  }));

  await getDocument('sync', '回响/index.png', undefined, true);
  expect(invoke).toHaveBeenLastCalledWith('get_document', expect.objectContaining({
    documentId: 'sync',
    filename: '回响/index.png',
    relativePath: true,
  }));
});
