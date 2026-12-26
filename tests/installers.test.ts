import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, copyFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { INSTALLER_HASHES } from '../src/lib/release';

const execFileAsync = promisify(execFile);

const root = resolve(import.meta.dirname, '..');
const certSource = resolve(root, 'public/downloads/certificates');
const windowsBash = 'C:/Program Files/Git/bin/bash.exe';
const bash = process.platform === 'win32' ? windowsBash : '/usr/bin/bash';

function corruptedCertSource(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rusinternet-tamper-'));
  for (const name of readdirSync(certSource)) {
    copyFileSync(join(certSource, name), join(dir, name));
  }
  const victim = join(dir, 'russian_trusted_root_ca.cer');
  const bytes = readFileSync(victim);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(victim, bytes);
  return dir;
}

describe('platform installers', () => {
  it.each([
    ['windows', 'public/downloads/install-windows.cmd'],
    ['macos', 'public/downloads/install-macos.sh'],
    ['linux', 'public/downloads/install-linux.sh'],
    ['iosProfile', 'public/downloads/profile/russiantrusted.mobileconfig']
  ] as const)('publishes the current %s SHA-256', (name, path) => {
    const actual = createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex').toUpperCase();
    expect(actual).toBe(INSTALLER_HASHES[name]);
  });

  it.skipIf(process.platform !== 'win32')('validates all certificates in Windows dry-run mode', () => {
    const output = execFileSync(
      'cmd.exe',
      ['/d', '/s', '/c', 'public\\downloads\\install-windows.cmd --dry-run'],
      {
        cwd: root,
        env: { ...process.env, RUSINTERNET_CERT_SOURCE: certSource },
        encoding: 'utf8'
      }
    );

    expect(output).toContain('CERTIFICATES_VERIFIED=5');
  }, 15_000);

  it.skipIf(!existsSync(bash))(
    'validates all certificates in Linux dry-run mode',
    () => {
      const output = execFileSync(
        bash,
        ['public/downloads/install-linux.sh', '--dry-run'],
        {
          cwd: root,
          env: { ...process.env, RUSINTERNET_CERT_SOURCE: certSource.replaceAll('\\', '/') },
          encoding: 'utf8'
        }
      );

      expect(output).toContain('CERTIFICATES_VERIFIED=5');
      expect(output).toContain('ROOT_CERTIFICATES_CONVERTED=2');
    },
    15_000
  );

  it.skipIf(!existsSync(bash))(
    'validates all certificates in macOS dry-run mode',
    () => {
      const output = execFileSync(
        bash,
        ['public/downloads/install-macos.sh', '--dry-run'],
        {
          cwd: root,
          env: { ...process.env, RUSINTERNET_CERT_SOURCE: certSource.replaceAll('\\', '/') },
          encoding: 'utf8'
        }
      );

      expect(output).toContain('CERTIFICATES_VERIFIED=5');
    },
    15_000
  );

  it.skipIf(!existsSync(bash))(
    'aborts before verification when a certificate is tampered with',
    () => {
      const tampered = corruptedCertSource();
      let status = 0;
      let stdout = '';
      try {
        stdout = execFileSync(bash, ['public/downloads/install-linux.sh', '--dry-run'], {
          cwd: root,
          env: { ...process.env, RUSINTERNET_CERT_SOURCE: tampered.replaceAll('\\', '/') },
          encoding: 'utf8'
        });
      } catch (error) {
        const failure = error as { status?: number; stdout?: string };
        status = failure.status ?? 1;
        stdout = failure.stdout ?? '';
      }

      expect(status).not.toBe(0);
      expect(stdout).not.toContain('CERTIFICATES_VERIFIED=5');
    },
    15_000
  );

  it('emits an explicit error when the downloaded installer fails verification', async () => {
    const { getInstallAction } = await import('../src/lib/platform');
    const command = getInstallAction('linux', 'ru', {
      macos: 'A'.repeat(64),
      linux: 'B'.repeat(64)
    });
    if (command.kind !== 'command') throw new Error('expected a command action');
    expect(command.command).toContain('Установка прервана');
    expect(command.command).toContain("--proto '=https'");
    expect(command.command).toContain('--retry 3 --retry-delay 1');
  });

  it('uses explicit Windows system utility paths after elevation', () => {
    const source = readFileSync(resolve(root, 'public/downloads/install-windows.cmd'), 'utf8');
    expect(source).toContain('%SystemRoot%\\System32\\certutil.exe');
    expect(source).toContain('%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(source).not.toMatch(/^certutil\.exe/m);
    expect(source).not.toMatch(/^powershell\.exe/m);
  });

  it('embeds all certificates offline without extra HTTPS downloads during install', () => {
    const win = readFileSync(resolve(root, 'public/downloads/install-windows.cmd'), 'utf8');
    const mac = readFileSync(resolve(root, 'public/downloads/install-macos.sh'), 'utf8');
    const linux = readFileSync(resolve(root, 'public/downloads/install-linux.sh'), 'utf8');

    for (const source of [win, mac, linux]) {
      expect(source).not.toContain('https://rusinternet.com/downloads/certificates');
    }
    expect(win).not.toContain('Net.WebClient');
    expect(win).not.toContain('Invoke-WebRequest');
    expect(mac).not.toMatch(/\bcurl\b/);
    expect(linux).not.toMatch(/\bcurl\b/);
  });

  it.skipIf(process.platform !== 'win32')('validates embedded certificates offline on Windows (including spaces/parens in path)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rusinternet (1) '));
    try {
      const scriptCopy = join(dir, 'install-windows (1).cmd');
      copyFileSync(resolve(root, 'public/downloads/install-windows.cmd'), scriptCopy);
      const env = { ...process.env };
      delete env.RUSINTERNET_CERT_SOURCE;
      const result = spawnSync(
        'cmd.exe',
        ['/d', '/c', `""${scriptCopy}" --dry-run"`],
        { cwd: dir, env, encoding: 'utf8', windowsVerbatimArguments: true }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('CERTIFICATES_VERIFIED=5');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it.skipIf(process.platform !== 'win32')('handles concurrent Windows dry-run invocations without TEMP collisions', async () => {
    const env = { ...process.env };
    delete env.RUSINTERNET_CERT_SOURCE;
    const runOnce = () =>
      execFileAsync('cmd.exe', ['/d', '/s', '/c', 'public\\downloads\\install-windows.cmd --dry-run'], {
        cwd: root,
        env,
        encoding: 'utf8'
      });

    const [first, second] = await Promise.all([runOnce(), runOnce()]);
    expect(first.stdout).toContain('CERTIFICATES_VERIFIED=5');
    expect(second.stdout).toContain('CERTIFICATES_VERIFIED=5');
  }, 20_000);

  it.skipIf(process.platform !== 'win32')('aborts Windows dry-run when a certificate is tampered with', () => {
    const tampered = corruptedCertSource();
    let status = 0;
    let stdout = '';
    try {
      stdout = execFileSync('cmd.exe', ['/d', '/s', '/c', 'public\\downloads\\install-windows.cmd --dry-run'], {
        cwd: root,
        env: { ...process.env, RUSINTERNET_CERT_SOURCE: tampered },
        encoding: 'utf8'
      });
    } catch (error) {
      const failure = error as { status?: number; stdout?: string };
      status = failure.status ?? 1;
      stdout = failure.stdout ?? '';
    } finally {
      rmSync(tampered, { recursive: true, force: true });
    }

    expect(status).not.toBe(0);
    expect(stdout).not.toContain('CERTIFICATES_VERIFIED=5');
  }, 15_000);

  it.skipIf(!existsSync(bash))('validates embedded certificates offline on Linux and macOS', () => {
    const env = { ...process.env };
    delete env.RUSINTERNET_CERT_SOURCE;

    const linuxOut = execFileSync(bash, ['public/downloads/install-linux.sh', '--dry-run'], {
      cwd: root,
      env,
      encoding: 'utf8'
    });
    expect(linuxOut).toContain('CERTIFICATES_VERIFIED=5');
    expect(linuxOut).toContain('ROOT_CERTIFICATES_CONVERTED=2');

    const macOut = execFileSync(bash, ['public/downloads/install-macos.sh', '--dry-run'], {
      cwd: root,
      env,
      encoding: 'utf8'
    });
    expect(macOut).toContain('CERTIFICATES_VERIFIED=5');
  }, 15_000);

  it('does not force download attribute on the iOS mobileconfig link on HomePage', () => {
    const home = readFileSync(resolve(root, 'src/components/HomePage.astro'), 'utf8');
    expect(home).toContain("action.toggleAttribute('download', config.kind === 'download' && platform !== 'ios')");
  });
});
