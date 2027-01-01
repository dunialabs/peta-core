/**
 * UserRequestHandler - Core business logic layer (transport-agnostic)
 *
 * This module handles all user-related business operations independently of
 * the transport protocol (HTTP API or Socket.IO). Both UserController (HTTP)
 * and SocketService (Socket) call methods in this handler.
 *
 * Architecture:
 * - Layer 1 (this file): Business logic (transport-agnostic)
 * - Layer 2a: Socket.IO communication layer
 * - Layer 2b: HTTP API layer
 */

import { SessionStore } from '../mcp/core/SessionStore.js';
import { McpServerCapabilities } from '../mcp/types/mcp.js';
import { createLogger } from '../logger/index.js';
import { socketNotifier } from '../socket/SocketNotifier.js';
import { ServerAuthType, ServerCategory } from '../types/enums.js';
import { EncryptedData } from '../security/CryptoService.js';
import {
  isDangerLevel,
  resolveEffectiveDangerLevel,
} from '../mcp/services/DangerLevelPolicy.js';
import {
  UserError,
  UserErrorCode,
  SessionData,
  ConfigureServerRequest,
  ConfigureServerResponseData,
  RemoteAuth,
  RestfulApiAuth,
  UnconfigureServerRequest,
  UnconfigureServerResponseData,
} from './types.js';
import { AuthUtils } from '../utils/AuthUtils.js';
import { exchangeAuthorizationCode } from '../mcp/oauth/exchange.js';
import { PETA_AUTH_CONFIG } from '../config/petaAuthConfig.js';
import {
  fetchIntercomTokenMetadata,
  INTERCOM_FAKE_REFRESH_TOKEN,
} from '../mcp/auth/IntercomTokenHelper.js';

const SLACK_TOKEN_ROTATION_REQUIRED_MESSAGE =
  'Slack OAuth requires Token Rotation. Enable Token Rotation in Slack OAuth settings.';

export class UserRequestHandler {
  private logger = createLogger('UserRequestHandler');

  static instance: UserRequestHandler = new UserRequestHandler();
  static getInstance(): UserRequestHandler {
    return UserRequestHandler.instance;
  }

  private constructor() {}

  /**
   * Handle GET_CAPABILITIES: Get user's capability configuration
   *
   * @param userId - User ID
   * @returns Promise<McpServerCapabilities> - Complete capability configuration
   *
   */
  async handleGetCapabilities(userId: string): Promise<McpServerCapabilities> {
    this.logger.debug({ userId }, 'Getting user capabilities');

    // Import dynamically to avoid circular dependency
    const { CapabilitiesService } = await import('../mcp/services/CapabilitiesService.js');
    const capabilitiesService = CapabilitiesService.getInstance();
    const capabilities = await capabilitiesService.getUserCapabilities(userId);

    this.logger.debug({ userId }, 'User capabilities retrieved successfully');
    return capabilities;
  }

  /**
   * Handle SET_CAPABILITIES: Set user's capability configuration
   *
   * @param userId - User ID
   * @param submittedCapabilities - User-submitted capability configuration
   * @returns Promise<void>
   *
   */
  async handleSetCapabilities(
    userId: string,
    submittedCapabilities: McpServerCapabilities,
  ): Promise<void> {
    this.logger.debug({ userId }, 'Setting user capabilities');

    // Import dependencies dynamically
    const UserRepository = (await import('../repositories/UserRepository.js')).default;

    // 1. Get current complete capabilities and the administrator-controlled minimum.
    const { CapabilitiesService } = await import('../mcp/services/CapabilitiesService.js');
    const capabilitiesService = CapabilitiesService.getInstance();
    const minimumCapabilities = await capabilitiesService.getCapabilitiesFromDatabase(userId);
    const currentCapabilities = await capabilitiesService.getUserCapabilities(userId);

    // 2. Extract enabled fields and monotonic danger levels for existing items.
    const validatedPreferences = this.extractEnabledFields(
      submittedCapabilities,
      currentCapabilities,
      minimumCapabilities,
    );

    // 3. Update database
    await UserRepository.update(userId, {
      userPreferences: JSON.stringify(validatedPreferences),
    });

    this.logger.info({ userId }, 'User preferences updated');

    // 4. Notify all active sessions
    await SessionStore.instance.updateUserPreferences(userId);
  }

