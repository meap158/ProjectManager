import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Another project's cleanup killed every node.exe whose command line contained "launch.mjs",
// taking this launcher and the server down about every 20 minutes (PM-332 again, 2026-12-16).
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

describe('launcher entry', () => {
  it('starts through run-app.mjs, so no start command carries the launcher file name', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> })
      .scripts;
    for (const name of ['launch', 'dev', 'start'])
      expect(scripts[name], name).toMatch(/scripts\/run-app\.mjs/);
    const commands = [
      ...Object.values(scripts),
      ...read('launch.bat')
        .split('\n')
        .filter((line) => /^node /.test(line)),
      ...read('launch.ps1')
        .split('\n')
        .filter((line) => /^\s*node /.test(line)),
      ...read('launch.sh')
        .split('\n')
        .filter((line) => /node /.test(line) && !/^#/.test(line)),
    ];
    for (const command of commands) expect(command).not.toContain('launch.mjs');
  });

  it('only loads the launcher', () => {
    expect(read('scripts/run-app.mjs')).toMatch(/^import '\.\/launch\.mjs';$/m);
  });
});
