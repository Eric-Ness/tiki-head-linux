// Runs this repository's shell scripts without touching the computer: a copy of
// the script, with /usr, /etc, /var, /opt and /tmp moved into a temporary
// folder, and stand-ins for every command that would change or reach anything.
// A stand-in notes how it was called; one a test did not give fails.
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const repoText = (file) => readFileSync(join(REPO, file), 'utf8').replace(/\r\n/g, '\n');
export const posix = process.platform !== 'win32';
const NEVER_REAL = ['apt-get', 'aws', 'curl', 'dpkg-query', 'gdalinfo', 'getent', 'gh', 'kwriteconfig6', 'maltego', 'nohup', 'ogr2ogr',
  'ogrinfo', 'pkexec', 'psql', 'qgis', 'runuser', 'sleep', 'sudo', 'systemctl', 'xdg-open', 'xdg-user-dir', 'zenity'];

export function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'distro-test-')).replace(/\\/g, '/');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const at = (path) => root + path;
  const box = {
    root,
    at,
    /** Writes a file; the path is the one the script knows. */
    write(path, text = '', mode) {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), text);
      if (mode) chmodSync(at(path), mode);
    },
    read: (path) => readFileSync(at(path), 'utf8').replace(/\r\n/g, '\n'),
    has: (path) => existsSync(at(path)),
    copy: (from, path) => { mkdirSync(dirname(at(path)), { recursive: true }); cpSync(join(REPO, from), at(path)); },
    /** A command: notes its arguments, then does `body` (sh). */
    command(path, body = '') {
      box.write(path, `#!/bin/sh\nprintf '%s\\n' "${path.split('/').pop()}\${*:+ }$*" >>"${root}/calls"\n${body}\n`, 0o755);
    },
    stub: (name, body) => box.command(`/bin/${name}`, body),
    drop: (name) => rmSync(at(`/bin/${name}`)),
    /** What was called, in order; only one command's calls with a name. */
    calls(name) {
      const all = existsSync(at('/calls')) ? box.read('/calls').trimEnd().split('\n') : [];
      return name ? all.filter((c) => c === name || c.startsWith(`${name} `)) : all;
    },
    /** Paths as the script has them, not as the test moved them. */
    plain: (text) => text.replace(/[^\s=]*\/distro-test-\w+/g, ''),
    /** Runs a script of the repository. `text` and `before` are for one inside another file (a workflow's step). */
    run(file, args = [], { env = {}, cwd = root, text = repoText(file), before = 0, options = [] } = {}) {
      box.write('/script', text.replace(/(?<![\w.}])\/(usr|etc|var|opt|tmp)\/(?=\w)/g, `${root}/$1/`));
      const { SHCOV } = process.env; // measuring coverage: bash notes the lines it runs
      const result = spawnSync(SHCOV || options.length ? 'bash' : 'sh', [...options, at('/script'), ...args], {
        cwd, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, HOME: at('/home'), PATH: at('/bin') + delimiter + process.env.PATH, ...env, ...(SHCOV && { BASH_ENV: SHCOV, SHCOV_FILE: `${file}:${before}` }) },
      });
      return { code: result.status, out: result.stdout.replace(/\r\n/g, '\n'), err: result.stderr.replace(/\r\n/g, '\n') };
    },
  };
  mkdirSync(at('/home'));
  for (const name of NEVER_REAL) box.stub(name, `echo "${name}: not expected in this test" >&2; exit 99`);
  box.drop('maltego');
  return box;
}
