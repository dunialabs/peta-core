const activeKeyVariable = 'PETA_CLOUDFLARED_CREDENTIALS_KEY';
const previousKeyVariable = 'PETA_CLOUDFLARED_CREDENTIALS_KEY_PREVIOUS';
const originalActiveKey = process.env[activeKeyVariable];
const originalPreviousKey = process.env[previousKeyVariable];

const firstKey = Buffer.alloc(32, 0x11).toString('base64');
const secondKey = Buffer.alloc(32, 0x22).toString('base64');

process.env[activeKeyVariable] = firstKey;

const { CloudflaredCredentialCipher } = await import('../dist/security/CloudflaredCredentialCipher.js');

afterEach(() => {
  process.env[activeKeyVariable] = firstKey;
  delete process.env[previousKeyVariable];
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

test('cloudflared credentials use authenticated encryption at rest', () => {
  const plaintext = JSON.stringify({
    AccountTag: 'account',
    TunnelSecret: 'reusable-tunnel-secret',
    TunnelID: 'tunnel-1',
  });

  const encrypted = CloudflaredCredentialCipher.encrypt(plaintext);

  expect(encrypted).toMatch(/^peta-cloudflared:v1:/);
  expect(encrypted).not.toContain('reusable-tunnel-secret');
  expect(CloudflaredCredentialCipher.decrypt(encrypted)).toBe(plaintext);
});

test('tampered cloudflared credentials fail authentication', () => {
  const encrypted = CloudflaredCredentialCipher.encrypt(JSON.stringify({ TunnelSecret: 'secret' }));
  const offset = encrypted.length - 2;
  const replacement = encrypted[offset] === 'A' ? 'B' : 'A';
  const tampered = encrypted.slice(0, offset) + replacement + encrypted.slice(offset + 1);

  expect(() => CloudflaredCredentialCipher.decrypt(tampered)).toThrow();
});

test('credential persistence fails without the deployment key', () => {
  delete process.env[activeKeyVariable];

  expect(() => CloudflaredCredentialCipher.encrypt('{"TunnelSecret":"secret"}'))
    .toThrow(activeKeyVariable);
});

test('previous key decrypts only for explicit rotation', () => {
  const plaintext = JSON.stringify({ TunnelSecret: 'secret' });
  const encryptedWithFirstKey = CloudflaredCredentialCipher.encrypt(plaintext);

  process.env[activeKeyVariable] = secondKey;
  process.env[previousKeyVariable] = firstKey;

  expect(() => CloudflaredCredentialCipher.decrypt(encryptedWithFirstKey)).toThrow();
  expect(CloudflaredCredentialCipher.decryptWithPreviousKey(encryptedWithFirstKey)).toBe(plaintext);

  const rotated = CloudflaredCredentialCipher.encrypt(plaintext);
  expect(CloudflaredCredentialCipher.decrypt(rotated)).toBe(plaintext);
});
