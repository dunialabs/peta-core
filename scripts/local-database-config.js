import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const INSECURE_POSTGRES_PASSWORD = 'peta123';

const LOCAL_DATABASE_USER = 'peta';
const LOCAL_DATABASE_HOST = 'localhost';
const LOCAL_DATABASE_PORT = '5433';
const LOCAL_DATABASE_NAME = 'peta_mcp_gateway';

function replaceEnvAssignment(contents, name, value) {
  const assignment = `${name}="${value}"`;
  const pattern = new RegExp(`^${name}=.*$`, 'm');

  if (pattern.test(contents)) {
    return contents.replace(pattern, assignment);
  }

  return `${contents.trimEnd()}\n${assignment}\n`;
}

function databasePassword(databaseUrl) {
  if (!databaseUrl) return undefined;

  try {
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') return undefined;

    return decodeURIComponent(parsed.password);
  } catch {
    return undefined;
  }
}

export function assertSafeLocalDatabaseConfig(environment, { requireComposePassword = false } = {}) {
  const composePassword = environment.PETA_POSTGRES_PASSWORD;
  const urlPassword = databasePassword(environment.DATABASE_URL);

  if (requireComposePassword && !composePassword) {
    throw new Error(
      'PETA_POSTGRES_PASSWORD is required for local PostgreSQL. Generate it with `openssl rand -hex 32`.',
    );
  }

  if (composePassword === INSECURE_POSTGRES_PASSWORD || urlPassword === INSECURE_POSTGRES_PASSWORD) {
    throw new Error(
      `Refusing the tracked PostgreSQL password "${INSECURE_POSTGRES_PASSWORD}". Generate a new password and update both PETA_POSTGRES_PASSWORD and DATABASE_URL.`,
    );
  }
}

export function ensureLocalEnvFile({
  cwd = process.cwd(),
  environment = process.env,
  generatePassword = () => randomBytes(32).toString('hex'),
} = {}) {
  const envPath = path.join(cwd, '.env');
  const envExamplePath = path.join(cwd, '.env.example');

  if (fs.existsSync(envPath)) {
    return { created: false, envPath };
  }

  // Explicit process configuration should remain process-only rather than being copied to disk.
  if (environment.PETA_POSTGRES_PASSWORD !== undefined || environment.DATABASE_URL !== undefined) {
    return { created: false, envPath };
  }

  const password = generatePassword();
  assertSafeLocalDatabaseConfig(
    { PETA_POSTGRES_PASSWORD: password },
    { requireComposePassword: true },
  );

  const databaseUrl = new URL('postgresql://localhost');
  databaseUrl.username = LOCAL_DATABASE_USER;
  databaseUrl.password = password;
  databaseUrl.hostname = LOCAL_DATABASE_HOST;
  databaseUrl.port = LOCAL_DATABASE_PORT;
  databaseUrl.pathname = `/${LOCAL_DATABASE_NAME}`;
  databaseUrl.searchParams.set('schema', 'public');

  const template = fs.existsSync(envExamplePath)
    ? fs.readFileSync(envExamplePath, 'utf8')
    : 'PETA_POSTGRES_PASSWORD=""\nDATABASE_URL=""\n';
  let contents = replaceEnvAssignment(template, 'PETA_POSTGRES_PASSWORD', password);
  contents = replaceEnvAssignment(contents, 'DATABASE_URL', databaseUrl.toString());

  fs.writeFileSync(envPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return { created: true, envPath };
}
