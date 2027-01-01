import { jest } from '@jest/globals';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const testRoot = await mkdtemp(path.join(tmpdir(), 'peta-cloudflared-files-'));
const configDir = path.join(testRoot, 'cloudflared');

jest.unstable_mockModule('../dist/config/prisma.js', () => ({
  prisma: {},
}));
jest.unstable_mockModule('../dist/config/cloudflaredConfig.js', () => ({
  CLOUDFLARED_CONFIG: {
    CONFIG_DIR: configDir,
    CONTAINER_CONFIG_DIR: '/etc/cloudflared',
    PETA_CORE_SERVICE_URL: 'http://peta-core:3002',
  },
}));
jest.unstable_mockModule('../dist/services/CloudflaredDockerService.js', () => ({
  CloudflaredDockerService: {
    getInstance: () => ({}),
  },
}));
jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} }),
}));

const { CloudflaredService } = await import('../dist/services/CloudflaredService.js');

const credentials = {
  AccountTag: 'account',
  TunnelSecret: 'first-secret',
  TunnelID: 'tunnel-1',
};

beforeEach(async () => {
  await rm(configDir, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(testRoot, { recursive: true, force: true });
});

test('writes owner-only files and safely replaces an existing configuration', async () => {
  const service = CloudflaredService.getInstance();
  await service.generateLocalFiles('tunnel-1', credentials, 'first.example.com');

  expect((await stat(configDir)).mode & 0o777).toBe(0o700);
  for (const filename of ['tunnel-1.json', 'credentials.json', 'config.yml']) {
    const fileStats = await stat(path.join(configDir, filename));
    expect(fileStats.isFile()).toBe(true);
    expect(fileStats.nlink).toBe(1);
    expect(fileStats.mode & 0o777).toBe(0o600);
    expect(fileStats.uid).toBe(process.getuid());
  }

  await service.generateLocalFiles(
    'tunnel-1',
    { ...credentials, TunnelSecret: 'replacement-secret' },
    'replacement.example.com'
  );

  const updatedCredentials = JSON.parse(await readFile(path.join(configDir, 'tunnel-1.json'), 'utf8'));
  await expect(service.checkLocalCredentialsFile('tunnel-1')).resolves.toBe(true);
  expect(updatedCredentials.TunnelSecret).toBe('replacement-secret');
  expect(await readFile(path.join(configDir, 'config.yml'), 'utf8')).toContain('replacement.example.com');
});

test('rejects a symlinked credential target without changing its destination', async () => {
  const service = CloudflaredService.getInstance();
  const externalTarget = path.join(testRoot, 'external-credentials.json');
  await mkdir(configDir, { mode: 0o700 });
  await writeFile(externalTarget, 'external-content', { mode: 0o600 });
  await symlink(externalTarget, path.join(configDir, 'tunnel-1.json'));
  await expect(service.checkLocalCredentialsFile('tunnel-1')).rejects.toThrow('Refusing unsafe pre-existing cloudflared file');

  await expect(service.generateLocalFiles(
    'tunnel-1',
    credentials,
    'example.com'
  )).rejects.toThrow('Refusing unsafe pre-existing cloudflared file');

  expect((await lstat(path.join(configDir, 'tunnel-1.json'))).isSymbolicLink()).toBe(true);
  expect(await readFile(externalTarget, 'utf8')).toBe('external-content');
});

test('rejects a permissive credential file without truncating it', async () => {
  const service = CloudflaredService.getInstance();
  const credentialFile = path.join(configDir, 'tunnel-1.json');
  await mkdir(configDir, { mode: 0o700 });
  await writeFile(credentialFile, 'existing-content', { mode: 0o600 });
  await chmod(credentialFile, 0o644);

  await expect(service.checkLocalCredentialsFile('tunnel-1'))
    .rejects.toThrow('Refusing unsafe pre-existing cloudflared file');
  await expect(service.generateLocalFiles(
    'tunnel-1',
    credentials,
    'example.com'
  )).rejects.toThrow('Refusing unsafe pre-existing cloudflared file');

  expect((await stat(credentialFile)).mode & 0o777).toBe(0o644);
  expect(await readFile(credentialFile, 'utf8')).toBe('existing-content');
});
