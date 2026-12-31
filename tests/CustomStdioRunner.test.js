import {
  appendStderrTail,
  buildCustomStdioRunnerLaunchPlan,
  classifyCustomStdioRunnerFailure,
  CUSTOM_STDIO_RUNNER_IMAGE,
  isExplicitDockerCommand,
} from '../dist/mcp/core/CustomStdioRunner.js';
const { CustomStdioRunnerService } = await import('../dist/mcp/core/CustomStdioRunnerService.js');

describe('CustomStdioRunner helpers', () => {
  test('normalizes docker command variants correctly', () => {
    expect(isExplicitDockerCommand('docker')).toBe(true);
    expect(isExplicitDockerCommand('/usr/bin/docker')).toBe(true);
    expect(isExplicitDockerCommand('C:\\Program Files\\Docker\\docker.exe')).toBe(true);
    expect(isExplicitDockerCommand('DOCKER.EXE')).toBe(true);
    expect(isExplicitDockerCommand('"docker"')).toBe(true);
    expect(isExplicitDockerCommand('uvx')).toBe(false);
  });

  test('builds runner launch plan from custom stdio config', () => {
    const plan = buildCustomStdioRunnerLaunchPlan({
      command: 'uvx',
      args: ['mcp-server-time', '--local-timezone=Asia/Shanghai'],
      env: {
        LOG_LEVEL: 'debug',
      },
      cwd: '/workspace/project',
    });

    expect(plan.metadata).toEqual({
      runnerImage: CUSTOM_STDIO_RUNNER_IMAGE,
      originalCommand: 'uvx',
    });

    expect(plan.launchConfig.command).toBe('docker');
    expect(plan.launchConfig.args).toEqual([
      'run',
      '-i',
      '--rm',
      '--init',
      '-v',
      'peta-mcp-runner-cache:/home/runner/.cache',
      '-w',
      '/workspace/project',
      '-e',
      'LOG_LEVEL',
      CUSTOM_STDIO_RUNNER_IMAGE,
      'uvx',
      'mcp-server-time',
      '--local-timezone=Asia/Shanghai',
    ]);
    expect(plan.launchConfig.cwd).toBeUndefined();
    expect(plan.launchConfig.env).toEqual({ LOG_LEVEL: 'debug' });
    expect(plan.launchConfig.stderr).toBe('pipe');
  });

  test('keeps custom stdio environment values out of docker arguments', () => {
    const secretValue = 'sentinel-user-credential';
    const plan = buildCustomStdioRunnerLaunchPlan({
      command: 'uvx',
      env: {
        API_TOKEN: secretValue,
      },
    });

    expect(plan.launchConfig.args).toContain('API_TOKEN');
    expect(plan.launchConfig.args.join('\0')).not.toContain(secretValue);
    expect(plan.launchConfig.env).toEqual({ API_TOKEN: secretValue });
  });

  test('classifies docker startup and command failures', () => {
    expect(
      classifyCustomStdioRunnerFailure(
        125,
        'Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
      ).category,
    ).toBe('runner_startup_failure');

    expect(classifyCustomStdioRunnerFailure(127, '').category).toBe('runner_command_failure');
    expect(classifyCustomStdioRunnerFailure(1, 'some unknown error').category).toBe(
      'runner_command_failure',
    );
    expect(classifyCustomStdioRunnerFailure(null, '', '').category).toBe(
      'runner_unknown_failure',
    );
  });

  test('keeps only stderr tail up to max length', () => {
    expect(appendStderrTail('', 'abcdefghij', 5)).toBe('fghij');
  });

  test('decodes Uint8Array stderr chunks as utf8 text', () => {
    const chunk = new Uint8Array(Buffer.from('stderr text', 'utf8'));
    expect(appendStderrTail('', chunk, 100)).toBe('stderr text');
  });

  test('redacts runner diagnostics before exposing startup failures', () => {
    const details = new CustomStdioRunnerService().buildFailureDetails(
      'server-1',
      { runnerImage: CUSTOM_STDIO_RUNNER_IMAGE, originalCommand: 'node --token secret-value' },
      { stderrTail: 'Authorization: Bearer secret-value token=secret-value', exitCode: 1, signal: null },
    );

    expect(details).not.toBeNull();
    expect(details.message).not.toContain('secret-value');
    expect(details.message).not.toContain('originalCommand');
    expect(details.stderrSummary).not.toContain('secret-value');
  });
});
