#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import dotenv from 'dotenv';
import {
  assertSafeLocalDatabaseConfig,
  ensureLocalEnvFile,
} from './local-database-config.js';

const composeActions = {
  start: ['compose', 'up', '-d', 'postgres'],
  restart: ['compose', 'up', '-d', '--force-recreate', 'postgres'],
};

const action = process.argv[2] || 'start';
const composeArgs = composeActions[action];

if (!composeArgs) {
  console.error(`Unsupported database action: ${action}`);
  process.exit(1);
}

try {
  const { created, envPath } = ensureLocalEnvFile();
  dotenv.config({ path: envPath });
  assertSafeLocalDatabaseConfig(process.env, { requireComposePassword: true });

  if (created) {
    console.log('Created .env with a generated local PostgreSQL password.');
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const result = spawnSync('docker', composeArgs, {
  cwd: process.cwd(),
  env: process.env,
  stdio: 'inherit',
});

if (result.error) {
  console.error(`Failed to execute Docker Compose: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
