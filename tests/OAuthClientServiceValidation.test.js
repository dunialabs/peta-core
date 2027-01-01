import { jest } from '@jest/globals';

const createMock = jest.fn(async ({ data }) => ({
  ...data,
  clientSecret: data.clientSecret ?? null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
}));
const updateMock = jest.fn(async ({ data }) => ({
  ...existingUrlClient(),
  ...data,
  updatedAt: new Date('2026-01-01T00:00:01Z'),
}));
const findFirstMock = jest.fn(async () => null);
const findUniqueMock = jest.fn(async () => null);
const countMock = jest.fn(async () => 0);
const executeRawMock = jest.fn(async () => 0);
const transactionMock = jest.fn(async (callback) => callback({
  $executeRaw: executeRawMock,
  oAuthClient: {
    count: countMock,
    findUnique: findUniqueMock,
    create: createMock,
  },
}));
const originalMaxRegisteredClients = process.env.OAUTH_MAX_REGISTERED_CLIENTS;
const originalMaxRegistrationsPerMinute = process.env.OAUTH_MAX_CLIENT_REGISTRATIONS_PER_MINUTE;
let fetchedMetadata;

function defaultFetchedMetadata(clientId = 'https://client.example/metadata.json') {
  return {
    client_id: clientId,
    client_name: 'URL Client',
    redirect_uris: ['https://client.example/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

function existingUrlClient(overrides = {}) {
  return {
    clientId: 'https://client.example/metadata.json',
    issuer: 'https://issuer.example',
    clientSecret: null,
    applicationType: 'web',
    tokenEndpointAuthMethod: 'none',
    name: 'URL Client',
    redirectUris: ['https://client.example/callback'],
    scopes: ['mcp:tools'],
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    userId: null,
    trusted: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({ trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), fatal: jest.fn() }),
}));

jest.unstable_mockModule('../dist/config/prisma.js', () => ({
  prisma: {
    oAuthClient: {
      findFirst: findFirstMock,
      findUnique: findUniqueMock,
      findMany: jest.fn(async () => []),
      count: countMock,
      create: createMock,
      update: updateMock,
      delete: jest.fn(),
    },
    $transaction: transactionMock,
    oAuthAuthorizationCode: { deleteMany: jest.fn() },
    oAuthToken: { deleteMany: jest.fn() },
  },
}));

jest.unstable_mockModule('../dist/oauth/services/ClientMetadataFetcher.js', () => ({
  ClientMetadataFetcher: class {
    async fetchAndValidateClientMetadata(clientId) {
      return {
        valid: true,
        metadata: { ...fetchedMetadata, client_id: clientId },
      };
    }
  },
}));

const { OAuthClientService } = await import('../dist/oauth/services/OAuthClientService.js');

describe('OAuthClientServiceValidation', () => {
  beforeEach(() => {
    process.env.OAUTH_MAX_REGISTERED_CLIENTS = '1000';
    process.env.OAUTH_MAX_CLIENT_REGISTRATIONS_PER_MINUTE = '60';
    fetchedMetadata = defaultFetchedMetadata();
    createMock.mockClear();
    updateMock.mockClear();
    findFirstMock.mockReset();
    findFirstMock.mockResolvedValue(null);
    findUniqueMock.mockReset();
    findUniqueMock.mockResolvedValue(null);
    countMock.mockReset();
    countMock.mockResolvedValue(0);
    executeRawMock.mockClear();
    transactionMock.mockClear();
  });

  afterAll(() => {
    if (originalMaxRegisteredClients === undefined) {
      delete process.env.OAUTH_MAX_REGISTERED_CLIENTS;
    } else {
      process.env.OAUTH_MAX_REGISTERED_CLIENTS = originalMaxRegisteredClients;
    }
    if (originalMaxRegistrationsPerMinute === undefined) {
      delete process.env.OAUTH_MAX_CLIENT_REGISTRATIONS_PER_MINUTE;
    } else {
      process.env.OAUTH_MAX_CLIENT_REGISTRATIONS_PER_MINUTE = originalMaxRegistrationsPerMinute;
    }
  });

  test('URL-based registration fetches metadata instead of requiring body redirect_uris', async () => {
    const service = new OAuthClientService();
    const client = await service.registerClient({ client_id: 'https://client.example/metadata.json' }, undefined, 'https://issuer.example');

    expect(client.client_id).toBe('https://client.example/metadata.json');
    expect(client.redirect_uris).toEqual(['https://client.example/callback']);
    expect(client.scopes).toEqual(['mcp:tools', 'mcp:resources', 'mcp:prompts']);
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  test('URL-based registration respects explicit metadata scope', async () => {
    fetchedMetadata = { ...defaultFetchedMetadata(), scope: 'mcp:tools' };
    const service = new OAuthClientService();
    const client = await service.registerClient({ client_id: 'https://client.example/metadata.json' }, undefined, 'https://issuer.example');

    expect(client.scopes).toEqual(['mcp:tools']);
    expect(createMock.mock.calls[0][0].data.scopes).toEqual(['mcp:tools']);
  });

  test('URL-based registration upgrades existing legacy default scopes when metadata omits scope', async () => {
    findFirstMock.mockResolvedValueOnce(existingUrlClient({ scopes: ['mcp:tools'] }));
    const service = new OAuthClientService();
    const client = await service.registerClient({ client_id: 'https://client.example/metadata.json' }, undefined, 'https://issuer.example');

    expect(client.scopes).toEqual(['mcp:tools', 'mcp:resources', 'mcp:prompts']);
    expect(updateMock).toHaveBeenCalledWith({
      where: { clientId: 'https://client.example/metadata.json' },
      data: { scopes: ['mcp:tools', 'mcp:resources', 'mcp:prompts'] },
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  test('URL-based duplicate registration does not return a stored legacy client secret', async () => {
    findFirstMock.mockResolvedValueOnce(existingUrlClient({
      clientSecret: 'legacy-secret',
      scopes: ['mcp:tools', 'mcp:resources'],
    }));
    const service = new OAuthClientService();

    const client = await service.registerClient({ client_id: 'https://client.example/metadata.json' }, undefined, 'https://issuer.example');

    expect(client.client_secret).toBeUndefined();
    expect(transactionMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  test('URL-based registration does not overwrite existing custom scopes', async () => {
    findFirstMock.mockResolvedValueOnce(existingUrlClient({ scopes: ['mcp:tools', 'mcp:resources'] }));
    const service = new OAuthClientService();
    const client = await service.registerClient({ client_id: 'https://client.example/metadata.json' }, undefined, 'https://issuer.example');

    expect(client.scopes).toEqual(['mcp:tools', 'mcp:resources']);
    expect(updateMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  test('a URL registration completed while waiting for the lock is reused even at capacity', async () => {
    const existing = existingUrlClient({ clientSecret: 'legacy-secret', scopes: ['mcp:resources'] });
    executeRawMock.mockImplementationOnce(async () => findUniqueMock.mockResolvedValue(existing));
    countMock.mockResolvedValue(1000);
    const client = await new OAuthClientService().registerClient(
      { client_id: existing.clientId }, undefined, existing.issuer,
    );
    expect(client.client_id).toBe(existing.clientId);
    expect(client.scopes).toEqual(existing.scopes);
    expect(client).not.toHaveProperty('client_secret');
    expect(createMock).not.toHaveBeenCalled();
  });

  test('URL-based registration rejects global client_id reuse under another issuer', async () => {
    findFirstMock.mockResolvedValueOnce(null);
    findUniqueMock.mockResolvedValueOnce({ clientId: 'https://client.example/metadata.json', issuer: 'https://issuer-a.example' });
    const service = new OAuthClientService();

    await expect(service.registerClient({ client_id: 'https://client.example/metadata.json' }, undefined, 'https://issuer-b.example')).rejects.toThrow('invalid_client_metadata: client_id is already registered for a different issuer');
    expect(createMock).not.toHaveBeenCalled();
  });

  test('traditional registration rejects non-array grant_types with metadata error', async () => {
    const service = new OAuthClientService();

    await expect(service.registerClient({
      client_name: 'Bad Client',
      redirect_uris: ['https://client.example/callback'],
      grant_types: 'authorization_code',
    }, undefined, 'https://issuer.example')).rejects.toThrow('invalid_client_metadata: grant_types must be an array');
    expect(createMock).not.toHaveBeenCalled();
  });

  test('traditional registration rejects non-array response_types with metadata error', async () => {
    const service = new OAuthClientService();

    await expect(service.registerClient({
      client_name: 'Bad Client',
      redirect_uris: ['https://client.example/callback'],
      response_types: 'code',
    }, undefined, 'https://issuer.example')).rejects.toThrow('invalid_client_metadata: response_types must be an array');
    expect(createMock).not.toHaveBeenCalled();
  });

  test('traditional registration rejects oversized redirect URI arrays before persistence', async () => {
    const service = new OAuthClientService();

    await expect(service.registerClient({
      client_name: 'Oversized Client',
      redirect_uris: Array.from({ length: 11 }, (_, index) => `https://client.example/callback/${index}`),
    }, undefined, 'https://issuer.example')).rejects.toThrow('invalid_client_metadata: redirect_uris must contain at most 10 entries');
    expect(transactionMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  test('registration capacity prevents a new durable client row', async () => {
    countMock.mockResolvedValueOnce(1_000);
    const service = new OAuthClientService();

    await expect(service.registerClient({
      redirect_uris: ['https://client.example/callback'],
    }, undefined, 'https://issuer.example')).rejects.toThrow('oauth_registration_capacity_exceeded');
    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('registration rate cap prevents a new durable client row', async () => {
    countMock
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(60);
    const service = new OAuthClientService();

    await expect(service.registerClient({
      redirect_uris: ['https://client.example/callback'],
    }, undefined, 'https://issuer.example')).rejects.toThrow('oauth_registration_rate_limited');
    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(createMock).not.toHaveBeenCalled();
  });

  test('traditional registration allows omitted client_name', async () => {
    const service = new OAuthClientService();
    const client = await service.registerClient({
      redirect_uris: ['https://client.example/callback'],
    }, undefined, 'https://issuer.example');

    expect(client.client_name).toMatch(/^Client /);
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  test('traditional duplicate registration creates a new client without returning the existing secret', async () => {
    findFirstMock.mockResolvedValueOnce(existingUrlClient({
      clientId: 'existing-client',
      clientSecret: 'persisted-secret',
      name: 'Conventional Client',
      tokenEndpointAuthMethod: 'client_secret_post',
      redirectUris: ['https://client.example/callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
    }));
    const service = new OAuthClientService();

    const client = await service.registerClient({
      client_name: 'Conventional Client',
      redirect_uris: ['https://client.example/callback'],
    }, undefined, 'https://issuer.example');

    expect(client.client_id).not.toBe('existing-client');
    expect(client.client_secret).not.toBe('persisted-secret');
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  test('traditional registration accepts IPv6 loopback redirect URIs', async () => {
    const service = new OAuthClientService();
    const client = await service.registerClient({
      redirect_uris: ['http://[::1]/callback'],
    }, undefined, 'https://issuer.example');

    expect(client.redirect_uris).toEqual(['http://[::1]/callback']);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  test('issuer lookup falls back to legacy default issuer clients', async () => {
    findFirstMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        clientId: 'legacy-client',
        issuer: 'default',
        clientSecret: 'secret',
        applicationType: 'web',
        tokenEndpointAuthMethod: 'client_secret_post',
        name: 'Legacy Client',
        redirectUris: ['https://client.example/callback'],
        scopes: ['mcp:tools'],
        grantTypes: ['authorization_code'],
        responseTypes: ['code'],
        userId: null,
        trusted: false,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      });
    const service = new OAuthClientService();

    const client = await service.getClientForIssuer('legacy-client', 'https://issuer.example');

    expect(findFirstMock).toHaveBeenNthCalledWith(1, { where: { clientId: 'legacy-client', issuer: 'https://issuer.example' } });
    expect(findFirstMock).toHaveBeenNthCalledWith(2, { where: { clientId: 'legacy-client', issuer: 'default' } });
    expect(client.client_id).toBe('legacy-client');
    expect(client.issuer).toBe('default');
  });
});
