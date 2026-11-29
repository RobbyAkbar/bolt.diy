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

  it('still describes the environment for prompts without a constraints block', () => {
    expect(applyRuntimeEnvironment('You are Bolt.', 'remote')).toContain('<runtime_environment>');
  });
});
