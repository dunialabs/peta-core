import { jest } from '@jest/globals';

let registerClientError;

jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({ trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), fatal: jest.fn() }),
}));

jest.unstable_mockModule('../dist/oauth/services/OAuthClientService.js', () => ({
  OAuthClientService: class {
    async registerClient() {
      throw registerClientError;
    }
  },
}));

jest.unstable_mockModule('../dist/oauth/services/OAuthService.js', () => ({
  OAuthService: class {},
}));

jest.unstable_mockModule('../dist/security/TokenValidator.js', () => ({
  TokenValidator: class {},
}));

jest.unstable_mockModule('../dist/security/OAuthTokenValidator.js', () => ({
  OAuthTokenValidator: class {},
}));

const { OAuthController } = await import('../dist/oauth/controllers/OAuthController.js');
const originalPublicUrl = process.env.PETA_PUBLIC_URL;

describe('OAuthControllerRegisterValidation', () => {
  beforeEach(() => {
    process.env.PETA_PUBLIC_URL = 'https://issuer.example';
    registerClientError = new Error('invalid_redirect_uri: Invalid redirect_uri: ftp://bad.example/callback');
  });

  afterAll(() => {
    if (originalPublicUrl === undefined) {
      delete process.env.PETA_PUBLIC_URL;
    } else {
      process.env.PETA_PUBLIC_URL = originalPublicUrl;
    }
  });

  test('maps invalid_redirect_uri registration errors to 400', async () => {
    const controller = new OAuthController();
    const status = jest.fn(() => res);
    const json = jest.fn(() => res);
    const setHeader = jest.fn();
    const res = { status, json, setHeader };

    await controller.register({
      body: {
        client_name: 'Bad Client',
        redirect_uris: ['ftp://bad.example/callback'],
      },
      headers: { host: 'issuer.example' },
      protocol: 'https',
      get: () => 'issuer.example',
    }, res);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: 'invalid_redirect_uri',
      error_description: 'Invalid redirect_uri: ftp://bad.example/callback',
    });
  });

  test('maps registration capacity exhaustion to 429', async () => {
    registerClientError = new Error('oauth_registration_capacity_exceeded: OAuth client registration capacity reached');
    const controller = new OAuthController();
    const status = jest.fn(() => res);
    const json = jest.fn(() => res);
    const setHeader = jest.fn();
    const res = { status, json, setHeader };

    await controller.register({
      body: { redirect_uris: ['https://client.example/callback'] },
      headers: { host: 'issuer.example' },
      protocol: 'https',
      get: () => 'issuer.example',
    }, res);

    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      error: 'temporarily_unavailable',
      error_description: 'OAuth client registration capacity reached',
    });
  });

  test('maps registration rate exhaustion to retryable 429', async () => {
    registerClientError = new Error('oauth_registration_rate_limited: OAuth client registration rate limit exceeded');
    const controller = new OAuthController();
    const status = jest.fn(() => res);
    const json = jest.fn(() => res);
    const setHeader = jest.fn();
    const res = { status, json, setHeader };

    await controller.register({
      body: { redirect_uris: ['https://client.example/callback'] },
      headers: { host: 'issuer.example' },
      protocol: 'https',
      get: () => 'issuer.example',
    }, res);

    expect(setHeader).toHaveBeenCalledWith('Retry-After', '60');
    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      error: 'temporarily_unavailable',
      error_description: 'OAuth client registration rate limit exceeded',
    });
  });
});
