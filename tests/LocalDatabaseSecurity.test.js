import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertSafeLocalDatabaseConfig,
  ensureLocalEnvFile,
} from '../scripts/local-database-config.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

test('tracked Compose requires a password and publishes PostgreSQL only on loopback', () => {
  const compose = readFileSync(join(repositoryRoot, 'docker-compose.yml'), 'utf8');
  const example = readFileSync(join(repositoryRoot, '.env.example'), 'utf8');
  const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));

  expect(compose).toContain("POSTGRES_PASSWORD: '${PETA_POSTGRES_PASSWORD:-}'");
  expect(compose).toContain("- '127.0.0.1:${PETA_POSTGRES_PORT:-5433}:5432'");
  expect(compose).toContain('if [ -z "$$POSTGRES_PASSWORD" ]; then');
  expect(compose).toContain('if [ "$$POSTGRES_PASSWORD" = "peta123" ]; then');
  expect(compose).not.toContain('POSTGRES_PASSWORD: peta123');
  expect(example).toContain('PETA_POSTGRES_PASSWORD=""');
  expect(example).toContain('DATABASE_URL=""');
  expect(example).not.toContain('peta:peta123@');
  expect(packageJson.scripts['db:start']).toBe('node scripts/database-service.js start');
  expect(packageJson.scripts['db:restart']).toBe('node scripts/database-service.js restart');
});

test('new local environments receive distinct matching database credentials', () => {
  const root = mkdtempSync(join(tmpdir(), 'peta-core-local-db-'));
  const first = join(root, 'first');
  const second = join(root, 'second');

  try {
    for (const directory of [first, second]) {
      mkdirSync(directory);
      writeFileSync(
        join(directory, '.env.example'),
        'PETA_POSTGRES_PASSWORD=""\nDATABASE_URL=""\nNODE_ENV="development"\n',
      );
      ensureLocalEnvFile({ cwd: directory, environment: {} });
    }

    const firstEnv = readFileSync(join(first, '.env'), 'utf8');
    const secondEnv = readFileSync(join(second, '.env'), 'utf8');
    const firstPassword = firstEnv.match(/^PETA_POSTGRES_PASSWORD="([a-f0-9]{64})"$/m)?.[1];
    const secondPassword = secondEnv.match(/^PETA_POSTGRES_PASSWORD="([a-f0-9]{64})"$/m)?.[1];

    expect(firstPassword).toBeDefined();
    expect(secondPassword).toBeDefined();
    expect(firstPassword).not.toBe(secondPassword);
    expect(firstEnv).toContain(`postgresql://peta:${firstPassword}@localhost:5433/peta_mcp_gateway?schema=public`);
    expect(secondEnv).toContain(`postgresql://peta:${secondPassword}@localhost:5433/peta_mcp_gateway?schema=public`);
    expect(statSync(join(first, '.env')).mode & 0o077).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('database startup validation rejects direct and encoded tracked passwords', () => {
  expect(() => assertSafeLocalDatabaseConfig(
    { PETA_POSTGRES_PASSWORD: 'peta123' },
    { requireComposePassword: true },
  )).toThrow('Refusing the tracked PostgreSQL password');

  expect(() => assertSafeLocalDatabaseConfig({
    PETA_POSTGRES_PASSWORD: 'safe-generated-value',
    DATABASE_URL: 'postgresql://peta:peta%31%32%33@localhost:5433/peta_mcp_gateway',
  })).toThrow('Refusing the tracked PostgreSQL password');
});

test('database startup validation accepts generated credentials', () => {
  expect(() => assertSafeLocalDatabaseConfig(
    {
      PETA_POSTGRES_PASSWORD: '6f34cc4e9b65a215ef9c92d1589f486457d8e3d4cf8fca63d157de41e2cc8b23',
      DATABASE_URL: 'postgresql://peta:6f34cc4e9b65a215ef9c92d1589f486457d8e3d4cf8fca63d157de41e2cc8b23@localhost:5433/peta_mcp_gateway',
    },
    { requireComposePassword: true },
  )).not.toThrow();
});
