import { ServerContext } from './ServerContext.js';
import { ServerRepository } from '../../repositories/ServerRepository.js';
import { UserRepository } from '../../repositories/UserRepository.js';
import { DownstreamTransportFactory } from './DownstreamTransportFactory.js';
import { Client, ClientOptions } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ServerAuthType, ServerCategory, ServerStatus } from '../../types/enums.js';
import { Permissions, ServerConfigCapabilities } from '../types/mcp.js';
import { CryptoService } from '../../security/CryptoService.js';
import { AuthStrategyFactory } from '../auth/AuthStrategyFactory.js';
import { PetaAuthStrategy } from '../auth/PetaAuthStrategy.js';
import { AuthError, AuthErrorType } from '../../types/auth.types.js';
import { McpServerCapabilities } from '../types/mcp.js';
import { GlobalRequestRouter } from './GlobalRequestRouter.js';
import { LogService } from '../../log/LogService.js';
import { SessionStore } from './SessionStore.js';
import { ServerLogger } from '../../log/ServerLogger.js';
import { MCPEventLogType } from '../../types/enums.js';
import {
  ToolListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
  ProgressNotificationSchema,
  type ProgressNotification,
  type RequestId,
  type ToolListChangedNotification,
  type ResourceListChangedNotification,
  type PromptListChangedNotification,
  ResourceUpdatedNotificationSchema,
  ResourceUpdatedNotification,
  McpError,
  ErrorCode,
} from '@modelcontextprotocol/sdk/types.js';
import { APP_INFO } from '../../config/config.js';
import { Server, User } from '@prisma/client';
import { ClientSession } from './ClientSession.js';
import { socketNotifier } from '../../socket/SocketNotifier.js';
import { createLogger } from '../../logger/index.js';
import * as path from 'path';
import { resolveHostPath } from '../../utils/DockerHostPathResolver.js';
import { customStdioRunnerService } from './CustomStdioRunnerService.js';
import { IntercomInvalidTokenError } from '../auth/IntercomTokenHelper.js';
import {
  createConnectionStartupDiagnostics,
  formatConnectionDiagnosticError,
  type ConnectionStartupDiagnostics,
} from './ConnectionStartupDiagnostics.js';
import { UserRequestHandler } from '../../user/UserRequestHandler.js';
import type { DownstreamMcpClient } from './DownstreamMcpClient.js';
import { LegacySdkDownstreamClient } from './LegacySdkDownstreamClient.js';
import { ModernHttpDownstreamClient } from './ModernHttpDownstreamClient.js';
import { MODERN_MCP_CONFIG } from '../../config/modernMcp.config.js';
import { sanitizeUrlForLog } from '../../utils/urlUtils.js';

/**
 * Subscription state structure
 */
interface SubscriptionState {
  serverId: string;
  userId?: string;
  resourceUri: string;
  scopeId: string;
  subscribedSessions: Set<string>; // Session IDs subscribed to this resource
  downstreamSubscribed: boolean; // Whether already subscribed to downstream
  downstreamSubscription?: Promise<void>;
}

type DownstreamMcpProtocolPreference = 'auto' | 'legacy' | 'modern';

function createErrorWithCause(message: string, cause: unknown): Error {
  const error = new Error(message);
  (error as Error & { cause?: unknown }).cause = cause;
  return error;
}

/**
 * Global ServerContext manager
 * Manages connections to all downstream servers, shared by all client sessions
 */
export class ServerManager {
  private serverContexts: Map<string, ServerContext> = new Map();
  private serverLoggers: Map<string, ServerLogger> = new Map();
  // Temporary server storage, key format: `${serverId}:${userId}`
  private temporaryServers: Map<string, ServerContext> = new Map();
  private temporaryServerLoggers: Map<string, ServerLogger> = new Map();
  private plannedTransportCloses: WeakSet<object> = new WeakSet();
  private readonly globalRouter: GlobalRequestRouter = GlobalRequestRouter.getInstance();
  private clientOptions: ClientOptions = {
    capabilities: {
      // Shared downstream connections intentionally do not advertise standard reverse-request
      // capabilities such as sampling, roots, or elicitation.
      // sampling: {},
      // roots: { listChanged: true },
      // elicitation: {}
    },
  };

  // Resource subscription state management key: `${scopeId}::${resourceUri}`
  private resourceSubscriptions: Map<string, SubscriptionState> = new Map();

  // Concurrent protection: waiting queues for servers being started
  private serverWaitQueues: Map<string, Promise<ServerContext>> = new Map();

  // Owner token cache (for lazy start)
  private ownerToken?: string;

  // Idle check timer
  private idleCheckTimer?: NodeJS.Timeout;
  private readonly IDLE_CHECK_INTERVAL = 5 * 60 * 1000; // Check every 5 minutes
  private readonly IDLE_TIMEOUT = 5 * 60 * 1000; // 5 minute idle timeout

  // Logger for ServerManager
  private logger = createLogger('ServerManager');

  static readonly instance: ServerManager = new ServerManager();

  private constructor() {
    this.getAllEnabledServers()
      .then((servers) => {
        for (const server of servers) {
          if (server.allowUserInput) {
            continue;
          }

          if (!this.isLazyStartApplicable(server)) {
            continue;
          }

          this.initializeManagedServerContext(server, ServerStatus.Sleeping);
        }
        this.logger.info(
          { count: servers.length },
          'All enabled servers initialized in sleeping state (lazy start enabled)',
        );

        this.startIdleCheck();
      })
      .catch((error) => {
        this.logger.error({ error }, 'Failed to initialize enabled servers in sleeping state');
      });
  }

  /**
   * Set Owner token (called only when Owner accesses API)
   */
  setOwnerToken(token: string): void {
    this.ownerToken = token;
  }

