// One project scan as a child process: `node scanProcess.js <project-root>` (dev runs it
// through tsx; see scanRunner.ts). The scan's CPU (reading and counting every source file) must
// stay off the server's event loop: a scan of a big folder blocked it for seconds at a time,
// which lagged every keystroke and terminal stream in the app (measured: /api/health 2.7-3.8s
// while a scan ran). Prints exactly one JSON line on stdout and exits.

import { scanCode } from './codeScan.js';
import { scanDisk } from './diskScan.js';
import { scanGit } from './git.js';

const root = process.argv[2];
if (!root) {
  process.stderr.write('usage: node scanProcess.js <project-root>\n');
  process.exitCode = 2;
} else {
  try {
    const [code, disk, git] = await Promise.all([
      scanCode(root, process.argv[3]),
      scanDisk(root),
      scanGit(root),
    ]);
    // A single write drains before exit (exitCode, not exit, so the pipe is not cut mid-line).
    process.stdout.write(JSON.stringify({ ok: true, code, disk, git }) + '\n');
    process.exitCode = 0;
  } catch (error) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: String((error as Error).message ?? error) }) + '\n',
    );
    process.exitCode = 1;
  }
}
