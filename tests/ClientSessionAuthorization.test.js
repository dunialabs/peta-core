import { jest } from '@jest/globals';

const serverManager = {
  getServerContext: jest.fn(),
  getAvailableServers: jest.fn(),
};

jest.unstable_mockModule('../dist/mcp/core/ServerManager.js', () => ({
  ServerManager: { instance: serverManager },
}));

jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({ trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), fatal: jest.fn() }),
}));

jest.unstable_mockModule('../dist/socket/SocketNotifier.js', () => ({
  socketNotifier: { notifyOnlineSessions: jest.fn() },
}));

jest.unstable_mockModule('../dist/log/LogService.js', () => ({
  LogService: { getInstance: () => ({ generateUniformRequestId: jest.fn(() => 'test-request'), enqueueLog: jest.fn() }) },
}));

jest.unstable_mockModule('../dist/mcp/core/ProxySession.js', () => ({
  ProxySession: class {},
}));

jest.unstable_mockModule('../dist/repositories/ServerRepository.js', () => ({
  default: {},
}));

const { ClientSession } = await import('../dist/mcp/core/ClientSession.js');
const { DangerLevel } = await import('../dist/types/enums.js');

function createContext(capabilitiesConfig = { tools: {}, resources: {}, prompts: {} }) {
  return {
    serverID: 'server-1',
    userId: undefined,
    status: 0,
    capabilitiesConfig,
    tools: { tools: [{ name: 'tool', inputSchema: { type: 'object' } }] },
    resources: { resources: [{ name: 'resource', uri: 'resource://one' }] },
    prompts: { prompts: [{ name: 'prompt', description: 'prompt' }] },
    getDangerLevel: jest.fn(),
    serverEntity: {
      enabled: true,
      anonymousAccess: false,
      allowUserInput: false,
    },
  };
}

function createSession() {
  const session = new ClientSession('session-1', 'user-1', 'token', {
    userId: 'user-1',
    token: 'token',
    role: 3,
    status: 1,
    permissions: {
      'server-1': { enabled: true, tools: {}, resources: {}, prompts: {} },
    },
    userPreferences: {},
    launchConfigs: '{}',
    authenticatedAt: new Date(),
    expiresAt: null,
    rateLimit: 10,
  });
  return session;
}

