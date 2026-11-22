import { lstat, readdir } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { folderSnapshot, FOLDER_WALK_BATCH } from './folderSnapshot.js';

vi.mock('node:fs/promises', () => ({ lstat: vi.fn(), readdir: vi.fn() }));

it('continues a large listing without rereading its first window', async () => {
  const count = FOLDER_WALK_BATCH + 1;
  vi.mocked(readdir).mockResolvedValue(
    Array.from({ length: count }, (_, index) => ({
      name: `file-${index}.${index === count - 1 ? 'png' : 'txt'}`,
      isFile: () => true,
    })) as Awaited<ReturnType<typeof readdir>>,
  );
  const stamp = new Date();
  vi.mocked(lstat).mockResolvedValue({
    isSymbolicLink: () => false,
    isDirectory: () => false,
    size: 1,
    mtime: stamp,
    birthtime: stamp,
    birthtimeMs: stamp.valueOf(),
  } as Awaited<ReturnType<typeof lstat>>);

  const images = (name: string) => name.endsWith('.png');
  const first = await folderSnapshot('/project', '/project', true, 0, false, 'image', images);
  expect(first).toMatchObject({ scanned: FOLDER_WALK_BATCH, complete: false });
  const last = await folderSnapshot(
    '/project',
    '/project',
    true,
    FOLDER_WALK_BATCH,
    false,
    'image',
    images,
  );
  expect(last).toMatchObject({ scanned: count, complete: true });
  expect(last.entries.at(-1)?.item.name).toBe(`file-${count - 1}.png`);
  expect(first.entries).toHaveLength(0);
  expect(readdir).toHaveBeenCalledTimes(1);
  expect(lstat).toHaveBeenCalledTimes(1);
});
