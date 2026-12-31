import { jest } from '@jest/globals';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

const reconnectServer = jest.fn();
const reconnectTemporaryServer = jest.fn();
const getOwnerToken = jest.fn();
const updateCapabilitiesCache = jest.fn();

jest.unstable_mockModule('../dist/mcp/core/ServerManager.js', () => ({
  ServerManager: {
    instance: {
      reconnectServer,
      reconnectTemporaryServer,
      getOwnerToken,
    },
  },
}));

jest.unstable_mockModule('../dist/logger/index.js', () => ({
  createLogger: () => ({
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    fatal: jest.fn(),
  }),
}));

jest.unstable_mockModule('../dist/repositories/ServerRepository.js', () => ({
  ServerRepository: {
    updateCapabilitiesCache,
  },
}));

const { ServerContext } = await import('../dist/mcp/core/ServerContext.js');
const { ServerStatus } = await import('../dist/types/enums.js');

function serverEntity(overrides = {}) {
  return {
    serverId: 'server-1',
    serverName: 'Server One',
    status: ServerStatus.Online,
    capabilities: '{}',
    allowUserInput: false,
    enabled: true,
    cachedTools: null,
    cachedResources: null,
    cachedResourceTemplates: null,
    cachedPrompts: null,
    ...overrides,
  };
}

describe('ServerContext', () => {
  beforeEach(() => {
    reconnectServer.mockReset();
    reconnectTemporaryServer.mockReset();
    getOwnerToken.mockReset().mockReturnValue('owner-token');
    updateCapabilitiesCache.mockReset().mockResolvedValue(undefined);
  });

  test('keeps temporary capability discovery out of the shared server cache', async () => {
    const context = new ServerContext(serverEntity({
      allowUserInput: true,
      cachedTools: JSON.stringify({ tools: [{ name: 'other-user-tool', inputSchema: {} }] }),
      cachedResources: JSON.stringify({ resources: [{ name: 'other-user-resource', uri: 'resource://other' }] }),
      cachedResourceTemplates: JSON.stringify({ resourceTemplates: [{ name: 'other-user-template', uriTemplate: 'resource://other/{id}' }] }),
      cachedPrompts: JSON.stringify({ prompts: [{ name: 'other-user-prompt' }] }),
    }));
    context.userId = 'user-1';

    expect(context.cachedTools).toBeUndefined();
    expect(context.cachedResources).toBeUndefined();
    expect(context.cachedResourceTemplates).toBeUndefined();
    expect(context.cachedPrompts).toBeUndefined();

    await context.updateTools({ tools: [{ name: 'user-tool', inputSchema: {} }] });
    await context.updateResources({ resources: [{ name: 'user-resource', uri: 'resource://user' }] });
    await context.updateResourceTemplates({ resourceTemplates: [{ name: 'user-template', uriTemplate: 'resource://user/{id}' }] });
    await context.updatePrompts({ prompts: [{ name: 'user-prompt' }] });

    expect(context.tools.tools[0].name).toBe('user-tool');
    expect(context.resources.resources[0].name).toBe('user-resource');
    expect(context.resourceTemplates.resourceTemplates[0].name).toBe('user-template');
    expect(context.prompts.prompts[0].name).toBe('user-prompt');
    expect(updateCapabilitiesCache).not.toHaveBeenCalled();
  });

  test('preserves persistent capability caching for managed servers', async () => {
    const context = new ServerContext(serverEntity({
      cachedTools: JSON.stringify({ tools: [{ name: 'managed-cached-tool', inputSchema: {} }] }),
    }));

    expect(context.cachedTools.tools[0].name).toBe('managed-cached-tool');

    const tools = { tools: [{ name: 'managed-live-tool', inputSchema: {} }] };
    await context.updateTools(tools);

    expect(updateCapabilitiesCache).toHaveBeenCalledWith('server-1', { tools });
  });

  test('normalizes partial capability maps after a configuration update', () => {
    const context = new ServerContext(serverEntity());

    context.updateCapabilitiesConfig(JSON.stringify({ tools: {} }));

    expect(context.capabilitiesConfig).toEqual({ tools: {}, resources: {}, prompts: {} });
    expect(context.getDangerLevel('missing-tool')).toBeUndefined();
    expect(context.getToolDescription('missing-tool')).toBe('');
  });

  test('awaits ping rejection and reconnects regular servers after repeated timeouts', async () => {
    const context = new ServerContext(serverEntity());
    context.timeoutCount = context.maxTimeoutCount - 1;
    context.connection = {
      ping: jest.fn(async () => {
        throw new McpError(ErrorCode.RequestTimeout, 'timed out');
      }),
    };

    await expect(
      context.recordTimeout(new McpError(ErrorCode.RequestTimeout, 'request timed out')),
    ).resolves.toBe(true);

    expect(context.connection.ping).toHaveBeenCalledWith({ timeout: 50000 });
    expect(reconnectServer).toHaveBeenCalledWith(context.serverEntity, 'owner-token');
  });
});