describe('ClientSession authorization', () => {
  beforeEach(() => {
    serverManager.getServerContext.mockReset();
    const context = createContext();
    serverManager.getServerContext.mockReturnValue(context);
    serverManager.getAvailableServers.mockReset().mockReturnValue([context]);
  });

  test('preserves unconfigured destructive tools and applies administrator approval to session calls and listings', () => {
    const session = createSession();
    const server = serverManager.getAvailableServers()[0];
    server.tools.tools[0].annotations = { destructiveHint: true };
    expect(session.listTools().tools[0]).toMatchObject({ readonly: false, destructiveHint: true });

    server.getDangerLevel.mockReturnValue(DangerLevel.Silent);
    session.permissions['server-1'].tools.tool = { enabled: true, dangerLevel: DangerLevel.Approval };
    expect(session.getDangerLevel('server-1', 'tool')).toBe(DangerLevel.Approval);
    session.userPreferences = { 'server-1': { tools: { tool: { dangerLevel: DangerLevel.Silent } } } };
    expect(session.getDangerLevel('server-1', 'tool')).toBe(DangerLevel.Approval);
    expect(session.listTools().tools[0]).toMatchObject({ readonly: false, destructiveHint: true });
  });

  test('inherits server capability defaults when no item override exists', () => {
    const session = createSession();

    expect(session.canUseTool('server-1', 'tool')).toBe(true);
    expect(session.canAccessResource('server-1', 'resource')).toBe(true);
    expect(session.canUsePrompt('server-1', 'prompt')).toBe(true);
  });

  test('honors explicit server capability denies', () => {
    const session = createSession();
    const deniedContext = createContext({
      tools: { tool: { enabled: false } },
      resources: { resource: { enabled: false } },
      prompts: { prompt: { enabled: false } },
    });
    serverManager.getServerContext.mockReturnValue(deniedContext);
    serverManager.getAvailableServers.mockReturnValue([deniedContext]);

    expect(session.canUseTool('server-1', 'tool')).toBe(false);
    expect(session.canAccessResource('server-1', 'resource')).toBe(false);
    expect(session.canUsePrompt('server-1', 'prompt')).toBe(false);
    expect(session.listTools().tools).toHaveLength(0);
    expect(session.listResources().resources).toHaveLength(0);
    expect(session.listPrompts().prompts).toHaveLength(0);
  });

  test('honors explicit user tool disablement', () => {
    const session = createSession();
    session.userPreferences = {
      'server-1': {
        enabled: true,
        tools: { tool: { enabled: false } },
        resources: {},
        prompts: {},
      },
    };

    expect(session.canUseTool('server-1', 'tool')).toBe(false);
    expect(session.listTools().tools).toHaveLength(0);
  });

  test('denies temporary capabilities absent from the user-scoped live catalog', () => {
    const session = createSession();
    const context = createContext();
    context.userId = 'user-1';
    context.serverEntity.allowUserInput = true;
    context.resourceTemplates = {
      resourceTemplates: [{ name: 'template', uriTemplate: 'resource://one/{id}' }],
    };
    serverManager.getServerContext.mockReturnValue(context);
    serverManager.getAvailableServers.mockReturnValue([context]);

    expect(session.canUseTool('server-1', 'tool')).toBe(true);
    expect(session.canUseTool('server-1', 'unlisted-tool')).toBe(false);
    expect(session.canAccessResource('server-1', 'resource://one')).toBe(true);
    expect(session.canAccessResource('server-1', 'resource://missing')).toBe(false);
    expect(session.canAccessResource('server-1', 'resource://one/{id}')).toBe(true);
    expect(session.canAccessResource('server-1', 'resource://one/42')).toBe(true);
    expect(session.canAccessResource('server-1', 'resource://one/42/extra')).toBe(false);
    expect(session.resolveResourceUri('resource://one/42')).toEqual({
      serverID: 'server-1', originalName: 'resource://one/42',
    });
    expect(session.canUsePrompt('server-1', 'prompt')).toBe(true);
    expect(session.canUsePrompt('server-1', 'unlisted-prompt')).toBe(false);
    const other = { ...context, userId: 'user-2' };
    serverManager.getAvailableServers.mockReturnValue([context, other]);
    expect(session.getAvailableServers()).toEqual([context]);
  });

  test.each(['server', 'admin', 'user'])('respects %s denials by temporary catalog name', (layer) => {
    const session = createSession();
    const context = serverManager.getServerContext();
    context.userId = 'user-1';
    context.serverEntity.allowUserInput = true;
    context.resourceTemplates = {
      resourceTemplates: [{ name: 'template', uriTemplate: 'resource://one/{id}' }],
    };
    const denied = {
      enabled: true,
      tools: { tool: { enabled: false } },
      prompts: { prompt: { enabled: false } },
      resources: { template: { enabled: false }, resource: { enabled: false } },
    };
    if (layer === 'server') context.capabilitiesConfig = denied;
    if (layer === 'admin') session.permissions['server-1'] = denied;
    if (layer === 'user') session.userPreferences['server-1'] = denied;
    expect(session.canAccessResource('server-1', 'resource://one/42')).toBe(false);
    expect(session.canAccessResource('server-1', 'resource://one')).toBe(false);
    expect(session.canUseTool('server-1', 'tool')).toBe(false);
    expect(session.canUsePrompt('server-1', 'prompt')).toBe(false);
    expect(session.listResourceTemplates().resourceTemplates).toEqual([]);
  });
});
