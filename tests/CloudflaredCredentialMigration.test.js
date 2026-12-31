import { jest } from '@jest/globals';

const activeKeyVariable = 'PETA_CLOUDFLARED_CREDENTIALS_KEY';
const originalActiveKey = process.env[activeKeyVariable];
process.env[activeKeyVariable] = Buffer.alloc(32, 0x33).toString('base64');

let storedCredentials = JSON.stringify({
  AccountTag: 'account',
  TunnelSecret: 'legacy-plaintext-secret',
  TunnelID: 'tunnel-1',
});

const findMany = jest.fn(async () => [{ id: 1, credentials: storedCredentials }]);
const updateMany = jest.fn(async ({ where, data }) => {
  if (where.id === 1 && where.credentials === storedCredentials) {
    storedCredentials = data.credentials;
    return { count: 1 };
  }
  return { count: 0 };
});
const transaction = jest.fn(async (updates) => Promise.all(updates));

jest.unstable_mockModule('../dist/config/prisma.js', () => ({
  prisma: {
    dnsConf: { findMany, updateMany },
    $transaction: transaction,
  },
}));
jest.unstable_mockModule('../dist/services/CloudflaredDockerService.js', () => ({
  CloudflaredDockerService: { getInstance: () => ({}) },
}));
jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} }),
}));

const { CloudflaredCredentialCipher } = await import('../dist/security/CloudflaredCredentialCipher.js');
const { CloudflaredService } = await import('../dist/services/CloudflaredService.js');

afterAll(() => {
  if (originalActiveKey === undefined) {
    delete process.env[activeKeyVariable];
  } else {
    process.env[activeKeyVariable] = originalActiveKey;
  }
});

test('startup migration replaces plaintext credentials atomically', async () => {
  await CloudflaredService.getInstance().migrateStoredCredentials();

  expect(transaction).toHaveBeenCalledTimes(1);
  expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ credentials: expect.stringContaining('legacy-plaintext-secret') }),
  }));
  expect(storedCredentials).toMatch(/^peta-cloudflared:v1:/);
  expect(storedCredentials).not.toContain('legacy-plaintext-secret');
  expect(JSON.parse(CloudflaredCredentialCipher.decrypt(storedCredentials))).toEqual(
    expect.objectContaining({ TunnelSecret: 'legacy-plaintext-secret' }),
  );
});