  /**
   * Extract and validate enabled fields
   *
   * Only save enabled status and non-downgrading danger levels for items that exist in current.
   * Ignore other fields and non-existent items.
   *
   * @param submitted - User submitted complete configuration
   * @param current - Current actual complete configuration (for validation)
   * @param minimum - Server and administrator minimum configuration
   * @returns Validated user_preferences with effective enabled and danger-level fields
   *
   */
  private extractEnabledFields(
    submitted: McpServerCapabilities,
    current: McpServerCapabilities,
    minimum: McpServerCapabilities,
  ): McpServerCapabilities {
    // Start with a deep copy of current so non-overridable fields stay intact
    const merged: McpServerCapabilities = JSON.parse(JSON.stringify(current));

    for (const [serverId, currentServer] of Object.entries(current)) {
      const submittedServer = submitted[serverId] as any;
      if (!submittedServer) {
        continue; // no updates for this server, keep current as-is
      }

      if (typeof submittedServer.enabled === 'boolean') {
        merged[serverId].enabled = submittedServer.enabled;
      }

      // Tools: enabled + dangerLevel
      for (const [toolName, currentTool] of Object.entries(currentServer.tools || {})) {
        const submittedTool = submittedServer.tools?.[toolName];
        if (!submittedTool) continue;

        if (typeof submittedTool.enabled === 'boolean') {
          merged[serverId].tools[toolName].enabled = submittedTool.enabled;
        }

        if (submittedTool.dangerLevel !== undefined) {
          const minimumDangerLevel = minimum[serverId]?.tools?.[toolName]?.dangerLevel;
          if (!isDangerLevel(submittedTool.dangerLevel)) {
            this.logger.debug(
              { serverId, toolName, dangerLevel: submittedTool.dangerLevel },
              'Skipping invalid dangerLevel',
            );
          } else if (
            resolveEffectiveDangerLevel(minimumDangerLevel, submittedTool.dangerLevel)
              !== submittedTool.dangerLevel
          ) {
            this.logger.debug(
              { serverId, toolName, dangerLevel: submittedTool.dangerLevel, minimumDangerLevel },
              'Skipping dangerLevel below administrator minimum',
            );
          } else {
            merged[serverId].tools[toolName].dangerLevel = submittedTool.dangerLevel;
          }
        }
      }

      // Resources: only enabled
      for (const [resourceName] of Object.entries(currentServer.resources || {})) {
        const submittedResource = submittedServer.resources?.[resourceName];
        if (!submittedResource) continue;

        if (typeof submittedResource.enabled === 'boolean') {
          merged[serverId].resources[resourceName].enabled = submittedResource.enabled;
        }
      }

      // Prompts: only enabled
      for (const [promptName] of Object.entries(currentServer.prompts || {})) {
        const submittedPrompt = submittedServer.prompts?.[promptName];
        if (!submittedPrompt) continue;

        if (typeof submittedPrompt.enabled === 'boolean') {
          merged[serverId].prompts[promptName].enabled = submittedPrompt.enabled;
        }
      }
    }

    return merged;
  }

