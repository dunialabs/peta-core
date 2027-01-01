import { jest } from '@jest/globals';

const config = {
  IN_DOCKER: true,
  CONTAINER_NAME: 'peta-test-tunnel',
  CONTAINER_CONFIG_DIR: '/etc/cloudflared',
};
const docker = jest.fn();
jest.unstable_mockModule('child_process', () => ({ exec: jest.fn(), execFile: docker }));
jest.unstable_mockModule('../dist/config/cloudflaredConfig.js', () => ({ CLOUDFLARED_CONFIG: config }));
jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({ info() {}, error() {} }),
}));

const { CloudflaredDockerService } = await import('../dist/services/CloudflaredDockerService.js');
const service = CloudflaredDockerService.getInstance();

function inspect(user, writable, running = false) {
  const stdout = JSON.stringify([running, user, [{ Destination: '/etc/cloudflared', RW: writable }]]);
  docker.mockImplementation((_, args, options, done) => done(null, { stdout }));
}

beforeEach(() => {
  config.IN_DOCKER = true;
  docker.mockClear();
  inspect('root', false);
});

test.each([['65532:65532', false], ['root', true]])(
  'requires host recreation for user %s and writable mount %s',
  async (user, writable) => {
    inspect(user, writable);
    await expect(service.startContainer()).rejects.toThrow('docker compose create --force-recreate');
    await expect(service.restartContainer()).rejects.toThrow('docker compose create --force-recreate');
    expect(docker.mock.calls.map(call => call[1][0])).toEqual(['inspect', 'inspect']);
  },
);

test('uses the verified sibling without requiring Compose in the image', async () => {
  await service.startContainer();
  await service.restartContainer();
  expect(docker.mock.calls.map(call => call[1][0])).toEqual(['inspect', 'start', 'inspect', 'restart']);
});

test('checks a running sibling without restarting it on startup', async () => {
  inspect('0:0', false, true);
  await service.startContainer();
  expect(docker.mock.calls.map(call => call[1][0])).toEqual(['inspect']);
});

test('reconciles host Compose configuration and recreates on explicit restart', async () => {
  config.IN_DOCKER = false;
  await service.startContainer();
  await service.restartContainer();
  expect(docker.mock.calls.map(call => call[1])).toEqual([
    ['compose', 'up', '-d', '--no-deps', 'cloudflared'],
    ['compose', 'up', '-d', '--no-deps', '--force-recreate', 'cloudflared'],
  ]);
});
