import { describe, expect, it } from 'vitest';
import { getFineTunedPrompt } from './new-prompt';
import { applyRuntimeEnvironment } from './runtime-environment';

describe('applyRuntimeEnvironment', () => {
  const prompt = getFineTunedPrompt('/home/project');

  it('leaves WebContainer prompts untouched', () => {
    expect(applyRuntimeEnvironment(prompt, 'webcontainer')).toBe(prompt);
    expect(applyRuntimeEnvironment(prompt, undefined)).toBe(prompt);
  });

  it('replaces the WebContainer constraints with the Linux sandbox description', () => {
    const remote = applyRuntimeEnvironment(prompt, 'remote');

    expect(prompt).toContain('Cannot run native binaries');
    expect(remote).not.toContain('Cannot run native binaries');
    expect(remote).not.toContain('<system_constraints>');
    expect(remote).toContain('<runtime_environment>');
    expect(remote).toContain('pip');
    expect(remote).toContain('Dockerfile');
    expect(remote).toMatch(/replaces any earlier statement about WebContainer/i);

    // Deploys are one container plus an optional managed database, configured through env.
    expect(remote).toContain('DATABASE_URL');
    expect(remote).toContain('DATA_DIR');
    expect(remote).not.toContain('docker-compose');
  });

  it('teaches run.json and project_run instead of background servers', () => {
    const remote = applyRuntimeEnvironment(prompt, 'remote');

    expect(remote).toContain('<running_the_project>');
    expect(remote).toContain('.rakit/run.json');
    expect(remote).toContain('project_run');
    expect(remote).toContain('foreground');
    expect(remote).toContain('DOTNET_gcServer=0');
    expect(remote).not.toContain('Long-running servers keep running');
    expect(remote).toMatch(/never with\s+`project_run_command`/);
    expect(remote).toMatch(/overrides/i);
    expect(remote).toMatch(/timeout.*readyTimeout.*seconds/);
    expect(remote).toMatch(/at most one process sets `preview`.*`port`/);
  });

  it('tells the model that deployed apps get the signed-in user in headers', () => {
    const remote = applyRuntimeEnvironment(prompt, 'remote');

    for (const header of ['X-Auth-User', 'X-Auth-Name', 'X-Auth-Email', 'X-Auth-Groups']) {
      expect(remote).toContain(header);
    }

    expect(remote).toMatch(/signed-in RakIT users/);
    expect(remote).toMatch(/UTF-8 \(Node\.js reads headers as latin1\)/);
    expect(remote).toMatch(/In the preview these headers are\s+not sent/);
    expect(remote).toMatch(/12 hours.*401.*reload/s);
  });

  it('still describes the environment for prompts without a constraints block', () => {
    expect(applyRuntimeEnvironment('You are Bolt.', 'remote')).toContain('<runtime_environment>');
  });
});