  /**
   * Handle CONFIGURE_SERVER: Configure a server for user
   *
   * @param userId - User ID
   * @param userToken - User token (for encrypting launchConfig)
   * @param data - Configuration request data
   * @returns Promise<ConfigureServerResponseData> - Configuration result
   *
   */
  async handleConfigureServer(
    userId: string,
    userToken: string,
    data: ConfigureServerRequest,
  ): Promise<ConfigureServerResponseData> {
    const { serverId, authConf, restfulApiAuth, remoteAuth, stdioEnv } = data;
    this.logger.debug({ userId, serverId }, 'Configuring server for user');

    // Import dependencies dynamically
    const { ServerRepository } = await import('../repositories/ServerRepository.js');
    const UserRepository = (await import('../repositories/UserRepository.js')).default;
    const { CryptoService } = await import('../security/CryptoService.js');
    const { ServerManager } = await import('../mcp/core/ServerManager.js');

    // 1. Validate server exists and allowUserInput=true and enabled=true
    const server = await ServerRepository.findByServerId(serverId);

    if (!server) {
      throw new UserError(`Server ${serverId} not found`, UserErrorCode.SERVER_NOT_FOUND);
    }

    if (!server.allowUserInput) {
      throw new UserError(
        `Server ${serverId} does not allow user input`,
        UserErrorCode.SERVER_NOT_ALLOW_USER_INPUT,
      );
    }

    if (!server.enabled) {
      throw new UserError(`Server ${serverId} is disabled`, UserErrorCode.SERVER_DISABLED);
    }

    if (!server.configTemplate) {
      throw new UserError(
        `Server ${serverId} does not have a configuration template`,
        UserErrorCode.SERVER_NO_CONFIG_TEMPLATE,
      );
    }

    // 2. Save to user.launchConfigs
    const user = await UserRepository.findById(userId);
    if (!user) {
      throw new UserError(`User ${userId} not found`, UserErrorCode.INTERNAL_ERROR);
    }
    const userPermissions = typeof user.permissions === 'string'
      ? JSON.parse(user.permissions || '{}') as Record<string, any>
      : (user.permissions ?? {}) as Record<string, any>;
    if (user.permissions !== undefined && userPermissions[serverId]?.enabled !== true) {
      throw new UserError(
        `Server ${serverId} is not enabled for this user`,
        UserErrorCode.SERVER_NOT_ALLOW_USER_INPUT,
      );
    }

    // 3. Assemble and encrypt launchConfig
    let launchConfig: any;
    switch (server.category) {
      case ServerCategory.Template:
        if (authConf === undefined || authConf === null || authConf.length === 0) {
          throw new UserError(
            `authConf is required and cannot be empty`,
            UserErrorCode.SERVER_CONFIG_INVALID,
          );
        }
        // 1. Parse configTemplate
        let template: Record<string, any>;
        try {
          template = JSON.parse(server.configTemplate);
        } catch (error: any) {
          throw new UserError(
            `Invalid configTemplate JSON: ${error.message}`,
            UserErrorCode.SERVER_CONFIG_INVALID,
          );
        }

        const oauthConfig = template.oAuthConfig;
        if (oauthConfig && oauthConfig.deskClientId) {
          const key = process.env.JWT_SECRET;
          if (!key) {
            throw new UserError(
              'JWT_SECRET environment variable is not configured',
              UserErrorCode.INTERNAL_ERROR,
            );
          }
          const decryptedLaunchConfig = await CryptoService.decryptDataFromString(
            server.launchConfig,
            key,
          );
          const decryptedLaunchConfigValue = JSON.parse(decryptedLaunchConfig);
          const oauth = decryptedLaunchConfigValue.oauth;
          // 将 authConf 转换为 Record<string, any> key-value pairs key 是 item.key，value 是 item.value 和 item.dataType
          const authConfValue: Record<string, any> = authConf.reduce(
            (acc: Record<string, any>, item: any) => {
              acc[item.key] = { value: item.value, dataType: item.dataType };
              return acc;
            },
            {},
          );
          
          const oauthCode = authConfValue.YOUR_OAUTH_CODE?.value;
          const oauthRedirectUrl = authConfValue.YOUR_OAUTH_REDIRECT_URL?.value;
          const oauthCodeVerifierValue = authConfValue.YOUR_OAUTH_PKCE_VERIFIER?.value;
          const oauthCodeVerifier =
            typeof oauthCodeVerifierValue === 'string' && oauthCodeVerifierValue !== ''
              ? oauthCodeVerifierValue
              : undefined;

          if (typeof oauthCode !== 'string' || oauthCode === '') {
            throw new UserError(
              `code is required and cannot be empty`,
              UserErrorCode.SERVER_CONFIG_INVALID,
            );
          }
          if (typeof oauthRedirectUrl !== 'string' || oauthRedirectUrl === '') {
            throw new UserError(
              `redirectUri is required and cannot be empty`,
              UserErrorCode.SERVER_CONFIG_INVALID,
            );
          }
          // Use the client ID provided by the owner
          const provider = AuthUtils.getOAuthProvider(server.authType);
          if (!provider) {
            throw new UserError('Invalid OAuth provider', UserErrorCode.SERVER_CONFIG_INVALID);
          }

          if (
            server.authType !== ServerAuthType.IntercomAuth &&
            server.authType !== ServerAuthType.SlackAuth &&
            oauth.clientId === oauthConfig.userClientId
          ) {
            // user peta client id
            const keyLength = Math.ceil(userToken.length * 0.5);
            const key = userToken.substring(keyLength) + serverId + true.toString();
            const hashKey = await CryptoService.hash(key);

            const requestBody: {
              clientId: string;
              provider: string;
              key: string;
              code: string;
              redirectUri: string;
              tokenUrl?: string;
              codeVerifier?: string;
              scope?: string;
            } = {
              clientId: oauth.clientId,
              provider: provider,
              key: hashKey,
              code: oauthCode,
              redirectUri: oauthRedirectUrl,
              codeVerifier: oauthCodeVerifier,
              scope: [ServerAuthType.ZendeskAuth].includes(server.authType)
                ? oauthConfig.scope
                : undefined,
            };

            if ((provider === 'zendesk' || provider === 'canvas') && oauthConfig?.tokenUrl) {
              requestBody.tokenUrl = oauthConfig.tokenUrl;
            } else if (provider === 'zendesk' || provider === 'canvas') {
              throw new UserError('Missing OAuth tokenUrl', UserErrorCode.SERVER_CONFIG_INVALID);
            }

            try {
              const response = await fetch(`${PETA_AUTH_CONFIG.BASE_URL}/v1/oauth/exchange`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(requestBody),
              });

              const result = await response.json();
              if (!response.ok || !result?.accessToken || !result?.expiresAt) {
                this.logger.warn(
                  {
                    status: response.status,
                    provider,
                    clientId:
                      oauth.clientId.substring(0, 10) +
                      '...' +
                      oauth.clientId.substring(oauth.clientId.length - 10),
                  },
                  'Peta OAuth exchange failed',
                );
                throw new UserError(
                  'Failed to exchange OAuth code',
                  UserErrorCode.SERVER_CONFIG_INVALID,
                );
              }

              decryptedLaunchConfigValue.oauth = {
                clientId: oauth.clientId,
                key: hashKey,
                accessToken: result.accessToken,
                expiresAt: result.expiresAt,
              };
              launchConfig = decryptedLaunchConfigValue;

              this.logger.info(
                {
                  serverId,
                  provider,
                  clientId:
                    oauth.clientId.substring(0, 10) +
                    '...' +
                    oauth.clientId.substring(oauth.clientId.length - 10),
                },
                'Peta OAuth exchange succeeded',
              );
            } catch (error) {
              this.logger.error({ err: error }, 'Error exchanging authorization code');
              if (error instanceof UserError) {
                throw error;
              }
              throw new UserError(
                'Failed to exchange OAuth code',
                UserErrorCode.SERVER_CONFIG_INVALID,
              );
            }
          } else {
            try {
              const exchangeResult = await exchangeAuthorizationCode({
                provider: provider,
                tokenUrl: oauthConfig.tokenUrl,
                clientId: oauth.clientId,
                clientSecret: oauth.clientSecret,
                code: oauthCode,
                redirectUri: oauthRedirectUrl,
                codeVerifier: oauthCodeVerifier,
                scope: [ServerAuthType.ZendeskAuth].includes(server.authType)
                  ? oauthConfig.scope
                  : undefined,
                tokenMode:
                  server.authType === ServerAuthType.SlackAuth ? 'user' : undefined,
              });

              if (
                server.authType === ServerAuthType.IntercomAuth &&
                !exchangeResult.refreshToken
              ) {
                exchangeResult.refreshToken = INTERCOM_FAKE_REFRESH_TOKEN;
              }

              if (
                server.authType === ServerAuthType.SlackAuth &&
                !exchangeResult.refreshToken
              ) {
                throw new UserError(
                  SLACK_TOKEN_ROTATION_REQUIRED_MESSAGE,
                  UserErrorCode.SERVER_CONFIG_INVALID,
                );
              }

              if (exchangeResult.accessToken && exchangeResult.refreshToken) {
                const expiresAt = exchangeResult.expiresAt ?? Date.now() + 30 * 24 * 60 * 60 * 1000;

                decryptedLaunchConfigValue.oauth = {
                  clientId: oauth.clientId,
                  clientSecret: oauth.clientSecret,
                  accessToken: exchangeResult.accessToken,
                  refreshToken: exchangeResult.refreshToken,
                  expiresAt: expiresAt,
                };
                if (server.authType === ServerAuthType.SlackAuth) {
                  decryptedLaunchConfigValue.oauth.tokenMode = 'user';
                }
                if (server.authType === ServerAuthType.IntercomAuth) {
                  const intercomMetadata = await fetchIntercomTokenMetadata(exchangeResult.accessToken);
                  decryptedLaunchConfigValue.oauth.intercomRegion =
                    intercomMetadata!.intercomRegion;
                }
                if (server.authType === ServerAuthType.PipedriveAuth) {
                  if (!exchangeResult.apiDomain) {
                    throw new UserError(
                      'Pipedrive OAuth response missing api_domain',
                      UserErrorCode.SERVER_CONFIG_INVALID,
                    );
                  }
                  decryptedLaunchConfigValue.oauth.apiDomain = exchangeResult.apiDomain;
                }
                if ([ServerAuthType.ZendeskAuth].includes(server.authType)) {
                  decryptedLaunchConfigValue.oauth.tokenUrl = oauthConfig.tokenUrl;
                }
                if (server.authType === ServerAuthType.ZendeskAuth) {
                  decryptedLaunchConfigValue.oauth.scope = oauthConfig.scope;
                  if (
                    exchangeResult.raw.refresh_token_expires_in &&
                    typeof exchangeResult.raw.refresh_token_expires_in === 'number'
                  ) {
                    decryptedLaunchConfigValue.oauth.refreshTokenExpiresAt =
                      Date.now() + exchangeResult.raw.refresh_token_expires_in * 1000;
                  }
                }
                launchConfig = decryptedLaunchConfigValue;
              } else {
                throw new UserError(
                  'Failed to exchange OAuth code',
                  UserErrorCode.SERVER_CONFIG_INVALID,
                );
              }
            } catch (error) {
              this.logger.error({ err: error }, 'Error exchanging authorization code');
              if (error instanceof UserError) {
                throw error;
              }
              throw new UserError(
                'Failed to exchange OAuth code',
                UserErrorCode.SERVER_CONFIG_INVALID,
              );
            }
          }
        } else {
          launchConfig = this.assembleLaunchConfig(template, authConf);
        }
        break;
      case ServerCategory.CustomRemote: {
        const parsedRemoteAuth = this.parseRemoteAuth(remoteAuth);
        if (server.configTemplate === '' || server.configTemplate === '{}') {
          throw new UserError(
            `Server ${serverId} does not have a configuration template`,
            UserErrorCode.SERVER_NO_CONFIG_TEMPLATE,
          );
        }
        const configTemplate = JSON.parse(server.configTemplate);
        let url: URL;
        try {
          url = new URL(configTemplate.url);
        } catch {
          throw new UserError(
            `Server ${serverId} has an invalid CustomRemote URL`,
            UserErrorCode.SERVER_CONFIG_INVALID,
          );
        }
        if (parsedRemoteAuth.params) {
          for (const [key, value] of Object.entries(parsedRemoteAuth.params)) {
            url.searchParams.set(key, value);
          }
        }
        launchConfig = {
          url: url.toString(),
          headers: { ...configTemplate.headers, ...parsedRemoteAuth.headers },
        };
        break;
      }
      case ServerCategory.CustomStdio: {
        if (server.configTemplate === '' || server.configTemplate === '{}') {
          throw new UserError(
            `Server ${serverId} does not have a configuration template`,
            UserErrorCode.SERVER_NO_CONFIG_TEMPLATE,
          );
        }
        const stdioTemplate = JSON.parse(server.configTemplate);

        if (!stdioTemplate.command) {
          throw new UserError(
            `Server ${serverId} has invalid stdio configuration: missing command`,
            UserErrorCode.SERVER_CONFIG_INVALID,
          );
        }

        // command, args, and cwd are immutable (set by admin)
        // env is merged: admin defaults + user overrides (user wins on key collision)
        const adminEnv = stdioTemplate.env ?? {};
        const requestedEnvOverrides = stdioEnv ?? {};
        const userEnvOverrides = Object.fromEntries(
          Object.entries(requestedEnvOverrides).filter(([key]) => Object.prototype.hasOwnProperty.call(adminEnv, key)),
        );

        launchConfig = {
          command: stdioTemplate.command,
          args: stdioTemplate.args ?? [],
          cwd: stdioTemplate.cwd,
          env: { ...adminEnv, ...userEnvOverrides },
        };
        break;
      }
      case ServerCategory.RestApi: {
        let configTemplate: unknown;
        try {
          configTemplate = JSON.parse(server.configTemplate);
        } catch {
          throw new UserError(
            `Server ${serverId} has invalid RestApi configuration template`,
            UserErrorCode.SERVER_CONFIG_INVALID,
          );
        }
        if (
          !this.isPlainRecord(configTemplate) ||
          !Array.isArray(configTemplate.apis) ||
          configTemplate.apis.length === 0 ||
          !this.isPlainRecord(configTemplate.apis[0])
        ) {
          throw new UserError(
            `Server ${serverId} has invalid RestApi configuration template`,
            UserErrorCode.SERVER_CONFIG_INVALID,
          );
        }
        const parsedRestfulApiAuth = this.parseRestfulApiAuth(restfulApiAuth);
        launchConfig = JSON.parse(server.launchConfig);
        launchConfig.auth = parsedRestfulApiAuth;
        break;
      }
      default:
        throw new UserError(
          `Invalid server category: ${server.category}`,
          UserErrorCode.SERVER_CONFIG_INVALID,
        );
    }

