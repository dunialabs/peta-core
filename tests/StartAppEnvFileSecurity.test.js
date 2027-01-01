import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const startScript = fileURLToPath(new URL('../scripts/start-app.js', import.meta.url));

function writeExecutable(filePath, contents) {
  writeFileSync(filePath, contents);
  chmodSync(filePath, 0o755);
}

function runUntilDatabaseInitialization(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeExecutable(join(bin, 'npm'), '#!/bin/sh\nexit 23\n');

  let failure;
  try {
    execFileSync(process.execPath, [startScript], {
      cwd: root,
      env: {
        FORCE_COLOR: '0',
        PATH: `${bin}:${process.env.PATH}`,
        PETA_AUTH_AUTOSTART: 'false',
      },
      encoding: 'utf8',
    });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeDefined();
  return failure;
}

test('startup keeps template settings alongside generated private database credentials', () => {
  const root = mkdtempSync(join(tmpdir(), 'peta-core-start-env-'));
  const example = 'DATABASE_URL="postgresql://example"\nJWT_SECRET=replace-me\n';

  try {
    writeFileSync(join(root, '.env.example'), example);
    runUntilDatabaseInitialization(root);

    const contents = readFileSync(join(root, '.env'), 'utf8');
    expect(contents).toContain('JWT_SECRET=replace-me');
    expect(contents).toMatch(/^PETA_CLOUDFLARED_CREDENTIALS_KEY="[A-Za-z0-9+/]{43}="$/m);
    expect(contents).toMatch(/^PETA_POSTGRES_PASSWORD="[a-f0-9]{64}"$/m);
    expect(contents).not.toContain('postgresql://example');
    expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('startup creates the minimal fallback with owner-only permissions', () => {
  const root = mkdtempSync(join(tmpdir(), 'peta-core-start-env-'));

  try {
    runUntilDatabaseInitialization(root);

    const contents = readFileSync(join(root, '.env'), 'utf8');
    const password = contents.match(/^PETA_POSTGRES_PASSWORD="([a-f0-9]{64})"$/m)?.[1];
    expect(password).toBeDefined();
    expect(contents).toContain(`postgresql://peta:${password}@localhost:5433/peta_mcp_gateway?schema=public`);
    expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('startup preserves existing .env contents while removing broad permissions', () => {
  const root = mkdtempSync(join(tmpdir(), 'peta-core-start-env-'));
  const environment = 'DATABASE_URL="postgresql://configured"\nJWT_SECRET=configured-secret\n'
    + `PETA_CLOUDFLARED_CREDENTIALS_KEY="${Buffer.alloc(32, 1).toString('base64')}"\n`;

  try {
    writeFileSync(join(root, '.env'), environment);
    chmodSync(join(root, '.env'), 0o644);
    runUntilDatabaseInitialization(root);

    expect(readFileSync(join(root, '.env'), 'utf8')).toBe(environment);
    expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('startup refuses a hard link before changing its permissions', () => {
  const root = mkdtempSync(join(tmpdir(), 'peta-core-start-env-'));
  const target = join(root, 'target-env');
  try {
    writeFileSync(target, 'KEEP=true\n');
    chmodSync(target, 0o644);
    linkSync(target, join(root, '.env'));
    const failure = runUntilDatabaseInitialization(root);
    expect(String(failure.stdout)).toContain('single, unchanged regular file');
    expect(statSync(target).mode & 0o777).toBe(0o644);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('startup rejects a symbolic-link .env without changing its target', () => {
  const root = mkdtempSync(join(tmpdir(), 'peta-core-start-env-'));
  const target = join(root, 'target-env');
  const targetContents = 'DO_NOT_CHANGE=true\n';

  try {
    writeFileSync(target, targetContents);
    symlinkSync(target, join(root, '.env'));
    const failure = runUntilDatabaseInitialization(root);

    expect(String(failure.stdout)).toContain('.env must be a regular file, not a symbolic link');
    expect(readFileSync(target, 'utf8')).toBe(targetContents);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
