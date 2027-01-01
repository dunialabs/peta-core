import { jest } from '@jest/globals';

const activeKeyVariable = 'PETA_CLOUDFLARED_CREDENTIALS_KEY';
const previousKeyVariable = 'PETA_CLOUDFLARED_CREDENTIALS_KEY_PREVIOUS';
const originalActiveKey = process.env[activeKeyVariable];
const originalPreviousKey = process.env[previousKeyVariable];
const activeKey = Buffer.alloc(32, 0x33).toString('base64');

const plaintext = JSON.stringify({
  AccountTag: 'account',
  TunnelSecret: 'legacy-plaintext-secret',
  TunnelID: 'tunnel-1',
});

let storedCredentials;
const deleteConfig = jest.fn();
const findFirst = jest.fn(async () => ({
  id: 1,
  tunnelId: 'tunnel-1',
  subdomain: 'test.example.com',
  credentials: storedCredentials,
}));
const findMany = jest.fn(async () => [{ id: 1, credentials: storedCredentials }]);
const updateMany = jest.fn(operation => operation);
const transaction = jest.fn(async (operations) => {
  for (const { where, data } of operations) {
    if (where.id === 1 && where.credentials === storedCredentials) {
      storedCredentials = data.credentials;
    }
  }
});

jest.unstable_mockModule('../dist/config/prisma.js', () => ({
  prisma: {
    dnsConf: { findMany, findFirst, updateMany, delete: deleteConfig },
    $transaction: transaction,
  },
}));
jest.unstable_mockModule('../dist/services/CloudflaredDockerService.js', () => ({
  CloudflaredDockerService: { getInstance: () => ({ checkDockerAvailable: async () => true }) },
}));
jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} }),
}));

const { CloudflaredCredentialCipher } = await import('../dist/security/CloudflaredCredentialCipher.js');
const { CloudflaredService } = await import('../dist/services/CloudflaredService.js');

beforeEach(() => {
  jest.clearAllMocks();
  process.env[activeKeyVariable] = activeKey;
  delete process.env[previousKeyVariable];
  storedCredentials = plaintext;
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  if (originalActiveKey === undefined) {
    delete process.env[activeKeyVariable];
  } else {
    process.env[activeKeyVariable] = originalActiveKey;
  }
  if (originalPreviousKey === undefined) {
    delete process.env[previousKeyVariable];
  } else {
    process.env[previousKeyVariable] = originalPreviousKey;
  }
});

test('startup rotates previous-key rows once and can restart with the active key alone', async () => {
  const service = CloudflaredService.getInstance();
  storedCredentials = CloudflaredCredentialCipher.encrypt(plaintext);
  process.env[previousKeyVariable] = activeKey;
  process.env[activeKeyVariable] = Buffer.alloc(32, 0x44).toString('base64');

  await service.migrateStoredCredentials();
  delete process.env[previousKeyVariable];
  await service.migrateStoredCredentials();

  expect(CloudflaredCredentialCipher.decrypt(storedCredentials)).toBe(plaintext);
  expect(transaction).toHaveBeenCalledTimes(1);
});

test('startup reports a missing active key without changing encrypted rows', async () => {
  storedCredentials = CloudflaredCredentialCipher.encrypt(plaintext);
  delete process.env[activeKeyVariable];

  await expect(CloudflaredService.getInstance().migrateStoredCredentials())
    .rejects.toThrow(/PETA_CLOUDFLARED_CREDENTIALS_KEY must contain/);
  expect(updateMany).not.toHaveBeenCalled();
});

test('a failed runtime file write preserves the encrypted row for recovery', async () => {
  const service = CloudflaredService.getInstance();
  storedCredentials = CloudflaredCredentialCipher.encrypt(plaintext);
  jest.spyOn(service, 'generateLocalFiles').mockRejectedValue(new Error('Storage unavailable'));
  jest.spyOn(service, 'checkLocalCredentialsFile').mockResolvedValue(false);

  await expect(service.autoStartIfConfigExists()).rejects.toThrow('Storage unavailable');
  expect(deleteConfig).not.toHaveBeenCalled();
});

test('invalid stored credentials cannot fall back to stale files or expose plaintext', async () => {
  const service = CloudflaredService.getInstance();
  storedCredentials = CloudflaredCredentialCipher.encrypt('malformed-sensitive-secret');
  const checkFile = jest.spyOn(service, 'checkLocalCredentialsFile').mockResolvedValue(true);

  await expect(service.autoStartIfConfigExists()).rejects.toThrow(/^Stored cloudflared credentials are invalid$/);
  expect(checkFile).not.toHaveBeenCalled();
  expect(deleteConfig).not.toHaveBeenCalled();
});

test('startup propagates transaction failure and leaves credentials available for retry', async () => {
  transaction.mockRejectedValueOnce(new Error('Transaction failed'));
  const service = CloudflaredService.getInstance();

  await expect(service.migrateStoredCredentials()).rejects.toThrow('Transaction failed');
  expect(storedCredentials).toBe(plaintext);
  await service.migrateStoredCredentials();
  expect(CloudflaredCredentialCipher.decrypt(storedCredentials)).toBe(plaintext);
});

test('startup submits the conditional plaintext replacement in a transaction', async () => {
  await CloudflaredService.getInstance().migrateStoredCredentials();

  expect(transaction).toHaveBeenCalledTimes(1);
  expect(transaction).toHaveBeenCalledWith([{
    where: { id: 1, credentials: plaintext },
    data: { credentials: storedCredentials },
  }]);
  expect(storedCredentials).toMatch(/^peta-cloudflared:v1:/);
  expect(storedCredentials).not.toContain('legacy-plaintext-secret');
  expect(JSON.parse(CloudflaredCredentialCipher.decrypt(storedCredentials))).toEqual(
    expect.objectContaining({ TunnelSecret: 'legacy-plaintext-secret' }),
  );
});