  /**
   * Get Owner token (for lazy start)
   */
  getOwnerToken(): string {
    if (!this.ownerToken) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Owner token not available. Please ensure Owner has accessed the API at least once.',
      );
    }
    return this.ownerToken;
  }

  private ensureServerLogger(serverId: string): void {
    if (!this.serverLoggers.has(serverId)) {
      this.serverLoggers.set(serverId, new ServerLogger(serverId));
    }
  }

  private ensureTemporaryServerLogger(internalKey: string): void {
    if (!this.temporaryServerLoggers.has(internalKey)) {
      this.temporaryServerLoggers.set(internalKey, new ServerLogger(internalKey));
    }
  }

  private initializeManagedServerContext(
    serverEntity: Server,
    status?: ServerStatus,
  ): ServerContext {
    let context = this.serverContexts.get(serverEntity.serverId);
    if (!context) {
      context = new ServerContext(serverEntity);
      this.serverContexts.set(serverEntity.serverId, context);
    } else {
      context.serverEntity = serverEntity;
    }

    this.ensureServerLogger(serverEntity.serverId);

    if (status !== undefined && !context.connection) {
      context.status = status;
    }

    return context;
  }

  private initializeTemporaryServerContext(
    serverEntity: Server,
    userId: string,
    token?: string,
    status?: ServerStatus,
  ): ServerContext {
    const internalKey = `${serverEntity.serverId}:${userId}`;
    let context = this.temporaryServers.get(internalKey);
    if (!context) {
      context = new ServerContext(serverEntity);
      this.temporaryServers.set(internalKey, context);
    } else {
      context.serverEntity = serverEntity;
    }

    context.userId = userId;
    if (token) {
      context.userToken = token;
    }

    this.ensureTemporaryServerLogger(internalKey);

    if (status !== undefined && !context.connection) {
      context.status = status;
    }

    return context;
  }

  private markTransportCloseAsPlanned(context: ServerContext): void {
    if (context.transport && typeof context.transport === 'object') {
      this.plannedTransportCloses.add(context.transport as object);
    }
  }

  private extractSessionIdFromProxyRequestId(proxyRequestId: string): string | undefined {
    const separatorIndex = proxyRequestId.indexOf(':');
    return separatorIndex > 0 ? proxyRequestId.slice(0, separatorIndex) : undefined;
  }

  private isJsonRpcRequestMessage(message: unknown): message is { id: RequestId; method: string } {
    if (typeof message !== 'object' || message === null) {
      return false;
    }

    return (
      'id' in message &&
      'method' in message &&
      typeof (message as { method?: unknown }).method === 'string'
    );
  }

  private wrapTransportWithRequestTracking(
    transport: Transport,
    serverContext: ServerContext,
    client: Client,
  ): Transport {
    const serverId = serverContext.serverEntity.serverId;

    return new Proxy(transport, {
      get: (target, prop, receiver) => {
        if (prop === 'send') {
          return async (message: unknown, options?: TransportSendOptions): Promise<void> => {
            if (
              this.isJsonRpcRequestMessage(message) &&
              typeof options?.relatedRequestId === 'string'
            ) {
              const proxyRequestId = options.relatedRequestId;
              const sessionId = this.extractSessionIdFromProxyRequestId(proxyRequestId);

              if (!sessionId) {
                this.logger.warn(
                  { proxyRequestId, serverId },
                  'Failed to extract sessionId while tracking downstream request',
                );
              } else {
                const proxySession = SessionStore.instance?.getProxySession(sessionId);
                if (proxySession) {
                  proxySession.registerDownstreamRequestId(
                    proxyRequestId,
                    message.id,
                    serverId,
                    client,
                  );
                } else {
                  this.logger.warn(
                    { proxyRequestId, sessionId, serverId },
                    'No ProxySession found while tracking downstream request',
                  );
                }
              }
            }

            await target.send(message as any, options);
          };
        }

        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set: (target, prop, value) => Reflect.set(target, prop, value),
    });
  }

  private async disconnectServerContext(
    context: ServerContext,
    status: ServerStatus,
    logContext: Record<string, unknown>,
  ): Promise<void> {
    context.stopTokenRefresh();
    this.markTransportCloseAsPlanned(context);

    try {
      await context.closeConnection(status);
    } catch (error) {
      this.logger.error({ error, ...logContext }, 'Error closing server connection');
    }

    for (const state of this.resourceSubscriptions.values()) {
      if (state.scopeId === context.id) {
        state.downstreamSubscribed = false;
        state.downstreamSubscription = undefined;
      }
    }
  }

  private async clearIntercomOAuthState(serverContext: ServerContext): Promise<void> {
    const clearedOAuthConfig = {
      accessToken: undefined,
      refreshToken: undefined,
      expiresAt: undefined,
      intercomRegion: undefined,
    };

    if (serverContext.userId) {
      await this.updateUserLaunchConfig(serverContext, clearedOAuthConfig);
      return;
    }

    await this.updateServerLaunchConfig(serverContext, clearedOAuthConfig);
  }

  async handleInvalidIntercomToken(
    serverContext: ServerContext,
    reason?: string,
  ): Promise<void> {
    this.logger.warn(
      {
        serverId: serverContext.serverID,
        serverName: serverContext.serverEntity.serverName,
        userId: serverContext.userId,
        allowUserInput: serverContext.serverEntity.allowUserInput,
        reason,
      },
      'Intercom token invalid, clearing persisted OAuth state',
    );

    if (serverContext.serverEntity.allowUserInput) {
      if (serverContext.userId) {
        try {
          await UserRequestHandler.instance.handleUnconfigureServer(serverContext.userId, {
            serverId: serverContext.serverID,
          });
        } catch (error) {
          this.logger.error(
            {
              error,
              serverId: serverContext.serverID,
              userId: serverContext.userId,
            },
            'Failed to unconfigure user server after Intercom token invalid',
          );
          await this.clearIntercomOAuthState(serverContext);
          await this.disconnectServerContext(serverContext, ServerStatus.Offline, {
            serverId: serverContext.serverID,
            userId: serverContext.userId,
          });
        }
      }
      return;
    }

    await this.clearIntercomOAuthState(serverContext);
    await ServerRepository.disable(serverContext.serverID);
    await this.removeServer(serverContext.serverID);
  }

  private async restoreManagedServerContext(serverId: string): Promise<ServerContext | undefined> {
    const server = await ServerRepository.findByServerId(serverId);
    if (!server || !server.enabled || server.allowUserInput) {
      return undefined;
    }

    const initialStatus = this.isLazyStartApplicable(server)
      ? ServerStatus.Sleeping
      : ServerStatus.Offline;
    return this.initializeManagedServerContext(server, initialStatus);
  }

  private async restoreTemporaryServerContext(
    serverId: string,
    userId: string,
  ): Promise<ServerContext | undefined> {
    const session = SessionStore.instance?.getUserFirstSession(userId);
    if (!session) {
      return undefined;
    }

    const encryptedLaunchConfig = session.launchConfigs[serverId];
    if (!encryptedLaunchConfig) {
      return undefined;
    }

    const server = await ServerRepository.findByServerId(serverId);
    if (!server || !server.enabled || !server.allowUserInput) {
      return undefined;
    }

    const temporaryServerEntity = {
      ...server,
      launchConfig: JSON.stringify(encryptedLaunchConfig),
    };
    const initialStatus = this.isLazyStartApplicable(server)
      ? ServerStatus.Sleeping
      : ServerStatus.Offline;
    return this.initializeTemporaryServerContext(
      temporaryServerEntity,
      userId,
      session.token,
      initialStatus,
    );
  }

  private async restoreServerContext(
    serverId: string,
    userId?: string,
  ): Promise<ServerContext | undefined> {
    if (userId) {
      const temporaryContext = await this.restoreTemporaryServerContext(serverId, userId);
      if (temporaryContext) {
        return temporaryContext;
      }
    }

    return this.restoreManagedServerContext(serverId);
  }

  /**
   * Ensure server is available (lazy start)
   *
   * @param serverId Server ID
   * @param userId User ID (for temporary servers)
   * @returns ServerContext
   */
  async ensureServerAvailable(serverId: string, userId?: string): Promise<ServerContext> {
    let context =
      this.getServerContext(serverId, userId) ??
      (await this.restoreServerContext(serverId, userId));

    if (!context) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Server ${serverId} not found in server contexts`,
      );
    }

    // Case 1: Server is online, update last activity time
    if (context.status === ServerStatus.Online) {
      context.lastActive = Date.now();
      return context;
    }

    let key: string;
    if (context.serverEntity.allowUserInput) {
      key = `${serverId}:${userId}`;
    } else {
      key = serverId;
    }

    // Case 2: Server is starting (another request triggered start), wait for completion
    if (this.serverWaitQueues.has(key)) {
      this.logger.debug({ serverId, userId }, 'Server is starting, waiting for completion');
      return await this.serverWaitQueues.get(key)!;
    }

    // Case 3: Server is sleeping, offline, or doesn't exist - need to start
    if (
      context.status === ServerStatus.Sleeping ||
      context.status === ServerStatus.Offline ||
      (context.status === ServerStatus.Error && this.isLazyStartApplicable(context.serverEntity))
    ) {
      // Create start promise and add to queue (prevent concurrent starts)
      const startPromise = this.wakeupServer(context, userId);
      this.serverWaitQueues.set(key, startPromise);

      try {
        await startPromise;
        context.lastActive = Date.now();
        return context;
      } finally {
        // Clean up queue after start completes
        this.serverWaitQueues.delete(key);
      }
    }

    // Case 4: Server is connecting (not in queue, regular startup flow)
    if (context?.status === ServerStatus.Connecting) {
      this.logger.debug({ serverId, userId }, 'Server is connecting, waiting');
      // Wait for connection to complete
      return await this.waitForServerReady(serverId, userId);
    }

    // Case 5: Server is in error state
    throw new McpError(
      ErrorCode.InvalidParams,
      `Server ${serverId} is in error state: ${context?.lastError || 'Unknown error'}`,
    );
  }

  /**
   * Wake up sleeping server
   */
  private async wakeupServer(context: ServerContext, userId?: string): Promise<ServerContext> {
    const serverId = context.serverEntity.serverId;
    this.logger.info(
      { serverName: context.serverEntity.serverName, serverId, userId },
      'Waking up server from sleep',
    );

    // Check if lazy start is applicable
    if (!this.isLazyStartApplicable(context.serverEntity)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Server ${context.serverEntity.serverName} does not support lazy start`,
      );
    }

    // Get token
    let token: string;
    if (context.serverEntity.allowUserInput) {
      if (!userId) {
        throw new McpError(ErrorCode.InvalidParams, 'User ID is required for temporary servers');
      }
      const session = SessionStore.instance?.getUserFirstSession(userId);
      if (!session) {
        throw new McpError(ErrorCode.InvalidParams, `User ${userId} has no active session`);
      }
      token = session.token;
    } else {
      token = this.getOwnerToken();
    }

    // Start server with error handling
    try {
      await this.createServerConnection(context, token);

      this.logger.info(
        {
          serverId,
          userId,
          from: 'Sleeping',
          to: 'Online',
        },
        'Server woken up successfully',
      );
      return context;
    } catch (error) {
      this.logger.error({ error, serverId, userId }, 'Failed to wake up server');

      if (error instanceof McpError) {
        throw error;
      }

      // Throw error to let caller handle
      throw new McpError(
        ErrorCode.InternalError,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Wait for server to be ready
   */
  private async waitForServerReady(
    serverId: string,
    userId?: string,
    timeoutMs: number = 50000, // 50 second timeout
  ): Promise<ServerContext> {
    const startTime = Date.now();
    const checkInterval = 100; // Check every 100ms

    while (Date.now() - startTime < timeoutMs) {
      const context = this.getServerContext(serverId, userId);

      if (context?.status === ServerStatus.Online) {
        return context;
      }

      if (context?.status === ServerStatus.Error) {
        throw new Error(`Server ${serverId} failed to start: ${context.lastError}`);
      }

      if (context && context.status !== ServerStatus.Connecting && context.lastError) {
        throw new Error(`Server ${serverId} failed to start: ${context.lastError}`);
      }

      // Wait before checking again
      await new Promise((resolve) => setTimeout(resolve, checkInterval));
    }

    throw new Error(`Server ${serverId} startup timeout after ${timeoutMs}ms`);
  }

  /**
   * Check if server is applicable for lazy start
   */
  private isLazyStartApplicable(server: Server): boolean {
    // Global switch check
    const globalEnabled = process.env.LAZY_START_ENABLED !== 'false'; // Default enabled
    if (!globalEnabled) {
      return false;
    }

    // Server-specific disable
    if (!server.lazyStartEnabled) {
      return false;
    }

    // // Only applicable for stdio type
    // return server.transportType === 'stdio';
    return true;
  }

  private injectOAuthTokenEnv(
    authType: ServerAuthType,
    launchConfig: Record<string, any>,
    accessToken: string,
  ): void {
    switch (authType) {
      case ServerAuthType.GoogleAuth:
      case ServerAuthType.GoogleCalendarAuth:
      case ServerAuthType.GmailAuth:
      case ServerAuthType.GoogleDocsAuth:
      case ServerAuthType.GoogleSheetsAuth:
      case ServerAuthType.GoogleFormsAuth:
      case ServerAuthType.FigmaAuth:
      case ServerAuthType.GithubAuth:
      case ServerAuthType.CanvaAuth:
      case ServerAuthType.HubSpotAuth:
      case ServerAuthType.SlackAuth:
        launchConfig.env = {
          ...launchConfig.env,
          accessToken: accessToken,
        };
        break;

      case ServerAuthType.ZendeskAuth: {
        let zendeskSubdomain = launchConfig.env?.zendeskSubdomain;
        if (!zendeskSubdomain) {
          throw new Error(
            '[ServerManager] Missing zendeskSubdomain for server auth type ZendeskAuth',
          );
        }

        zendeskSubdomain = zendeskSubdomain.replace('https://', '').replace('.zendesk.com', '');
        launchConfig.env = {
          ...launchConfig.env,
          zendeskSubdomain: zendeskSubdomain,
          accessToken: accessToken,
        };
        break;
      }

      case ServerAuthType.NotionAuth:
        launchConfig.env = {
          ...launchConfig.env,
          notionToken: accessToken,
        };
        break;

      case ServerAuthType.PipedriveAuth: {
        const apiDomain = launchConfig.oauth?.apiDomain;
        if (!apiDomain || typeof apiDomain !== 'string') {
          throw new Error('[ServerManager] Missing apiDomain for server auth type PipedriveAuth');
        }

        launchConfig.env = {
          ...launchConfig.env,
          apiDomain: apiDomain,
          accessToken: accessToken,
        };
        break;
      }

      case ServerAuthType.IntercomAuth: {
        let intercomRegion: string = launchConfig.oauth?.intercomRegion;
        if (!intercomRegion || typeof intercomRegion !== 'string' || !["US", "EU", "AU"].includes(intercomRegion)) {
          intercomRegion = "US";
        }

        launchConfig.env = {
          ...launchConfig.env,
          accessToken: accessToken,
          intercomRegion: intercomRegion,
        };
        break;
      }

      default:
        break;
    }
  }

  /**
   * Start idle check timer
   */
  private startIdleCheck(): void {
    this.idleCheckTimer = setInterval(() => {
      this.checkIdleServers();
    }, this.IDLE_CHECK_INTERVAL);

    this.logger.info('Idle check timer started');
  }

  /**
   * Check and sleep idle servers
   */
  private async checkIdleServers(): Promise<void> {
    const now = Date.now();
    const serversToSleep: ServerContext[] = [];

    // Check normal servers
    for (const context of this.serverContexts.values()) {
      if (this.shouldSleep(context, now)) {
        serversToSleep.push(context);
      }
    }

    // Check temporary servers
    for (const context of this.temporaryServers.values()) {
      if (this.shouldSleep(context, now)) {
        serversToSleep.push(context);
      }
    }

    // Sleep idle servers
    for (const context of serversToSleep) {
      await this.sleepServer(context);
    }

    if (serversToSleep.length > 0) {
      this.logger.info({ count: serversToSleep.length }, 'Idle servers put to sleep');
    }
  }

  /**
   * Determine if server should sleep
   */
  private shouldSleep(context: ServerContext, now: number): boolean {
    // Only online servers can sleep
    if (context.status !== ServerStatus.Online) {
      return false;
    }

    // Check if lazy start is enabled
    if (!this.isLazyStartApplicable(context.serverEntity)) {
      return false;
    }

    if (context.serverEntity.transportType !== 'stdio') {
      return false;
    }

    // Check if exceeded idle time
    const idleTime = now - context.lastActive;
    return idleTime >= this.IDLE_TIMEOUT;
  }

  /**
   * Sleep server
   */
  private async sleepServer(context: ServerContext): Promise<void> {
    try {
      this.logger.info(
        {
          serverName: context.serverEntity.serverName,
          userId: context.userId,
          idleTime: (Date.now() - context.lastActive) / 1000 + ' seconds',
          from: 'Online',
          to: 'Sleeping',
        },
        'Putting server to sleep',
      );

      await this.disconnectServerContext(context, ServerStatus.Sleeping, {
        serverId: context.serverEntity.serverId,
        userId: context.userId,
      });

      this.logger.info(
        {
          serverName: context.serverEntity.serverName,
          userId: context.userId,
          status: 'Sleeping',
        },
        'Server transitioned to sleeping state',
      );
    } catch (error) {
      this.logger.error(
        { error, serverName: context.serverEntity.serverName },
        'Failed to put server to sleep',
      );
    }
  }

  /**
   * Stop idle check (called on shutdown)
   */
  private stopIdleCheck(): void {
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = undefined;
      this.logger.info('Idle check timer stopped');
    }
  }

  /**
   * Get server context
   */
  getServerContext(serverID: string, userId?: string): ServerContext | undefined {
    const serverContext = this.serverContexts.get(serverID);
    if (serverContext) {
      return serverContext;
    }
    if (userId) {
      return this.getTemporaryServer(serverID, userId);
    }
    return undefined;
  }

  getServerContextByID(id: string): ServerContext | undefined {
    return Array.from(this.serverContexts.values()).find((context) => context.id === id);
  }

  /**
   * Get all servers
   */
  async getAllServers(): Promise<Server[]> {
    return await ServerRepository.findAll();
  }

  async getAllEnabledServers(): Promise<Server[]> {
    return await ServerRepository.findEnabled();
  }

  /**
   * Get all available server IDs
   */
  getAvailableServers(): ServerContext[] {
    const availableServers = this.getAvailableServersFromServerContexts();
    const temporaryServers = this.getAvailableServersFromTemporaryServers();
    return [...availableServers, ...temporaryServers];
  }

  // get all available servers from serverContexts
  getAvailableServersFromServerContexts(): ServerContext[] {
    return Array.from(this.serverContexts.values()).filter(
      (context) =>
        context.status === ServerStatus.Online || context.status === ServerStatus.Sleeping,
    );
  }

  // get all available servers from temporaryServers
  getAvailableServersFromTemporaryServers(): ServerContext[] {
    return Array.from(this.temporaryServers.values()).filter(
      (context) =>
        context.status === ServerStatus.Online || context.status === ServerStatus.Sleeping,
    );
  }

  getUserAvailableServers(user: User): ServerContext[] {
    const permissions = JSON.parse(user.permissions) as Permissions;
    const availableServers = this.getAvailableServers();
    const result: ServerContext[] = [];
    for (const server of availableServers) {
      const enabled =
        permissions[server.serverEntity.serverId]?.enabled ?? false;
      if (!enabled) {
        continue;
      }
      if (server.serverEntity.allowUserInput && server.userId !== user.userId) {
        continue;
      }
      result.push(server);
    }
    return result;
  }

  getAvailableServersCapabilities(): McpServerCapabilities {
    const capabilities: McpServerCapabilities = {};
    for (const context of this.getAvailableServers()) {
      const mcpCaps = context.getMcpCapabilities();
      if (context.serverEntity.allowUserInput) {
        mcpCaps.tools = {};
        mcpCaps.resources = {};
        mcpCaps.prompts = {};
        mcpCaps.configured = true;
      }
      capabilities[context.serverID] = mcpCaps;
    }
    return capabilities;
  }

  /**
   * Add new server connection
   */
  async addServer(serverEntity: Server, token: string): Promise<ServerContext> {
    let context = this.serverContexts.get(serverEntity.serverId);
    if (context) {
      this.logger.debug({ serverName: serverEntity.serverName }, 'Server already exists');

      if (context.serverEntity.launchConfig !== serverEntity.launchConfig) {
        await this.disconnectServerContext(context, ServerStatus.Offline, {
          serverId: serverEntity.serverId,
        });
        context.clearError();
        context.clearTimeout();
      }

      context.serverEntity = serverEntity;
      if (context.status === ServerStatus.Online || context.status === ServerStatus.Connecting) {
        return context;
      }
    }
    context = this.initializeManagedServerContext(serverEntity);

    await this.createServerConnection(context, token);
    return context;
  }

  addSleepingServer(server: Server): ServerContext | undefined {
    if (server.allowUserInput) {
      return undefined;
    }

    if (!this.isLazyStartApplicable(server)) {
      return undefined;
    }

    if (this.serverContexts.has(server.serverId)) {
      return this.serverContexts.get(server.serverId)!;
    }

    return this.initializeManagedServerContext(server, ServerStatus.Sleeping);
  }

  /**
   * Remove server connection
   */
  async removeServer(serverID: string): Promise<ServerContext | undefined> {
    const serverContext = this.serverContexts.get(serverID);
    if (serverContext) {
      // Log ServerClose event (1311) before cleanup
      const serverLogger = this.serverLoggers.get(serverID);
      if (serverLogger) {
        await serverLogger.logServerLifecycle({
          action: MCPEventLogType.ServerClose,
        });
      }

      await this.disconnectServerContext(serverContext, ServerStatus.Offline, { serverID });

      this.serverContexts.delete(serverID);
      this.serverLoggers.delete(serverID); // Clean up ServerLogger
      this.logger.info({ serverID }, 'Server context removed');
      return serverContext;
    } else {
      return undefined;
    }
  }

  /**
   * Disconnect and reconnect server (for API key change)
   */
  async reconnectServer(serverEntity: Server, token: string): Promise<ServerContext> {
    let serverContext = this.serverContexts.get(serverEntity.serverId);
    if (serverContext) {
      await this.disconnectServerContext(serverContext, ServerStatus.Offline, {
        serverId: serverEntity.serverId,
      });
      serverContext.clearError();
      serverContext.clearTimeout();
    }
    serverContext = this.initializeManagedServerContext(serverEntity);
    serverContext.clearError();
    serverContext.clearTimeout();

    await this.createServerConnection(serverContext, token);

    this.logger.info(
      { serverName: serverEntity.serverName },
      'Server reconnected with new API key',
    );
    return serverContext;
  }

  async reconnectTemporaryServer(
    serverEntity: Server,
    userId: string,
    token: string,
  ): Promise<ServerContext> {
    const serverId = serverEntity.serverId;
    let serverContext = this.getTemporaryServer(serverId, userId);
    if (serverContext) {
      await this.disconnectServerContext(serverContext, ServerStatus.Offline, {
        serverId,
        userId,
      });
      serverContext.clearError();
      serverContext.clearTimeout();
    }
    serverContext = this.initializeTemporaryServerContext(serverEntity, userId, token);
    serverContext.clearError();
    serverContext.clearTimeout();

    await this.createServerConnection(serverContext, token);
    return serverContext;
  }

  /**
   * Update server configuration
   */
  async updateServerCapabilitiesConfig(
    serverId: string,
    capabilities: string,
  ): Promise<{ toolsChanged: boolean; resourcesChanged: boolean; promptsChanged: boolean }> {
    const currentContext = this.serverContexts.get(serverId);

    if (!currentContext) {
      return { toolsChanged: false, resourcesChanged: false, promptsChanged: false };
    }

    // Get current server configuration for comparison
    const currentServerEntity = currentContext.serverEntity;
    if (currentServerEntity.capabilities === capabilities) {
      return { toolsChanged: false, resourcesChanged: false, promptsChanged: false };
    }

    try {
      const newCapabilitiesConfig = JSON.parse(capabilities) as ServerConfigCapabilities;
      if (!newCapabilitiesConfig.tools) {
        newCapabilitiesConfig.tools = {};
      }
      if (!newCapabilitiesConfig.resources) {
        newCapabilitiesConfig.resources = {};
      }
      if (!newCapabilitiesConfig.prompts) {
        newCapabilitiesConfig.prompts = {};
      }
      const oldCapabilitiesConfig = currentContext.capabilitiesConfig;
      if (!oldCapabilitiesConfig.tools) {
        oldCapabilitiesConfig.tools = {};
      }
      if (!oldCapabilitiesConfig.resources) {
        oldCapabilitiesConfig.resources = {};
      }
      if (!oldCapabilitiesConfig.prompts) {
        oldCapabilitiesConfig.prompts = {};
      }

      const { toolsChanged, resourcesChanged, promptsChanged } =
        currentContext.isCapabilityChanged(newCapabilitiesConfig);
      currentContext.lastSync = new Date();
      currentContext.updateCapabilitiesConfig(capabilities);
      return { toolsChanged, resourcesChanged, promptsChanged };
    } catch (error) {
      this.logger.error({ error, serverId }, 'Failed to update server configuration');
      return { toolsChanged: true, resourcesChanged: true, promptsChanged: true };
    }
  }

  /**
   * Create server connection
   */
  private async createServerConnection(serverContext: ServerContext, token: string): Promise<void> {
    if (serverContext.status === ServerStatus.Online) {
      return;
    } else if (serverContext.status === ServerStatus.Connecting) {
      return;
    }

    const serverEntity: Server = serverContext.serverEntity;
    let startupDiagnostics: ConnectionStartupDiagnostics | undefined;
    let runnerStartupFailureMessage: string | undefined;
    let startupPhaseActive = true;

    try {
      serverContext.status = ServerStatus.Connecting;
      serverContext.userToken = token;

      // 1. Parse launch_config
      const baseLaunchConfig = await this.decryptLaunchConfig(token, serverEntity);

      const launchConfig: Record<string, any> = JSON.parse(baseLaunchConfig);

      // 2. Initialize authentication (handle OAuth token)
      await this.initializeAuthentication(serverContext, launchConfig, token);

      const category = serverContext.serverEntity.category;
      switch (category) {
        case ServerCategory.RestApi: {
          if (
            !serverEntity.configTemplate ||
            serverEntity.configTemplate.trim() === '' ||
            serverEntity.configTemplate.trim() === '{}'
          ) {
            throw new Error(
              `[ServerManager] Missing configTemplate for server ${serverEntity.serverId}`,
            );
          }
          const config = JSON.parse(serverEntity.configTemplate);
          config.apis[0].auth = launchConfig.auth;
          delete launchConfig.auth;
          launchConfig.env ??= {
            type: 'none',
          };
          launchConfig.env.GATEWAY_CONFIG = JSON.stringify(config);
          break;
        }
        case ServerCategory.Skills:
          // Rewrite ./skills/<serverId> volume paths to host-absolute paths when running inside Docker
          await this.resolveSkillsVolumeMounts(launchConfig);
          break;
        default:
          break;
      }

      const { launchConfig: resolvedLaunchConfig, runnerMetadata, runnerEnvironment } =
        customStdioRunnerService.resolveLaunchPlan(serverEntity, launchConfig);
      if (runnerMetadata) {
        this.logger.info(
          {
            serverId: serverEntity.serverId,
            runnerImage: runnerMetadata.runnerImage,
          },
          'CustomStdio command wrapped to runner container',
        );
      }

      const initialTransportType = DownstreamTransportFactory.detectTransportType(resolvedLaunchConfig);
      const protocolPreference = this.resolveDownstreamProtocolPreference(resolvedLaunchConfig);
      if (protocolPreference === 'modern' && initialTransportType !== 'http') {
        throw new Error(`launchConfig.mcpProtocol=modern is only supported for HTTP downstream servers`);
      }

      if (
        initialTransportType === 'http' &&
        protocolPreference !== 'legacy' &&
        MODERN_MCP_CONFIG.downstreamEnabled
      ) {
        try {
          await this.createModernHttpServerConnection(serverContext, resolvedLaunchConfig);
          startupPhaseActive = false;
          startupDiagnostics?.deactivate();
          return;
        } catch (error) {
          if (protocolPreference === 'modern' || this.isModernProtocolError(error)) {
            throw error;
          }
          this.logger.warn(
            { error, serverId: serverEntity.serverId, url: sanitizeUrlForLog(resolvedLaunchConfig.url) },
            'Modern HTTP downstream probe failed, falling back to legacy transport',
          );
        }
      } else if (protocolPreference === 'modern' && !MODERN_MCP_CONFIG.downstreamEnabled) {
        throw new Error('launchConfig.mcpProtocol=modern requires MCP_2026_DOWNSTREAM_ENABLED=true');
      }

      // 4. Create transport using dynamic transport factory
      let { transport: rawTransport, transportType } =
        await DownstreamTransportFactory.create(resolvedLaunchConfig);
      const runnerExecutionTrace = runnerMetadata
        ? customStdioRunnerService.attachExecutionTrace(rawTransport, runnerEnvironment)
        : undefined;

      // 5. Create MCP client
      let client = new Client(
        {
          name: APP_INFO.name,
          version: APP_INFO.version,
        },
        this.clientOptions,
      );
      let transport = this.wrapTransportWithRequestTracking(rawTransport, serverContext, client);
      startupDiagnostics = createConnectionStartupDiagnostics(transport, client);

      const attachTransportCloseHandler = (trackedTransport: Transport) => {
        trackedTransport.onclose = () => {
          this.logger.warn({ serverName: serverEntity.serverName }, 'Transport closed');

          if (this.plannedTransportCloses.has(trackedTransport as object)) {
            this.plannedTransportCloses.delete(trackedTransport as object);
            this.logger.debug(
              { serverId: serverEntity.serverId },
              'Ignoring planned transport close',
            );
            return;
          }

          if (serverContext.transport && serverContext.transport !== trackedTransport) {
            this.logger.debug(
              { serverId: serverEntity.serverId },
              'Ignoring stale transport close event',
            );
            return;
          }

          const affectedSessions =
            SessionStore.instance?.getSessionsUsingServer(serverEntity.serverId) ?? [];
          let closeErrorMessage = 'Transport closed by server';
          let preferredCloseMessage: string | undefined;
          if (runnerMetadata && runnerExecutionTrace) {
            const runnerFailure = customStdioRunnerService.buildFailureDetails(
              serverEntity.serverId,
              runnerMetadata,
              runnerExecutionTrace,
            );
            if (runnerFailure) {
              closeErrorMessage = runnerFailure.message;
              preferredCloseMessage = runnerFailure.message;
              this.logger.error(
                {
                  serverId: serverEntity.serverId,
                  runnerImage: runnerMetadata.runnerImage,
                  category: runnerFailure.category,
                  reason: runnerFailure.reason,
                  exitCode: runnerExecutionTrace.exitCode,
                  signal: runnerExecutionTrace.signal,
                  stderrTail: runnerFailure.stderrSummary,
                },
                'CustomStdio runner process exited',
              );
            }
          }

          if (startupPhaseActive) {
            startupDiagnostics?.captureClose(closeErrorMessage);
          }
          this.recordServerStartupError(
            serverContext,
            closeErrorMessage,
            preferredCloseMessage ??
              (startupPhaseActive ? startupDiagnostics?.getPreferredMessage() : undefined),
          );

          const shouldPreserveContext =
            this.isLazyStartApplicable(serverEntity) && serverEntity.enabled;
          const nextStatus = shouldPreserveContext ? ServerStatus.Sleeping : ServerStatus.Error;
          serverContext.stopTokenRefresh();
          serverContext.clearConnectionState(nextStatus);

          this.notifyUsersOfServerChange(serverEntity.serverId, affectedSessions, 'server_error', {
            toolsChanged: !shouldPreserveContext && (serverContext.tools?.tools?.length ?? 0) > 0,
            resourcesChanged:
              !shouldPreserveContext && (serverContext.resources?.resources?.length ?? 0) > 0,
            promptsChanged:
              !shouldPreserveContext && (serverContext.prompts?.prompts?.length ?? 0) > 0,
          });
        };
      };

      attachTransportCloseHandler(transport);

      // 6. Establish connection
      try {
        await client.connect(transport);
      } catch (error) {
        if (DownstreamTransportFactory.canFallbackHttpToSse(resolvedLaunchConfig, transportType)) {
          this.logger.warn(
            { error, serverId: serverEntity.serverId, url: sanitizeUrlForLog(resolvedLaunchConfig.url) },
            'Streamable HTTP connection failed, trying SSE fallback',
          );

          this.plannedTransportCloses.add(transport as object);
          try {
            await transport.close();
          } catch (closeError) {
            this.logger.debug(
              { error: closeError, serverId: serverEntity.serverId },
              'Failed to close failed HTTP transport before SSE fallback',
            );
          }

          rawTransport = DownstreamTransportFactory.createSSEFallbackTransport(resolvedLaunchConfig);
          transportType = 'sse';
          client = new Client(
            {
              name: APP_INFO.name,
              version: APP_INFO.version,
            },
            this.clientOptions,
          );
          transport = this.wrapTransportWithRequestTracking(rawTransport, serverContext, client);
          startupDiagnostics = createConnectionStartupDiagnostics(transport, client);
          attachTransportCloseHandler(transport);

          try {
            await client.connect(transport);
          } catch (fallbackError) {
            throw createErrorWithCause(
              `Streamable HTTP connection failed and SSE fallback also failed: ${formatConnectionDiagnosticError(fallbackError)}`,
              fallbackError,
            );
          }
        } else if (runnerMetadata && runnerExecutionTrace) {
          const runnerFailure = customStdioRunnerService.buildFailureDetails(
            serverEntity.serverId,
            runnerMetadata,
            runnerExecutionTrace,
            error,
          );
          if (runnerFailure) {
            this.logger.error(
              {
                serverId: serverEntity.serverId,
                runnerImage: runnerMetadata.runnerImage,
                category: runnerFailure.category,
                reason: runnerFailure.reason,
                exitCode: runnerExecutionTrace.exitCode,
                signal: runnerExecutionTrace.signal,
                stderrTail: runnerFailure.stderrSummary,
              },
              'CustomStdio runner failed during startup',
            );
            runnerStartupFailureMessage = runnerFailure.message;
            throw createErrorWithCause(runnerFailure.message, error);
          }
        }
        throw error;
      }
      this.logger.info({ serverName: serverEntity.serverName }, 'Connection established');
      // Cache the transport that actually connected. Auto-detected HTTP may fall back to SSE.
      if (!serverEntity.transportType || serverEntity.transportType !== transportType) {
        await ServerRepository.update(serverEntity.serverId, { transportType });
        serverEntity.transportType = transportType;

        this.logger.info(
          { serverId: serverEntity.serverId, transportType },
          'Transport type detected and cached',
        );
      }

      if (
        serverEntity.category === ServerCategory.CustomRemote ||
        serverEntity.category === ServerCategory.CustomStdio
      ) {
        const serverInfo = client.getServerVersion();
        if (serverInfo?.name && serverEntity.serverName.trim() === '') {
          let name = serverInfo.name.trim();
          if (serverEntity.allowUserInput) {
            name += ' Personal';
          }

          await ServerRepository.update(serverEntity.serverId, {
            serverName: name,
          });
          serverEntity.serverName = name;
        }
      }

      const downstreamClient = new LegacySdkDownstreamClient(client);

      // 7. Register downstream notifications that remain supported in shared session mode.
      this.registerDownstreamNotificationHandlers(downstreamClient, serverContext);

      await client.ping({ timeout: 5000 });

      // 7. Save connection to context
      serverContext.connection = downstreamClient;
      serverContext.transport = transport;

      // 8. Get server capabilities
      await this.updateServerCapabilities(serverContext);
      serverContext.status = ServerStatus.Online;
      serverContext.clearError();
      serverContext.clearTimeout();
      startupPhaseActive = false;
      startupDiagnostics.deactivate();
      this.logger.info({ serverName: serverEntity.serverName }, 'Server connection established');

      // 9. Log ServerInit event (1310)
      const serverLogger = this.serverLoggers.get(serverEntity.serverId);
      if (serverLogger) {
        await serverLogger.logServerLifecycle({
          action: MCPEventLogType.ServerInit,
        });
      }
    } catch (error) {
      const formattedError = formatConnectionDiagnosticError(error);
      const preferredErrorMessage =
        runnerStartupFailureMessage ??
        startupDiagnostics?.getPreferredMessage(error) ??
        formattedError;
      const errorToThrow =
        error instanceof Error && error.message === preferredErrorMessage
          ? error
          : createErrorWithCause(preferredErrorMessage, error);

      this.logger.warn(
        {
          error: errorToThrow,
          serverName: serverEntity.serverName,
          diagnostics: startupDiagnostics?.getSnapshot(error),
        },
        'Server startup failed',
      );
      serverContext.stopTokenRefresh();
      serverContext.clearConnectionState(
        this.isLazyStartApplicable(serverEntity) ? ServerStatus.Sleeping : ServerStatus.Error,
      );
      this.recordServerStartupError(serverContext, preferredErrorMessage);
      startupPhaseActive = false;
      startupDiagnostics?.deactivate();

      throw errorToThrow;
    }
  }

  private resolveDownstreamProtocolPreference(launchConfig: Record<string, any>): DownstreamMcpProtocolPreference {
    const value = launchConfig.mcpProtocol ?? 'auto';
    if (value === 'auto' || value === 'legacy' || value === 'modern') {
      return value;
    }
    throw new Error(`Invalid launchConfig.mcpProtocol: ${String(value)}. Expected auto, legacy, or modern.`);
  }

  private isModernProtocolError(error: unknown): boolean {
    return error instanceof McpError && [-32020, -32021, -32022].includes(error.code);
  }

  private async createModernHttpServerConnection(
    serverContext: ServerContext,
    launchConfig: Record<string, any>,
  ): Promise<void> {
    const serverEntity = serverContext.serverEntity;
    const client = await ModernHttpDownstreamClient.connect({
      url: new URL(launchConfig.url),
      headers: {
        ...launchConfig.headers,
        ...(serverContext.getCurrentToken()
          ? { Authorization: `Bearer ${serverContext.getCurrentToken()}` }
          : {}),
      },
      timeoutMs: launchConfig.timeout,
    });

    if (!serverEntity.transportType || serverEntity.transportType !== 'http') {
      await ServerRepository.update(serverEntity.serverId, { transportType: 'http' });
      serverEntity.transportType = 'http';
    }

    if (
      serverEntity.category === ServerCategory.CustomRemote ||
      serverEntity.category === ServerCategory.CustomStdio
    ) {
      const serverInfo = client.getServerVersion();
      if (serverInfo?.name && serverEntity.serverName.trim() === '') {
        let name = serverInfo.name.trim();
        if (serverEntity.allowUserInput) {
          name += ' Personal';
        }

        await ServerRepository.update(serverEntity.serverId, { serverName: name });
        serverEntity.serverName = name;
      }
    }

    serverContext.connection = client;
    serverContext.transport = undefined;
    this.registerDownstreamNotificationHandlers(client, serverContext);
    await this.updateServerCapabilities(serverContext);
    serverContext.status = ServerStatus.Online;
    serverContext.clearError();
    serverContext.clearTimeout();

    const serverLogger = this.serverLoggers.get(serverEntity.serverId);
    if (serverLogger) {
      await serverLogger.logServerLifecycle({ action: MCPEventLogType.ServerInit });
    }

    this.logger.info(
      { serverName: serverEntity.serverName, protocolEra: 'modern', transportType: 'http' },
      'Modern HTTP downstream server connection established',
    );
  }

  private recordServerStartupError(
    serverContext: ServerContext,
    primaryMessage?: string,
    preferredMessage?: string,
  ): void {
    const nextMessage = preferredMessage ?? primaryMessage;
    if (!nextMessage || nextMessage.trim() === '') {
      return;
    }

    if (serverContext.lastError === nextMessage) {
      return;
    }

    serverContext.recordError(nextMessage);
  }

  async updateServerCapabilities(serverContext: ServerContext): Promise<void> {
    if (!serverContext.connection) {
      return;
    }

    const client = serverContext.connection;
    let supportsResourceSubscriptions = false;

    if (serverContext.serverEntity.allowUserInput) {
      serverContext.tools = undefined;
      serverContext.resources = undefined;
      serverContext.resourceTemplates = undefined;
      serverContext.prompts = undefined;
    }

    try {
      const capabilities = client.getServerCapabilities();

      if (capabilities) {
        supportsResourceSubscriptions = capabilities.resources?.subscribe === true;
        serverContext.updateCapabilities(capabilities);

        const serverCapabilities = serverContext.capabilitiesConfig;
        const toolsEmpty = Object.keys(serverCapabilities.tools ?? {}).length === 0;
        const resourcesEmpty = Object.keys(serverCapabilities.resources ?? {}).length === 0;
        const promptsEmpty = Object.keys(serverCapabilities.prompts ?? {}).length === 0;

        if (capabilities.tools?.listChanged === true) {
          client.setNotificationHandler(
            ToolListChangedNotificationSchema,
            async (notification: ToolListChangedNotification) => {
              try {
                const tools = await client.listTools();
                await serverContext.updateTools(tools);
                this.globalRouter.handleToolsListChanged(serverContext.serverEntity.serverId);

                if (serverContext.userId == null) {
                  try {
                    const { discoveryIndexBuilder } =
                      await import('../services/DiscoveryIndexBuilder.js');
                    await discoveryIndexBuilder.invalidateServer(serverContext.serverEntity.serverId);
                  } catch (err) {
                    this.logger.warn(
                      { error: err, serverId: serverContext.serverEntity.serverId },
                      'Failed to invalidate discovery catalog',
                    );
                  }
                }

                // Log ServerCapabilityUpdate (1313)
                const serverLogger = this.serverLoggers.get(serverContext.serverEntity.serverId);
                if (serverLogger) {
                  await serverLogger.logServerCapabilityUpdate({
                    requestParams: {
                      type: 'tools/listChanged',
                      toolsCount: tools.tools?.length || 0,
                    },
                  });
                }
              } catch (error) {
                await serverContext.recordTimeout(error);
                this.logger.warn(
                  { error, serverName: serverContext.serverEntity.serverName },
                  'Failed to get tools',
                );
              }
            },
          );
        }

        if (capabilities.resources?.listChanged === true) {
          client.setNotificationHandler(
            ResourceListChangedNotificationSchema,
            async (notification: ResourceListChangedNotification) => {
              try {
                const resources = await client.listResources();
                await serverContext.updateResources(resources);
                const resourceTemplates = await client.listResourceTemplates();
                await serverContext.updateResourceTemplates(resourceTemplates);
                this.globalRouter.handleResourcesListChanged(serverContext.serverEntity.serverId);

                // Log ServerCapabilityUpdate (1313)
                const serverLogger = this.serverLoggers.get(serverContext.serverEntity.serverId);
                if (serverLogger) {
                  await serverLogger.logServerCapabilityUpdate({
                    requestParams: {
                      type: 'resources/listChanged',
                      resourcesCount: resources.resources?.length || 0,
                    },
                  });
                }
              } catch (error) {
                await serverContext.recordTimeout(error);
                this.logger.warn(
                  { error, serverName: serverContext.serverEntity.serverName },
                  'Failed to get resources',
                );
              }
            },
          );
        }

        if (capabilities.resources?.subscribe === true) {
          client.setNotificationHandler(
            ResourceUpdatedNotificationSchema,
            async (notification: ResourceUpdatedNotification) => {
              this.globalRouter.handleResourceUpdated(
                serverContext.serverEntity.serverId,
                notification,
                serverContext.id,
              );
            },
          );
        }

        if (capabilities.prompts?.listChanged === true) {
          client.setNotificationHandler(
            PromptListChangedNotificationSchema,
            async (notification: PromptListChangedNotification) => {
              try {
                const prompts = await client.listPrompts();
                await serverContext.updatePrompts(prompts);
                this.globalRouter.handlePromptsListChanged(serverContext.serverEntity.serverId);

                // Log ServerCapabilityUpdate (1313)
                const serverLogger = this.serverLoggers.get(serverContext.serverEntity.serverId);
                if (serverLogger) {
                  await serverLogger.logServerCapabilityUpdate({
                    requestParams: {
                      type: 'prompts/listChanged',
                      promptsCount: prompts.prompts?.length || 0,
                    },
                  });
                }
              } catch (error) {
                await serverContext.recordTimeout(error);
                this.logger.warn(
                  { error, serverName: serverContext.serverEntity.serverName },
                  'Failed to get prompts',
                );
              }
            },
          );
        }

        try {
          const tools = await client.listTools();
          if (tools) {
            await serverContext.updateTools(tools);

            if (serverContext.userId == null) {
              try {
                const { discoveryIndexBuilder } = await import('../services/DiscoveryIndexBuilder.js');
                await discoveryIndexBuilder.invalidateServer(serverContext.serverEntity.serverId);
              } catch (err) {
                this.logger.warn(
                  { error: err, serverId: serverContext.serverEntity.serverId },
                  'Failed to rebuild discovery catalog after initial tools load',
                );
              }
            }
          }
        } catch (error) {
          this.logger.warn(
            { error, serverName: serverContext.serverEntity.serverName },
            'Failed to get tools',
          );
        }

        try {
          if (capabilities.resources) {
            const resources = await client.listResources();
            await serverContext.updateResources(resources);

            const resourceTemplates = await client.listResourceTemplates();
            await serverContext.updateResourceTemplates(resourceTemplates);
          }
        } catch (error) {
          this.logger.warn(
            { error, serverName: serverContext.serverEntity.serverName },
            'Failed to get resources',
          );
        }

        try {
          if (capabilities.prompts) {
            const prompts = await client.listPrompts();
            if (prompts) {
              await serverContext.updatePrompts(prompts);
            }
          }
        } catch (error) {
          this.logger.warn(
            { error, serverName: serverContext.serverEntity.serverName },
            'Failed to get prompts',
          );
        }

        if (toolsEmpty && resourcesEmpty && promptsEmpty) {
          const configTemplateValue = serverContext.serverEntity.configTemplate?.trim();
          if (configTemplateValue) {
            try {
              const template = JSON.parse(configTemplateValue);
              const config = template?.toolDefaultConfig;
              if (config !== undefined) {
                const defaultConfig = typeof config === 'string' ? JSON.parse(config) : config;
                serverContext.updateCapabilitiesConfig(
                  JSON.stringify({ tools: defaultConfig, resources: {}, prompts: {} }),
                );
              }
            } catch (error) {
              this.logger.error({ error }, 'Invalid configTemplate JSON');
            }
          }

          const newCapabilities = serverContext.getMcpCapabilities();

          if (serverContext.serverEntity.allowUserInput) {
            if (serverContext.userId) {
              const user = await UserRepository.findById(serverContext.userId);
              if (user) {
                const userPreferences = JSON.parse(user.userPreferences || '{}');
                if (userPreferences[serverContext.serverID] == null) {
                  userPreferences[serverContext.serverID] = newCapabilities;
                  await UserRepository.updateUserPreferences(serverContext.userId, userPreferences);
                }
              }
            }
          } else {
            await ServerRepository.updateCapabilities(
              serverContext.serverID,
              JSON.stringify({
                tools: newCapabilities.tools,
                resources: newCapabilities.resources,
                prompts: newCapabilities.prompts,
              }),
            );
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        { error, serverName: serverContext.serverEntity.serverName },
        'Failed to get capabilities',
      );
    }

    if (supportsResourceSubscriptions) {
      await this.restoreResourceSubscriptions(serverContext, client);
    }
  }

  /**
   * Initialize authentication (handle different authentication methods based on authType)
   */
  private async initializeAuthentication(
    serverContext: ServerContext,
    launchConfig: Record<string, any>,
    token: string,
  ): Promise<void> {
    const category = serverContext.serverEntity.category;
    if (category !== ServerCategory.Template) {
      return;
    }

    const authType = serverContext.serverEntity.authType;
    const usePetaOauthConfig = serverContext.serverEntity.usePetaOauthConfig;

    // For testing the temporary block
    if (
      usePetaOauthConfig &&
      serverContext.serverEntity.authType !== ServerAuthType.ApiKey
    ) {
      const initialToken = await this.initializePetaAuth(serverContext, launchConfig, token);
      this.injectOAuthTokenEnv(authType, launchConfig, initialToken);
      delete launchConfig.oauth;

      this.logger.info(
        {
          serverName: serverContext.serverEntity.serverName,
          usePetaOauthConfig,
        },
        'OAuth initialized with Peta config',
      );
      return;
    }

    switch (authType) {
      case ServerAuthType.GoogleAuth:
      case ServerAuthType.GoogleCalendarAuth:
      case ServerAuthType.GmailAuth:
      case ServerAuthType.GoogleDocsAuth:
      case ServerAuthType.GoogleSheetsAuth:
      case ServerAuthType.GoogleFormsAuth:
      case ServerAuthType.NotionAuth:
      case ServerAuthType.FigmaAuth:
      case ServerAuthType.GithubAuth:
      case ServerAuthType.CanvaAuth:
      case ServerAuthType.ZendeskAuth:
      case ServerAuthType.PipedriveAuth:
      case ServerAuthType.HubSpotAuth:
      case ServerAuthType.IntercomAuth:
      case ServerAuthType.SlackAuth:
        serverContext.userToken = token;
        await this.initializeOAuthWithRefresh(serverContext, launchConfig);
        break;

      case ServerAuthType.ApiKey:
        // API Key doesn't need special handling, just pass through
        break;

      default:
        this.logger.warn(
          {
            authType: serverContext.serverEntity.authType,
            serverName: serverContext.serverEntity.serverName,
          },
          'Unknown auth type',
        );
    }
  }

  /**
   * Initialize OAuth authentication that uses refresh tokens
   */
  private async initializeOAuthWithRefresh(
    serverContext: ServerContext,
    launchConfig: Record<string, any>,
  ): Promise<void> {
    const authType = serverContext.serverEntity.authType;

    // 1. Verify OAuth configuration exists
    if (
      !launchConfig.oauth?.clientId ||
      !launchConfig.oauth?.clientSecret ||
      !launchConfig.oauth?.refreshToken
    ) {
      throw new Error(
        `[ServerManager] Missing OAuth configuration for server ${serverContext.serverID}. Required: clientId, clientSecret, refreshToken`,
      );
    }

    if (
      [ServerAuthType.ZendeskAuth].includes(authType) &&
      (!launchConfig.oauth.tokenUrl || typeof launchConfig.oauth.tokenUrl !== 'string')
    ) {
      throw new Error(
        `[ServerManager] Missing OAuth tokenUrl for server ${serverContext.serverID} (ZendeskAuth)`,
      );
    }

    if (
      authType === ServerAuthType.PipedriveAuth &&
      (!launchConfig.oauth.apiDomain || typeof launchConfig.oauth.apiDomain !== 'string')
    ) {
      throw new Error(
        `[ServerManager] Missing OAuth apiDomain for server ${serverContext.serverID} (PipedriveAuth)`
      );
    }

    // 2. Create authentication strategy
    const authStrategy = AuthStrategyFactory.create(
      serverContext.serverEntity.authType,
      launchConfig.oauth,
    );

    if (!authStrategy) {
      throw new Error(
        `[ServerManager] Failed to create auth strategy for server ${serverContext.serverID}`,
      );
    }

    // 3. Start token refresh and get initial token
    let initialToken: string;
    try {
      initialToken = await serverContext.startTokenRefresh(authStrategy);
    } catch (error) {
      if (error instanceof IntercomInvalidTokenError) {
        await this.handleInvalidIntercomToken(serverContext, error.message);
      }
      throw error;
    }

    // 4. Inject access token into environment variables (don't pass OAuth config)
    this.injectOAuthTokenEnv(serverContext.serverEntity.authType, launchConfig, initialToken);

    // 5. Remove oauth config (don't pass to downstream server)
    delete launchConfig.oauth;

    this.logger.info(
      {
        serverName: serverContext.serverEntity.serverName,
        authType: serverContext.serverEntity.authType,
      },
      'OAuth initialized',
    );
  }

  private async initializePetaAuth(
    serverContext: ServerContext,
    launchConfig: Record<string, any>,
    token: string,
  ): Promise<string> {
    if (!launchConfig.oauth?.clientId) {
      throw new Error(
        `[ServerManager] Missing OAuth configuration for server ${serverContext.serverID}. Required: clientId`,
      );
    }

    const authStrategy = new PetaAuthStrategy({
      userToken: token,
      server: serverContext.serverEntity,
      clientId: launchConfig.oauth.clientId,
      key: launchConfig.oauth.key,
      accessToken: launchConfig.oauth.accessToken,
      expiresAt: launchConfig.oauth.expiresAt,
    });

    return await serverContext.startTokenRefresh(authStrategy);
  }

  /**
   * Update OAuth configuration for regular server
   *
   * Used to update OAuth configuration stored in server.launchConfig
   * Supports complete OAuth configuration updates (accessToken, refreshToken, expiresAt, etc.)
   * Only for regular Server, temporary Server uses updateUserLaunchConfig()
   *
   * @param serverContext Regular server context (must have userToken)
   * @param oauthConfig OAuth configuration object (can include accessToken, refreshToken, expiresAt, etc.)
   */
  async updateServerLaunchConfig(serverContext: ServerContext, oauthConfig: any): Promise<void> {
    try {
      const serverId = serverContext.serverID;
      const serverEntity = serverContext.serverEntity;
      const userToken = serverContext.userToken ?? this.ownerToken;

      // 1. Check if userToken exists
      if (!userToken) {
        this.logger.warn(
          { serverId, serverName: serverEntity.serverName },
          'No userToken available for OAuth config update',
        );
        return;
      }

      // 2. Decrypt launchConfig
      const decryptedLaunchConfig = await CryptoService.decryptDataFromString(
        serverEntity.launchConfig,
        userToken,
      );
      const launchConfig = JSON.parse(decryptedLaunchConfig);

      // 3. Check if oauth config exists
      if (!launchConfig.oauth) {
        launchConfig.oauth = {};
      }

      // 4. Update complete oauth config
      // Use spread operator to merge update (compatible with different types of OAuth config)
      launchConfig.oauth = {
        ...launchConfig.oauth,
        ...oauthConfig,
      };

      this.logger.debug(
        {
          serverId,
          serverName: serverEntity.serverName,
          hasAccessToken: !!oauthConfig.accessToken,
          hasRefreshToken: !!oauthConfig.refreshToken,
          hasExpiresAt: !!oauthConfig.expiresAt,
          expiresAt: oauthConfig.expiresAt ? new Date(oauthConfig.expiresAt).toISOString() : 'N/A',
        },
        'Updating OAuth config in server launchConfig',
      );

      // 5. Re-encrypt launchConfig
      const updatedLaunchConfigStr = JSON.stringify(launchConfig);
      const encryptedLaunchConfigData = await CryptoService.encryptData(
        updatedLaunchConfigStr,
        userToken,
      );

      // 6. Serialize encrypted data to string
      const encryptedLaunchConfig = JSON.stringify(encryptedLaunchConfigData);

      // 7. Save to database
      const updatedServer = await ServerRepository.updateLaunchConfig(
        serverId,
        encryptedLaunchConfig,
      );

      // 8. Update serverEntity in memory
      serverContext.serverEntity = updatedServer;

      this.logger.info(
        {
          serverId,
          serverName: serverEntity.serverName,
          updatedFields: Object.keys(oauthConfig).join(', '),
        },
        'Server OAuth config updated successfully',
      );
    } catch (error) {
      this.logger.error(
        { error, serverId: serverContext.serverID },
        'Failed to update server OAuth config',
      );
      // Don't throw error to avoid interrupting token refresh flow
    }
  }

  /**
   * Update user's launchConfig (for temporary Server OAuth configuration updates)
   *
   * This method is used to update individual user's Server configuration, including accessToken, refreshToken, expiresAt
   * Temporary Server configuration is stored in user.launchConfigs, requiring complete flow of decrypt, update, encrypt, save
   *
   * @param serverContext Temporary Server context (must have userId and userToken)
   * @param oauthConfig New OAuth configuration (includes accessToken, refreshToken, expiresAt)
   */
  async updateUserLaunchConfig(serverContext: ServerContext, oauthConfig: any): Promise<void> {
    try {
      const userId = serverContext.userId;
      const serverId = serverContext.serverID;
      const userToken = serverContext.userToken;

      // 1. Validate parameters
      if (!userId || !userToken) {
        this.logger.warn(
          { serverId, userId },
          'Missing userId or userToken for user launch config update',
        );
        return;
      }

      // 2. Read user from database
      const user = await UserRepository.findById(userId);
      if (!user) {
        this.logger.warn({ userId }, 'User not found for launch config update');
        return;
      }

      // 3. Parse launchConfigs
      const launchConfigs = JSON.parse(user.launchConfigs || '{}');

      // 4. Decrypt this server's launchConfig
      const encryptedConfig = launchConfigs[serverId];
      if (!encryptedConfig) {
        this.logger.warn({ serverId, userId }, 'Server config not found in user launchConfigs');
        return;
      }

      const decryptedStr = await CryptoService.decryptDataFromString(
        JSON.stringify(encryptedConfig),
        userToken,
      );
      const launchConfig = JSON.parse(decryptedStr);

      // 5. Update oauth configuration
      if (!launchConfig.oauth) {
        launchConfig.oauth = {};
      }

      launchConfig.oauth = {
        ...launchConfig.oauth,
        ...oauthConfig,
      };

      this.logger.debug(
        {
          serverId,
          userId,
          hasAccessToken: !!oauthConfig.accessToken,
          expiresAt: oauthConfig.expiresAt ? new Date(oauthConfig.expiresAt).toISOString() : 'N/A',
        },
        'Updating OAuth config in launchConfig',
      );

      // 6. Re-encrypt
      const encryptedData = await CryptoService.encryptData(
        JSON.stringify(launchConfig),
        userToken,
      );

      // 7. Update launchConfigs
      launchConfigs[serverId] = encryptedData;

      // 8. Save to database
      await UserRepository.updateLaunchConfigs(userId, launchConfigs);

      // 9. Synchronously update all sessions for this user (refer to src/user/UserRequestHandler.ts :262-266)
      const launchConfigsStr = JSON.stringify(launchConfigs);
      if (SessionStore.instance) {
        const userSessions = SessionStore.instance.getUserSessions(userId);
        for (const session of userSessions) {
          session.launchConfigs = launchConfigsStr;
        }

        this.logger.debug(
          { serverId, userId, sessionCount: userSessions.length },
          'Synced launchConfigs to user sessions',
        );
      }

      this.logger.info({ serverId, userId }, 'User launch config updated with new OAuth tokens');
    } catch (error) {
      this.logger.error(
        {
          error,
          serverId: serverContext.serverID,
          userId: serverContext.userId,
        },
        'Failed to update user launch config',
      );
      // Don't throw error to avoid interrupting token refresh flow
    }
  }

  async decryptLaunchConfig(token: string, serverEntity: Server): Promise<string> {
    const serverName = serverEntity.serverName;
    try {
      // Decrypt launch config
      const launchConfig = await CryptoService.decryptDataFromString(
        serverEntity.launchConfig, // encrypted launch config
        token, // rawBase64 key
      );

      return launchConfig;
    } catch (error) {
      throw new AuthError(
        AuthErrorType.INVALID_TOKEN,
        `Failed to decrypt launch config for server ${serverName}`,
        'owner',
        error,
      );
    }
  }

  async connectAllServers(token: string): Promise<{
    successServers: { serverId: string; serverName: string; proxyId: number }[];
    failedServers: { serverId: string; serverName: string; proxyId: number }[];
  }> {
    // Create connections for all serverContexts concurrently
    const connectPromises: Promise<Server>[] = [];
    const initializationFailures: Server[] = [];

    const enabledServers = await this.getAllEnabledServers();
    const contexts: ServerContext[] = [];
    for (const server of enabledServers) {
      if (server.allowUserInput) {
        continue;
      }
      try {
        const context = this.serverContexts.get(server.serverId);
        if (
          context?.status === ServerStatus.Online ||
          context?.status === ServerStatus.Connecting
        ) {
          continue;
        }
        const serverContext = this.initializeManagedServerContext(server);
        serverContext.clearError();
        serverContext.clearTimeout();

        // Check if lazy start is applicable
        if (this.isLazyStartApplicable(server)) {
          // Initialize in Sleeping state, don't start
          serverContext.status = ServerStatus.Sleeping;
          this.logger.info(
            { serverId: server.serverId, serverName: server.serverName },
            'Server initialized in sleeping state (lazy start enabled)',
          );
          continue;
        }

        // Not applicable for lazy start, will start normally
        contexts.push(serverContext);
        this.logger.info({ serverName: server.serverName }, 'Server context initialized');
      } catch (error) {
        initializationFailures.push(server);
        this.logger.error({ error, serverName: server.serverName }, 'Failed to initialize server');
      }
    }

    for (const serverContext of contexts) {
      connectPromises.push(
        this.createServerConnection(serverContext, token)
          .then(() => serverContext.serverEntity),
      );
    }
    const results = await Promise.allSettled(connectPromises);
    // Return list of successful and failed servers
    const successServers = results
      .filter((result) => result.status === 'fulfilled')
      .map((result) => result.value);
    const failedServers = [
      ...initializationFailures,
      ...results
        .map((result, index) => result.status === 'rejected' ? contexts[index].serverEntity : undefined)
        .filter((server): server is Server => server !== undefined),
    ];
    return {
      successServers: successServers.map((server) => ({
        serverId: server.serverId,
        serverName: server.serverName,
        proxyId: server.proxyId,
      })),
      failedServers: failedServers.map((server) => ({
        serverId: server.serverId,
        serverName: server.serverName,
        proxyId: server.proxyId,
      })),
    };
  }

  /**
   * Register downstream notification handlers that remain supported in shared session mode.
   * Standard reverse requests such as sampling/roots/elicitation are intentionally unsupported.
   */
  private registerDownstreamNotificationHandlers(client: DownstreamMcpClient, serverContext: ServerContext): void {
    const router = this.globalRouter;
    const serverId = serverContext.serverEntity.serverId;
    this.logger.info(
      { serverId },
      'Registered downstream notification handlers (reverse requests remain unsupported)',
    );

    // Shared downstream connections do not route server-initiated cancellation upstream.
    // Register progress notification handler from server
    client.setNotificationHandler(
      ProgressNotificationSchema,
      async (notification: ProgressNotification) => {
        const { progressToken } = notification.params;
        if (typeof progressToken !== 'string') {
          this.logger.warn(
            { serverId, progressToken },
            'Dropping downstream progress notification with non-string token',
          );
          return;
        }

        const sessionId = this.extractSessionIdFromProxyRequestId(progressToken);
        if (!sessionId) {
          this.logger.warn(
            { serverId, progressToken },
            'Dropping downstream progress notification with invalid proxy request id',
          );
          return;
        }

        const proxySession = SessionStore.instance?.getProxySession(sessionId);
        if (!proxySession) {
          this.logger.warn(
            { serverId, sessionId, progressToken },
            'No ProxySession found for downstream progress notification',
          );
          return;
        }

        if (!proxySession.hasTrackedProgressToken(progressToken)) {
          this.logger.warn(
            { serverId, sessionId, progressToken },
            'Dropping downstream progress notification with unknown proxy request id',
          );
          return;
        }

        try {
          await proxySession.forwardProgressToClient(notification);
        } catch (error) {
          this.logger.error(
            { error, serverId, sessionId, progressToken },
            'Failed to forward progress from server',
          );
        }
      },
    );

    client.setNotificationHandler(
      ResourceUpdatedNotificationSchema,
      async (notification: ResourceUpdatedNotification) => {
        this.logger.debug({ serverId }, 'Server sent resource updated notification');

        router.handleResourceUpdated(serverId, notification, serverContext.id);
      },
    );
  }

  async notifyUsersOfServerChange(
    serverId: string,
    affectedSessions: ClientSession[],
    changeType: string,
    changed: { toolsChanged: boolean; resourcesChanged: boolean; promptsChanged: boolean },
  ): Promise<void> {
    try {
      this.logger.info({ serverId, changeType, changed }, 'Notifying users of server change');

      socketNotifier.notifyUserPermissionChangedByServer(serverId);

      if (affectedSessions.length === 0) {
        this.logger.debug({ serverId }, 'No affected sessions for server');
        return;
      }

      if (!changed.toolsChanged && !changed.resourcesChanged && !changed.promptsChanged) {
        return;
      }

      for (const session of affectedSessions) {
        try {
          if (changed.toolsChanged) {
            session.sendToolListChanged();
          }
          if (changed.resourcesChanged) {
            session.sendResourceListChanged();
          }
          if (changed.promptsChanged) {
            session.sendPromptListChanged();
          }
        } catch (error) {
          this.logger.error({ error, sessionId: session.sessionId }, 'Failed to notify session');
        }
      }

      this.logger.info(
        { serverId, changeType, sessionCount: affectedSessions.length },
        'Notified sessions about server change',
      );
    } catch (error) {
      this.logger.error(
        { error, serverId, changeType, changed },
        'Failed to notify users of server change',
      );
    }
  }

  /**
   * Health check all servers
   */
  async healthCheck(): Promise<{ [serverID: string]: ServerStatus }> {
    const results: { [serverID: string]: ServerStatus } = {};
    const servers = await this.getAllServers();
    for (const server of servers) {
      const context = this.serverContexts.get(server.serverId);
      if (context) {
        results[server.serverId] = context.status;
        continue;
      } else {
        results[server.serverId] = ServerStatus.Offline;
      }
    }

    return results;
  }

  async getAllServersStatus(): Promise<{ [serverId: string]: string }> {
    const results: { [serverId: string]: string } = {};
    const servers = await this.getAllServers();
    for (const server of servers) {
      if (server.allowUserInput) {
        const contexts = Array.from(this.temporaryServers.values()).filter(
          (context) => context.serverEntity.serverId === server.serverId,
        );
        if (contexts.length > 0) {
          const statusCount: { [key: string]: number } = {};
          for (const context of contexts) {
            statusCount[context.status.toString()] =
              (statusCount[context.status.toString()] || 0) + 1;
          }
          results[server.serverId] = Object.entries(statusCount)
            .map(([status, count]) => `${ServerStatus[Number.parseInt(status)]}(${count})`)
            .join(', ');
        } else {
          results[server.serverId] = ServerStatus[ServerStatus.Offline];
        }
      } else {
        const context = this.serverContexts.get(server.serverId);
        if (context) {
          results[server.serverId] = ServerStatus[context.status];
          continue;
        } else {
          results[server.serverId] = ServerStatus[ServerStatus.Offline];
        }
      }
    }

    return results;
  }

  /**
   * Aggregate resource subscription (reference counting)
   *
   * @param serverId Server ID
   * @param resourceUri Original resource URI (without prefix)
   * @param sessionId Session ID
   */
  private buildResourceSubscriptionKey(scopeId: string, resourceUri: string): string {
    return `${scopeId}::${resourceUri}`;
  }

  private findServerContextByScopeId(scopeId: string): ServerContext | undefined {
    for (const context of this.serverContexts.values()) {
      if (context.id === scopeId) {
        return context;
      }
    }

    for (const context of this.temporaryServers.values()) {
      if (context.id === scopeId) {
        return context;
      }
    }

    return undefined;
  }

  private async restoreResourceSubscriptions(
    serverContext: ServerContext,
    client: DownstreamMcpClient,
  ): Promise<void> {
    for (const state of this.resourceSubscriptions.values()) {
      if (
        state.scopeId !== serverContext.id ||
        state.subscribedSessions.size === 0 ||
        state.downstreamSubscribed ||
        state.downstreamSubscription
      ) {
        continue;
      }

      state.downstreamSubscribed = false;
      const subscription = client.subscribeResource({ uri: state.resourceUri })
        .then(() => {
          if (state.downstreamSubscription === subscription) {
            state.downstreamSubscribed = true;
          }
        })
        .finally(() => {
          if (state.downstreamSubscription === subscription) {
            state.downstreamSubscription = undefined;
          }
        });
      state.downstreamSubscription = subscription;
      await subscription;
    }
  }

  private findResourceSubscriptionEntry(
    serverId: string,
    resourceUri: string,
    userId: string,
    scopeId?: string,
  ): [string, SubscriptionState] | undefined {
    if (scopeId) {
      const subscriptionKey = this.buildResourceSubscriptionKey(scopeId, resourceUri);
      const state = this.resourceSubscriptions.get(subscriptionKey);
      if (state) {
        return [subscriptionKey, state];
      }
    }

    const exactUserMatch = Array.from(this.resourceSubscriptions.entries()).find(
      ([, state]) =>
        state.serverId === serverId && state.resourceUri === resourceUri && state.userId === userId,
    );
    if (exactUserMatch) {
      return exactUserMatch;
    }

    return Array.from(this.resourceSubscriptions.entries()).find(
      ([, state]) =>
        state.serverId === serverId &&
        state.resourceUri === resourceUri &&
        state.userId === undefined,
    );
  }

  private async unsubscribeResourceState(
    subscriptionKey: string,
    state: SubscriptionState,
    sessionId: string,
  ): Promise<void> {
    state.subscribedSessions.delete(sessionId);

    if (state.subscribedSessions.size === 0 && state.downstreamSubscription) {
      await state.downstreamSubscription.catch(() => undefined);
    }

    if (state.subscribedSessions.size === 0) {
      const serverContext = this.findServerContextByScopeId(state.scopeId);
      if (state.downstreamSubscribed && serverContext?.connection) {
        try {
          await serverContext.connection.unsubscribeResource({
            uri: state.resourceUri,
          });

          this.logger.info({ subscriptionKey }, 'Unsubscribed from downstream resource');
        } catch (error) {
          this.logger.error(
            { error, subscriptionKey },
            'Failed to unsubscribe from downstream resource',
          );
        }
      }

      this.resourceSubscriptions.delete(subscriptionKey);
    }

    this.logger.info(
      { subscriptionKey, remainingSubscribers: state.subscribedSessions.size },
      'Unsubscription successful',
    );
  }

  async subscribeResource(
    serverId: string,
    resourceUri: string,
    sessionId: string,
    userId: string,
  ): Promise<void> {
    const serverContext = this.getServerContext(serverId, userId);
    if (serverContext?.capabilities?.resources?.subscribe !== true) {
      this.logger.debug({ serverId }, 'Server does not support resource subscription');
      return;
    }

    const subscriptionKey = this.buildResourceSubscriptionKey(serverContext.id, resourceUri);
    this.logger.debug({ subscriptionKey, sessionId }, 'Subscribe request');

    // Get or create subscription state
    let state = this.resourceSubscriptions.get(subscriptionKey);
    if (!state) {
      state = {
        serverId,
        userId: serverContext.userId,
        resourceUri,
        scopeId: serverContext.id,
        subscribedSessions: new Set(),
        downstreamSubscribed: false,
      };
      this.resourceSubscriptions.set(subscriptionKey, state);
    }

    const sessionAlreadySubscribed = state.subscribedSessions.has(sessionId);
    if (sessionAlreadySubscribed && state.downstreamSubscribed) {
      this.logger.debug({ sessionId, subscriptionKey }, 'Session already subscribed');
      return;
    }

    if (!sessionAlreadySubscribed) {
      state.subscribedSessions.add(sessionId);
    }

    // If this is the first subscription, send subscription request to downstream
    if (!state.downstreamSubscribed) {
      if (!serverContext || !serverContext.connection) {
        throw new Error(`Server ${serverId} not available for subscription`);
      }

      try {
        if (!state.downstreamSubscription) {
          const subscription = serverContext.connection.subscribeResource({ uri: resourceUri })
            .then(() => {
              if (state.downstreamSubscription === subscription) {
                state.downstreamSubscribed = true;
              }
            })
            .finally(() => {
              if (state.downstreamSubscription === subscription) {
                state.downstreamSubscription = undefined;
              }
            });
          state.downstreamSubscription = subscription;
        }
        await state.downstreamSubscription;
        this.logger.info({ subscriptionKey }, 'Subscribed to downstream resource');
      } catch (error) {
        if (!sessionAlreadySubscribed) {
          state.subscribedSessions.delete(sessionId);
        }
        if (state.subscribedSessions.size === 0) {
          this.resourceSubscriptions.delete(subscriptionKey);
        }
        throw error;
      }
    }

    this.logger.info(
      { subscriptionKey, subscriberCount: state.subscribedSessions.size },
      'Subscription successful',
    );
  }

  /**
   * Aggregate resource unsubscription (reference counting)
   *
   * @param serverId Server ID
   * @param resourceUri Original resource URI (without prefix)
   * @param sessionId Session ID
   */
  async unsubscribeResource(
    serverId: string,
    resourceUri: string,
    sessionId: string,
    userId: string,
  ): Promise<void> {
    const serverContext = this.getServerContext(serverId, userId);
    const entry = this.findResourceSubscriptionEntry(
      serverId,
      resourceUri,
      userId,
      serverContext?.id,
    );
    if (!entry) {
      this.logger.debug({ serverId, resourceUri, sessionId, userId }, 'No subscription found');
      return;
    }

    const [subscriptionKey, state] = entry;
    this.logger.debug({ subscriptionKey, sessionId }, 'Unsubscribe request');
    await this.unsubscribeResourceState(subscriptionKey, state, sessionId);
  }

  /**
   * Get resource subscribers for a specific downstream scope
   */
  getResourceSubscribersForScope(scopeId: string, resourceUri: string): Set<string> {
    const state = this.resourceSubscriptions.get(
      this.buildResourceSubscriptionKey(scopeId, resourceUri),
    );
    return state ? state.subscribedSessions : new Set();
  }

  getResourceSubscribersForServer(serverId: string, resourceUri: string): Set<string> {
    const subscribers = new Set<string>();

    for (const state of this.resourceSubscriptions.values()) {
      if (state.serverId === serverId && state.resourceUri === resourceUri) {
        for (const sessionId of state.subscribedSessions) {
          subscribers.add(sessionId);
        }
      }
    }

    return subscribers;
  }

  /**
   * Clean up all subscriptions for a session
   *
   * @param sessionId Session ID
   */
  async cleanupSessionSubscriptions(sessionId: string, userId: string): Promise<void> {
    this.logger.debug({ sessionId }, 'Cleaning up subscriptions for session');

    const unsubscribePromises: Promise<void>[] = [];

    for (const [subscriptionKey, state] of this.resourceSubscriptions.entries()) {
      if (state.subscribedSessions.has(sessionId)) {
        unsubscribePromises.push(this.unsubscribeResourceState(subscriptionKey, state, sessionId));
      }
    }

    await Promise.all(unsubscribePromises);
    this.logger.info(
      { sessionId, subscriptionCount: unsubscribePromises.length },
      'Cleaned up subscriptions for session',
    );
  }

  /**
   * Close all server connections
   */
  async shutdown(): Promise<void> {
    // Stop idle check timer
    this.stopIdleCheck();

    const closePromises = Array.from(this.serverContexts.values()).map(async (context) => {
      await this.disconnectServerContext(context, ServerStatus.Offline, {
        serverName: context.serverEntity.serverName,
      });
    });

    const closeTemporaryPromises = Array.from(this.temporaryServers.values()).map(
      async (context) => {
        await this.disconnectServerContext(context, ServerStatus.Offline, {
          serverName: context.serverEntity.serverName,
          userId: context.userId,
        });
      },
    );

    await Promise.all([...closePromises, ...closeTemporaryPromises]);
    this.serverContexts.clear();
    this.serverLoggers.clear();
    this.temporaryServers.clear();
    this.temporaryServerLoggers.clear();
    this.resourceSubscriptions.clear(); // Clean up subscription state
    this.serverWaitQueues.clear();
    this.logger.info('All server connections closed');
  }

  // ==================== Temporary Server Management Methods ====================

  /**
   * Create temporary server
   * @param serverId Original serverId
   * @param userId User ID
   * @param serverEntity Server entity (for creating ServerContext)
   * @param token User token (for decrypting launchConfig)
   * @returns ServerContext
   */
  async createTemporaryServer(
    userId: string,
    serverEntity: Server,
    token: string,
    sleep: boolean = false,
  ): Promise<ServerContext> {
    const serverId = serverEntity.serverId;
    const internalKey = `${serverId}:${userId}`;

    // Check if already exists
    if (this.temporaryServers.has(internalKey)) {
      const existingContext = this.temporaryServers.get(internalKey)!;
      existingContext.serverEntity = serverEntity;
      existingContext.userToken = token;
      if (existingContext.status === ServerStatus.Online) {
        return existingContext;
      }
    }

    const serverContext = this.initializeTemporaryServerContext(serverEntity, userId, token);

    const hasUserScopedCatalog =
      serverContext.tools !== undefined ||
      serverContext.resources !== undefined ||
      serverContext.resourceTemplates !== undefined ||
      serverContext.prompts !== undefined;

    if (sleep && this.isLazyStartApplicable(serverEntity) && hasUserScopedCatalog) {
      serverContext.status = ServerStatus.Sleeping;
    } else {
      // A new temporary context cannot use the template row's shared cache. Connect once to
      // discover this user's catalog; later idle sleeps retain that catalog in this context.
      await this.createServerConnection(serverContext, token);
    }

    this.logger.info({ internalKey, status: serverContext.status }, 'Temporary server created');
    return serverContext;
  }

  /**
   * Get user's temporary server
   * @param serverId Original serverId
   * @param userId User ID
   * @returns ServerContext or undefined
   */
  getTemporaryServer(serverId: string, userId: string): ServerContext | undefined {
    const internalKey = `${serverId}:${userId}`;
    return this.temporaryServers.get(internalKey);
  }

  /**
   * Get all temporary servers for a template
   * @param serverId Template serverId
   * @returns ServerContext[]
   */
  getTemporaryServers(serverId: string): ServerContext[] {
    return Array.from(this.temporaryServers.values()).filter(
      (context) => context.serverEntity.serverId === serverId,
    );
  }

  /**
   * Get temporary server
   * @param id Temporary serverId
   * @param userId User ID
   * @returns ServerContext or undefined
   */
  getTemporaryServerContextByID(id: string, userId: string): ServerContext | undefined {
    return Array.from(this.temporaryServers.values()).find(
      (context) => context.id === id && context.userId === userId,
    );
  }

  /**
   * Get all temporary servers for user
   * @param userId User ID
   * @returns Map<serverId, ServerContext>
   */
  getUserTemporaryServers(userId: string): Map<string, ServerContext> {
    const result = new Map<string, ServerContext>();
    for (const [key, connection] of this.temporaryServers) {
      if (key.endsWith(`:${userId}`)) {
        const serverId = key.substring(0, key.lastIndexOf(':'));
        result.set(serverId, connection);
      }
    }
    return result;
  }

  /**
   * Close user's specified temporary server
   * @param serverId Original serverId
   * @param userId User ID
   */
  async closeTemporaryServer(serverId: string, userId: string): Promise<ServerContext | undefined> {
    const internalKey = `${serverId}:${userId}`;
    const serverContext = this.temporaryServers.get(internalKey);

    if (serverContext) {
      // Log ServerClose event
      const serverLogger = this.temporaryServerLoggers.get(internalKey);
      if (serverLogger) {
        await serverLogger.logServerLifecycle({
          action: MCPEventLogType.ServerClose,
        });
      }

      await this.disconnectServerContext(serverContext, ServerStatus.Offline, { internalKey });

      this.temporaryServers.delete(internalKey);
      this.temporaryServerLoggers.delete(internalKey);
      this.logger.info({ internalKey }, 'Temporary server closed');
      return serverContext;
    }
    return undefined;
  }

  /**
   * Close all temporary servers for user
   * @param userId User ID
   */
  async closeUserTemporaryServers(userId: string): Promise<void> {
    const keysToDelete: string[] = [];

    for (const key of this.temporaryServers.keys()) {
      if (key.endsWith(`:${userId}`)) {
        keysToDelete.push(key);
      }
    }

    await Promise.all(
      keysToDelete.map(async (key) => {
        const serverContext = this.temporaryServers.get(key);
        if (serverContext) {
          // Log ServerClose event
          const serverLogger = this.temporaryServerLoggers.get(key);
          if (serverLogger) {
            await serverLogger.logServerLifecycle({
              action: MCPEventLogType.ServerClose,
            });
          }

          await this.disconnectServerContext(serverContext, ServerStatus.Offline, { key });

          this.temporaryServers.delete(key);
          this.temporaryServerLoggers.delete(key);
        }
      }),
    );

    this.logger.info({ userId }, 'All temporary servers closed for user');
  }

  /**
   * Close all temporary servers based on a template
   * @param serverId Template serverId
   */
  async closeAllTemporaryServersByTemplate(serverId: string): Promise<void> {
    const keysToDelete: string[] = [];
    const prefix = `${serverId}:`;

    for (const key of this.temporaryServers.keys()) {
      if (key.startsWith(prefix)) {
        keysToDelete.push(key);
      }
    }

    await Promise.all(
      keysToDelete.map(async (key) => {
        const serverContext = this.temporaryServers.get(key);
        if (serverContext) {
          // Log ServerClose event
          const serverLogger = this.temporaryServerLoggers.get(key);
          if (serverLogger) {
            await serverLogger.logServerLifecycle({
              action: MCPEventLogType.ServerClose,
            });
          }

          await this.disconnectServerContext(serverContext, ServerStatus.Offline, { key });

          this.temporaryServers.delete(key);
          this.temporaryServerLoggers.delete(key);
        }
      }),
    );

    this.logger.info({ serverId }, 'All temporary servers closed for template');
  }

  /**
   * When peta-core runs inside Docker, rewrite relative ./skills/<id> volume mount
   * sources in a Docker-based launchConfig to host-absolute paths.
   *
   * The Docker daemon always interprets bind-mount sources relative to the host
   * filesystem, so a relative path like "./skills/myServer" that exists only
   * inside the peta-core container will not be found by the daemon.
   *
   * We query the Docker socket to discover the host-side path that is mounted
   * at /data/skills (the peta-core container mount point), then substitute that
   * host path into any child-container volume args that target /app/skills.
   *
   * Note: We use the fixed mount point /data/skills for the Docker socket lookup,
   * independent of SKILLS_CONFIG.SKILLS_DIR, because these are two separate
   * concerns: the mount point is determined by docker-compose, while SKILLS_DIR
   * controls where the application reads/writes files.
   *
   * This is a no-op on macOS/Windows native installs, or when the Docker socket
   * is not available.
   */
  private async resolveSkillsVolumeMounts(launchConfig: Record<string, any>): Promise<void> {
    // Only applies to stdio-style Docker invocations
    if (launchConfig.command !== 'docker' || !Array.isArray(launchConfig.args)) {
      return;
    }

    // Only needed when peta-core itself is running inside Docker
    if (process.env.PETA_CORE_IN_DOCKER !== 'true') {
      return;
    }

    // peta-core container mount used to resolve host absolute path.
    const CORE_CONTAINER_SKILLS_MOUNT = '/data/skills';
    // Child skillsmcp container destination mount.
    const CHILD_CONTAINER_SKILLS_MOUNT = '/app/skills';

    const hostSkillsDir = await resolveHostPath(CORE_CONTAINER_SKILLS_MOUNT);
    if (!hostSkillsDir) {
      // Not in Docker, socket unavailable, or mount not found – leave args unchanged
      return;
    }

    this.logger.debug(
      {
        containerMount: CORE_CONTAINER_SKILLS_MOUNT,
        childMount: CHILD_CONTAINER_SKILLS_MOUNT,
        hostSkillsDir,
      },
      'Rewriting skills volume mount paths to host-absolute paths',
    );

    launchConfig.args = (launchConfig.args as string[]).map((arg) =>
      this.rewriteSkillsVolumeArg(arg, CHILD_CONTAINER_SKILLS_MOUNT, hostSkillsDir),
    );
  }

  /**
   * Rewrite a single Docker volume argument if its destination matches the
   * skills directory.
   *
   * Handles the standard bind-mount format:  <source>:<destination>[:<options>]
   * Rewrites recognized source prefixes to the resolved host skills path.
   */
  private rewriteSkillsVolumeArg(
    arg: string,
    childContainerSkillsDir: string,
    hostSkillsDir: string,
  ): string {
    // Volume specs always contain at least one colon
    if (!arg.includes(':')) {
      return arg;
    }

    const colonIdx = arg.indexOf(':');
    const source = arg.slice(0, colonIdx);
    const rest = arg.slice(colonIdx); // includes the leading ':'

    // Verify the destination matches or is under child skills dir.
    const afterColon = rest.slice(1); // strip leading ':'
    const destAndOptions = afterColon.split(':');
    const dest = destAndOptions[0];
    if (dest !== childContainerSkillsDir && !dest.startsWith(childContainerSkillsDir + '/')) {
      return arg;
    }

    const sourcePrefixes = ['./skills/', '/app/skills/', '/data/skills/'];
    const matchedPrefix = sourcePrefixes.find((prefix) => source.startsWith(prefix));
    if (!matchedPrefix) {
      return arg;
    }

    // Rewrite: <prefix><serverId> -> <hostSkillsDir>/<serverId>
    const serverId = source.slice(matchedPrefix.length);
    if (!serverId) {
      return arg;
    }

    const newSource = path.join(hostSkillsDir, serverId);
    return newSource + rest;
  }
}