    const encryptedLaunchConfig = await CryptoService.encryptData(
      JSON.stringify(launchConfig),
      userToken,
    );

    const launchConfigs = JSON.parse(user.launchConfigs || '{}');
    launchConfigs[serverId] = encryptedLaunchConfig;

    await UserRepository.updateLaunchConfigs(userId, launchConfigs);

    const launchConfigsStr = JSON.stringify(launchConfigs);
    const userSessions = SessionStore.instance.getUserSessions(userId);
    for (const session of userSessions) {
      session.launchConfigs = launchConfigsStr;
    }

    // 4. Immediately start temporary server
    const tempServerEntity: any = {
      ...server,
      launchConfig: JSON.stringify(encryptedLaunchConfig),
    };

    const serverContext = await ServerManager.instance.createTemporaryServer(
      userId,
      tempServerEntity,
      userToken,
    );

    // 5. Store capabilities to user.userPreferences
    const userPreferences = JSON.parse(user.userPreferences || '{}');
    const mcpCapabilities = serverContext.getMcpCapabilities();
    userPreferences[serverId] = mcpCapabilities;

    await UserRepository.updateUserPreferences(userId, userPreferences);

    // 6. Notify all user clients (if socketNotifier is available)
    socketNotifier.notifyPermissionChangedByUser(userId);

