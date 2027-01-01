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
      CUSTOM_STDIO_RUNNER_IMAGE,
      'uvx',
      'mcp-server-time',
      '--local-timezone=Asia/Shanghai',
    ]);
    expect(plan.launchConfig.cwd).toBeUndefined();
    expect(plan.launchConfig.env).toBeUndefined();
    expect(plan.runnerEnvironment).toBeUndefined();
    expect(plan.launchConfig.stderr).toBe('pipe');
  });

  test('sends container settings only on stdin before the first MCP message', async () => {
    const env = {
      PATH: '/runner/bin',
      DOCKER_HOST: 'unix:///runner.sock',
      API_TOKEN: 'sentinel-user-credential\r\n=x ☃',
      EMPTY: '',
    };
    const plan = buildCustomStdioRunnerLaunchPlan({ command: 'uvx', env });
    expect(plan.launchConfig.env).toBeUndefined();
    for (const value of Object.values(env).filter(Boolean)) {
      expect(plan.launchConfig.args.join('\0')).not.toContain(value);
    }
    expect(plan.launchConfig.args.slice(-5)).toEqual(['python3', '-I', '-c', expect.any(String), 'uvx']);
    const writes = [];
    const transport = {
      async start() {
        this._process = { stdin: { write: data => writes.push(data) } };
      },
    };
    new CustomStdioRunnerService().attachExecutionTrace(transport, plan.runnerEnvironment);
    await transport.start();
    transport._process.stdin.write('{"method":"initialize"}\n');
    expect(writes).toEqual([JSON.stringify(env) + '\n', '{"method":"initialize"}\n']);
  });

  test('rejects invalid environment entries without disclosing their values', () => {
    expect(() => buildCustomStdioRunnerLaunchPlan({
      command: 'uvx', env: { TOKEN: 'secret\0value' },
    })).toThrow(/^Invalid CustomStdio environment entry$/);
  });

  test('passes explicit Docker commands through with their own CLI settings', () => {
    const config = { command: '/usr/bin/docker', env: { DOCKER_HOST: 'unix:///explicit.sock' } };
    const previous = process.env.PETA_CORE_IN_DOCKER;
    process.env.PETA_CORE_IN_DOCKER = 'true';
    try {
      expect(new CustomStdioRunnerService().resolveLaunchPlan({ category: 5 }, config))
        .toEqual({ launchConfig: config });
    } finally {
      if (previous === undefined) delete process.env.PETA_CORE_IN_DOCKER;
      else process.env.PETA_CORE_IN_DOCKER = previous;
    }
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
