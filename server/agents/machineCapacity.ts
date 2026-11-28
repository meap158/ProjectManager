import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CpuBudget, MachineCapacity } from '../../shared/types.js';

async function diskCapacity(directory: string): Promise<MachineCapacity | null> {
  try {
    const { blocks, bfree, bavail, bsize } = await statfs(directory);
    const free = Math.max(0, bavail);
    const totalBytes = (Math.max(0, blocks - bfree) + free) * bsize;
    return totalBytes > 0 ? { totalBytes, freeBytes: free * bsize } : null;
  } catch {
    return null;
  }
}

export async function readMachineCapacity(
  dataDir: string,
): Promise<NonNullable<CpuBudget['machine']>> {
  const temp = os.tmpdir();
  const dataRoot = path.parse(path.resolve(dataDir)).root;
  const tempRoot = path.parse(path.resolve(temp)).root;
  const separate =
    process.platform === 'win32' && dataRoot.toLowerCase() !== tempRoot.toLowerCase();
  const disks = [{ label: 'ProjectManager data drive', directory: dataDir }];
  if (separate) disks.push({ label: 'Temporary files drive', directory: temp });
  return {
    memory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    disks: await Promise.all(
      disks.map(async ({ label, directory }) => ({
        label,
        capacity: await diskCapacity(directory),
      })),
    ),
  };
}