    // 7. Notify all active sessions
    await SessionStore.instance.updateUserPreferences(userId);

    this.logger.info({ userId, serverId }, 'User successfully configured server');

    return {
      serverId: serverId,
      message: 'Server configured and started successfully',
    };
  }

  private parseRemoteAuth(value: unknown): RemoteAuth {
    if (!this.isPlainRecord(value) || !this.hasOnlyKeys(value, ['params', 'headers'])) {
      throw new UserError(
        'remoteAuth must be an object containing optional params and headers records',
        UserErrorCode.SERVER_CONFIG_INVALID,
      );
    }

    const params = this.parseStringRecord(value.params, 'remoteAuth.params');
    const headers = this.parseStringRecord(value.headers, 'remoteAuth.headers');
    if (Object.keys(params ?? {}).length === 0 && Object.keys(headers ?? {}).length === 0) {
      throw new UserError(
        'remoteAuth is required and must contain non-empty params or headers',
        UserErrorCode.SERVER_CONFIG_INVALID,
      );
    }

    return { ...(params ? { params } : {}), ...(headers ? { headers } : {}) };
  }

  private parseRestfulApiAuth(value: unknown): RestfulApiAuth {
    if (!this.isPlainRecord(value) || Object.keys(value).length === 0 || typeof value.type !== 'string') {
      throw new UserError(
        'restfulApiAuth must be a non-empty documented authentication object',
        UserErrorCode.SERVER_CONFIG_INVALID,
      );
    }

    switch (value.type) {
      case 'bearer':
        this.requireOnlyKeys(value, ['type', 'value'], 'restfulApiAuth');
        return { type: 'bearer', value: this.requireNonEmptyString(value.value, 'restfulApiAuth.value') };
      case 'basic':
        this.requireOnlyKeys(value, ['type', 'username', 'password'], 'restfulApiAuth');
        return {
          type: 'basic',
          username: this.requireNonEmptyString(value.username, 'restfulApiAuth.username'),
          password: this.requireNonEmptyString(value.password, 'restfulApiAuth.password'),
        };
      case 'header':
        this.requireOnlyKeys(value, ['type', 'header', 'value'], 'restfulApiAuth');
        return {
          type: 'header',
          header: this.requireNonEmptyString(value.header, 'restfulApiAuth.header'),
          value: this.requireNonEmptyString(value.value, 'restfulApiAuth.value'),
        };
      case 'query_param':
        this.requireOnlyKeys(value, ['type', 'param', 'value'], 'restfulApiAuth');
        return {
          type: 'query_param',
          param: this.requireNonEmptyString(value.param, 'restfulApiAuth.param'),
          value: this.requireNonEmptyString(value.value, 'restfulApiAuth.value'),
        };
      default:
        throw new UserError('restfulApiAuth.type is invalid', UserErrorCode.SERVER_CONFIG_INVALID);
    }
  }

  private parseStringRecord(value: unknown, field: string): Record<string, string> | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (!this.isPlainRecord(value)) {
      throw new UserError(`${field} must be a string record`, UserErrorCode.SERVER_CONFIG_INVALID);
    }
    const entries = new Map<string, string>();
    for (const [key, item] of Object.entries(value)) {
      if (typeof item !== 'string') {
        throw new UserError(`${field} must be a string record`, UserErrorCode.SERVER_CONFIG_INVALID);
      }
      entries.set(key, item);
    }
    return Object.fromEntries(entries);
  }

  private requireNonEmptyString(value: unknown, field: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new UserError(`${field} must be a non-empty string`, UserErrorCode.SERVER_CONFIG_INVALID);
    }
    return value;
  }

  private requireOnlyKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
    if (!this.hasOnlyKeys(value, keys)) {
      throw new UserError(`${field} contains unsupported fields`, UserErrorCode.SERVER_CONFIG_INVALID);
    }
  }

  private hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key));
  }

  private isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  /**
   * Assemble launchConfig from template and user-provided credentials
   *
   * @param template - Configuration template in JSON string format
   * @param authConf - Authentication configuration provided by user
   * @returns Assembled launchConfig object
   *
   */
  private assembleLaunchConfig(
    template: Record<string, any>,
    authConf: Array<{ key: string; value: string; dataType: number }>,
  ): any {
    // 2. Extract mcpJsonConf
    if (!template.mcpJsonConf) {
      throw new UserError(
        'configTemplate must contain mcpJsonConf field',
        UserErrorCode.SERVER_CONFIG_INVALID,
      );
    }

    // 3. Parse mcpJsonConf
    const mcpJsonConf = template.mcpJsonConf;

    // 4. Deep copy configuration object
    let processedConfig = typeof mcpJsonConf === 'string'
      ? (() => {
          try {
            return JSON.parse(mcpJsonConf);
          } catch {
            throw new UserError('configTemplate.mcpJsonConf is invalid JSON', UserErrorCode.SERVER_CONFIG_INVALID);
          }
        })()
      : JSON.parse(JSON.stringify(mcpJsonConf));
    if (!this.isPlainRecord(processedConfig)) {
      throw new UserError('configTemplate.mcpJsonConf must be an object', UserErrorCode.SERVER_CONFIG_INVALID);
    }
    const mutableConfig = processedConfig as Record<string, any>;

    // 5. Validate and apply authConf
    if (!authConf || authConf.length === 0) {
      throw new UserError(
        'authConf is required and cannot be empty',
        UserErrorCode.SERVER_CONFIG_INVALID,
      );
    }

    const credentialDefinitions = this.parseCredentialDefinitions(template.credentials);
    const allowedKeys = new Set(credentialDefinitions.map((credential) => credential.key));
    const seenKeys = new Set<string>();

    for (const auth of authConf) {
      // Validate input
      if (!auth.key || typeof auth.key !== 'string') {
        throw new UserError(`Invalid auth.key: ${auth.key}`, UserErrorCode.SERVER_CONFIG_INVALID);
      }

      if (auth.value === undefined || auth.value === null || typeof auth.value !== 'string') {
        throw new UserError(
          `Invalid auth.value for key: ${auth.key}`,
          UserErrorCode.SERVER_CONFIG_INVALID,
        );
      }

      if (!allowedKeys.has(auth.key) || seenKeys.has(auth.key)) {
        throw new UserError(
          `Credential key is not declared by the administrator: ${auth.key}`,
          UserErrorCode.SERVER_CONFIG_INVALID,
        );
      }
      seenKeys.add(auth.key);

      if (auth.dataType === 1) {
        if (!this.containsCredentialPlaceholder(processedConfig, auth.key)) {
          this.logger.warn({ key: auth.key }, 'Placeholder not found in configuration');
        }
        this.replaceCredentialPlaceholder(processedConfig, auth.key, auth.value);
      }
      // TODO: Support other dataTypes (if needed in the future)
    }

    // Handle OAuth expiration dates dynamically
    if (template.authType === ServerAuthType.NotionAuth && !mutableConfig.oauth?.expiresAt) {
      mutableConfig.oauth = mutableConfig.oauth || {};
      mutableConfig.oauth.expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
    } else if (
      template.authType === ServerAuthType.FigmaAuth &&
      !mutableConfig.oauth?.expiresAt
    ) {
      mutableConfig.oauth = mutableConfig.oauth || {};
      mutableConfig.oauth.expiresAt = Date.now() + 90 * 24 * 60 * 60 * 1000;
    }

    return processedConfig;
  }

  private parseCredentialDefinitions(value: unknown): Array<{ key: string }> {
    let definitions = value;
    if (typeof definitions === 'string') {
      try {
        definitions = JSON.parse(definitions);
      } catch {
        throw new UserError('configTemplate.credentials is invalid JSON', UserErrorCode.SERVER_CONFIG_INVALID);
      }
    }
    if (!Array.isArray(definitions)) {
      throw new UserError('configTemplate.credentials must be an array', UserErrorCode.SERVER_CONFIG_INVALID);
    }
    return definitions.map((definition) => {
      if (!this.isPlainRecord(definition) || typeof definition.key !== 'string' || definition.key.length === 0) {
        throw new UserError('configTemplate.credentials contains an invalid key', UserErrorCode.SERVER_CONFIG_INVALID);
      }
      return { key: definition.key };
    });
  }

  private containsCredentialPlaceholder(value: unknown, key: string, field?: string): boolean {
    if (typeof value === 'string') {
      return value.includes(key) && !this.isImmutableLaunchField(field);
    }
    if (Array.isArray(value)) {
      return value.some((item) => this.containsCredentialPlaceholder(item, key, field));
    }
    if (this.isPlainRecord(value)) {
      return Object.entries(value).some(([name, item]) =>
        this.containsCredentialPlaceholder(item, key, name),
      );
    }
    return false;
  }

  private replaceCredentialPlaceholder(value: unknown, key: string, replacement: string, field?: string): void {
    if (this.isImmutableLaunchField(field)) {
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (typeof item === 'string') {
          value[index] = item.split(key).join(replacement);
        } else {
          this.replaceCredentialPlaceholder(item, key, replacement, field);
        }
      }
      return;
    }
    if (this.isPlainRecord(value)) {
      for (const [name, item] of Object.entries(value)) {
        if (this.isImmutableLaunchField(name)) {
          continue;
        }
        if (typeof item === 'string') {
          value[name] = item.split(key).join(replacement);
        } else {
          this.replaceCredentialPlaceholder(item, key, replacement, name);
        }
      }
    }
  }

  private isImmutableLaunchField(field?: string): boolean {
    return field === 'command' || field === 'args' || field === 'cwd' || field === 'type' || field === 'url';
  }

  /**
   * Handle UNCONFIGURE_SERVER: Unconfigure a server for user
   *
   * @param userId - User ID
   * @param data - Unconfiguration request data
   * @returns Promise<UnconfigureServerResponseData> - Unconfiguration result
   *
   */
  async handleUnconfigureServer(
    userId: string,
    data: UnconfigureServerRequest,
  ): Promise<UnconfigureServerResponseData> {
    const { serverId } = data;
    this.logger.debug({ userId, serverId }, 'Unconfiguring server for user');

    // Import dependencies dynamically
    const UserRepository = (await import('../repositories/UserRepository.js')).default;
    const { ServerManager } = await import('../mcp/core/ServerManager.js');

    // 1. Get user
    const user = await UserRepository.findById(userId);
    if (!user) {
      throw new UserError(`User ${userId} not found`, UserErrorCode.INTERNAL_ERROR);
    }

    // 2. Check if already configured (idempotency)
    const launchConfigs = JSON.parse(user.launchConfigs || '{}');
    if (!launchConfigs[serverId]) {
      this.logger.debug(
        { serverId, userId },
        'Server not configured, returning success (idempotent)',
      );
      return {
        serverId: serverId,
        message: 'Server not configured (already unconfigured)',
      };
    }

    // 3. Close temporary server (force close, don't wait for pending requests)
    try {
      await ServerManager.instance.closeTemporaryServer(serverId, userId);
      this.logger.info({ serverId, userId }, 'Closed temporary server for user');
    } catch (error: any) {
      this.logger.warn(
        { error: error.message, serverId, userId },
        'Failed to close temporary server',
      );
      // Continue execution, as server may already not exist or be closed
    }

    // 4. Clean up launchConfigs
    delete launchConfigs[serverId];
    await UserRepository.updateLaunchConfigs(userId, launchConfigs);
    this.logger.debug({ serverId, userId }, 'Removed server from user launchConfigs');

    // 5. Clean up userPreferences
    const userPreferences = JSON.parse(user.userPreferences || '{}');
    if (userPreferences[serverId]) {
      delete userPreferences[serverId];
      await UserRepository.updateUserPreferences(userId, userPreferences);
      this.logger.debug({ serverId, userId }, 'Removed server from user userPreferences');
    }

    // 6. Notify all related users (if socketNotifier is available)
    await socketNotifier.notifyUserPermissionChangedByServer(serverId);

    // 7. Notify all active sessions
    await SessionStore.instance.updateUserPreferences(userId);

    this.logger.info({ serverId, userId }, 'User successfully unconfigured server');

    return {
      serverId: serverId,
      message: 'Server unconfigured successfully',
    };
  }

  /**
   * Handle GET_ONLINE_SESSIONS: Get user's online session list
   *
   * @param userId - User ID
   * @returns Promise<SessionData[]> - List of online sessions
   *
   * New implementation - migrates data building logic from SocketNotifier.notifyOnlineSessions
   */
  async handleGetOnlineSessions(userId: string): Promise<SessionData[]> {
    this.logger.debug({ userId }, 'Getting user online sessions');

    // Import ClientSession type dynamically
    const { ClientSession } = await import('../mcp/core/ClientSession.js');

    // Get all MCP ClientSessions for the user
    const sessions = SessionStore.instance.getUserSessions(userId);

    // Build session data
    const sessionData = sessions.map((session: any) => ({
      sessionId: session.sessionId,
      clientName: session.clientInfo?.name || 'Unknown Client',
      userAgent: session.authContext.userAgent || 'Unknown',
      lastActive: session.lastActive,
    }));

    this.logger.debug({ userId, count: sessionData.length }, 'Retrieved user online sessions');
    return sessionData;
  }
}
