import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const DOCKERFILE_PATH = resolve(REPO_ROOT, 'apps/sandbox/Dockerfile');
const VERIFY_SCRIPT_PATH = resolve(REPO_ROOT, 'apps/sandbox/scripts/verify-external-harnesses.sh');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
}

function nonCommentLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

function extractExternalHarnessRunBlock(instructions: string): string {
  const start = instructions.indexOf('RUN if [ "${INSTALL_EXTERNAL_HARNESSES}" = "1" ]; then');
  if (start === -1) {
    throw new Error('Could not find INSTALL_EXTERNAL_HARNESSES RUN block');
  }
  const end = instructions.indexOf('\nUSER root', start);
  if (end === -1) {
    throw new Error('Could not find USER root boundary after INSTALL_EXTERNAL_HARNESSES RUN block');
  }
  return instructions.slice(start, end);
}

function extractConstString(source: string, constName: string): string {
  const match = source.match(new RegExp(`export const ${constName}\\s*=\\s*'([^']+)'`));
  if (!match?.[1]) {
    throw new Error(`Could not find ${constName} in adapter source`);
  }
  return match[1];
}

describe('apps/sandbox/Dockerfile external harness layer', () => {
  const dockerfile = readRepoFile('apps/sandbox/Dockerfile');
  const instructions = nonCommentLines(dockerfile);

  test('positions external harness layer strictly AFTER Chromium and BEFORE kortix-agent COPY', () => {
    const chromiumAnchor = dockerfile.indexOf('PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers');
    const doctorAnchor = dockerfile.indexOf('agent-browser doctor');
    const installArgAnchor = dockerfile.indexOf('ARG INSTALL_EXTERNAL_HARNESSES=1');
    const codexInstallAnchor = dockerfile.indexOf('@openai/codex@');
    const dshInstallAnchor = dockerfile.indexOf('${DSH_PACKAGE}@${DSH_VERSION}');
    const hermesInstallAnchor = dockerfile.indexOf('hermes-agent[acp,mcp]==${HERMES_VERSION}');
    const agentCopyAnchor = dockerfile.indexOf('COPY --from=builder --chmod=755 /repo/apps/kortix-sandbox-agent-server/dist/kortix-agent');

    expect(chromiumAnchor).toBeGreaterThan(-1);
    expect(doctorAnchor).toBeGreaterThan(chromiumAnchor);
    expect(installArgAnchor).toBeGreaterThan(doctorAnchor);
    expect(codexInstallAnchor).toBeGreaterThan(installArgAnchor);
    expect(dshInstallAnchor).toBeGreaterThan(installArgAnchor);
    expect(hermesInstallAnchor).toBeGreaterThan(installArgAnchor);
    expect(agentCopyAnchor).toBeGreaterThan(hermesInstallAnchor);
  });

  test('controls external harness installation with ARG INSTALL_EXTERNAL_HARNESSES=1', () => {
    expect(instructions).toMatch(/^ARG INSTALL_EXTERNAL_HARNESSES=1$/m);
    expect(instructions).toContain('if [ "${INSTALL_EXTERNAL_HARNESSES}" = "1" ]; then');
  });

  test('pins all external harness version ARGs with zero floating @latest', () => {
    const requiredArgs = [
      'CLAUDE_CODE_VERSION',
      'CODEX_VERSION',
      'DSH_PACKAGE',
      'DSH_VERSION',
      'DSH_AGENT_TEAMS_VERSION',
      'DSH_BILLION_CONTEXT_VERSION',
      'HERMES_VERSION',
    ];

    for (const argName of requiredArgs) {
      const match = instructions.match(new RegExp(`^ARG ${argName}=([^\\s#]+)$`, 'm'));
      expect(match).not.toBeNull();
      const val = match![1]!;
      expect(val.length).toBeGreaterThan(0);
      expect(val).not.toMatch(/^(latest|\*|next|canary)$/i);
    }

    expect(instructions).not.toMatch(/@latest\b/i);
    expect(instructions).not.toMatch(/pip install[^&\n]*\bhermes-agent(?!(?:\[[^\]]+\])?==)/);
  });

  test('provisions exact binary and plugin paths expected by kortixd adapters', () => {
    const claudeCfg = readRepoFile('apps/kortix-sandbox-agent-server/src/harness/claude-code/config.ts');
    const codexCfg = readRepoFile('apps/kortix-sandbox-agent-server/src/harness/codex/config.ts');
    const dshCfg = readRepoFile('apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/config.ts');
    const dshProfileCfg = readRepoFile('apps/kortix-sandbox-agent-server/src/harness/deepseek-harness/profile-config.ts');
    const hermesCfg = readRepoFile('apps/kortix-sandbox-agent-server/src/harness/hermes/config.ts');

    const claudeBin = extractConstString(claudeCfg, 'DEFAULT_CLAUDE_BINARY_PATH');
    const codexBin = extractConstString(codexCfg, 'DEFAULT_CODEX_BINARY_PATH');
    const dshBin = extractConstString(dshCfg, 'DEFAULT_DSH_BINARY_PATH');
    const hermesBin = extractConstString(hermesCfg, 'DEFAULT_HERMES_BINARY_PATH');

    const agentTeamsMatch = dshProfileCfg.match(/'dsh-agent-teams':\s*'([^']+)'/);
    const billionCtxMatch = dshProfileCfg.match(/'billion-context':\s*'([^']+)'/);
    expect(agentTeamsMatch?.[1]).toBe('/opt/kortix/dsh/plugins/dsh-agent-teams');
    expect(billionCtxMatch?.[1]).toBe('/opt/kortix/dsh/plugins/billion-context');

    expect(instructions).toContain(claudeBin);
    expect(instructions).toContain(codexBin);
    expect(instructions).toContain(dshBin);
    expect(instructions).toContain(hermesBin);
    expect(instructions).toContain(agentTeamsMatch![1]!);
    expect(instructions).toContain(billionCtxMatch![1]!);

    expect(instructions).toContain('@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}');
    expect(instructions).toContain('@openai/codex@${CODEX_VERSION}');
    expect(instructions).toContain('${DSH_PACKAGE}@${DSH_VERSION}');
    expect(instructions).toContain('@nanmicoder/dsh-agent-teams@${DSH_AGENT_TEAMS_VERSION}');
    expect(instructions).toContain('billion-context@${DSH_BILLION_CONTEXT_VERSION}');
    expect(instructions).toContain('uv venv --python /home/kortix/.local/bin/python3 /opt/kortix/hermes/venv');
    expect(instructions).toContain('"hermes-agent[acp,mcp]==${HERMES_VERSION}"');
    expect(instructions).toContain('/opt/kortix/hermes/venv/bin/hermes acp --check');
  });

  test('sets non-root readable permissions, cleans caches safely in brace groups, and avoids heredocs', () => {
    expect(instructions).toMatch(/chmod -R a\+rX[^\n]*\/opt\/kortix\/dsh[^\n]*\/opt\/kortix\/hermes/);
    expect(instructions).toContain('{ npm cache clean --force >/dev/null 2>&1 || true; }');
    expect(instructions).toContain('{ uv cache clean >/dev/null 2>&1 || true; }');
    // Buildah classic imagebuilder portability: no heredocs in RUN instructions.
    expect(instructions).not.toMatch(/^\s*RUN\b[^\n]*<<-?/m);

    const harnessBlock = extractExternalHarnessRunBlock(instructions);

    // Reject ungrouped `|| true` inside the && chain: every `|| true` must be brace-grouped `{ ... || true; }`.
    const orTrueLines = harnessBlock
      .split('\n')
      .filter((line) => /\|\|\s*true\b/.test(line));
    expect(orTrueLines.length).toBeGreaterThan(0);
    for (const line of orTrueLines) {
      expect(line).toMatch(/\{\s*[^}]+\|\|\s*true;\s*\}/);
    }

    // Regression proof: an earlier failing command before brace-grouped cache cleanup must exit non-zero.
    const probe = spawnSync(
      'sh',
      ['-c', 'false && { false || true; } && { false || true; } && echo SHOULD_NOT_RUN'],
      { encoding: 'utf8' },
    );
    expect(probe.status).not.toBe(0);
    expect(probe.stdout).toBe('');
  });

  test('guards fallback @anthropic-ai/claude-code install behind missing /opt/kortix/claude/bin/claude', () => {
    const harnessBlock = extractExternalHarnessRunBlock(instructions);

    const guardAnchor = harnessBlock.indexOf('if [ ! -x /opt/kortix/claude/bin/claude ]; then');
    const guardCloseAnchor = harnessBlock.indexOf('\n           fi', guardAnchor);
    const fallbackInstallAnchor = harnessBlock.indexOf('"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"');
    const codexAnchor = harnessBlock.indexOf('"@openai/codex@${CODEX_VERSION}"');

    expect(guardAnchor).toBeGreaterThan(-1);
    expect(guardCloseAnchor).toBeGreaterThan(guardAnchor);
    expect(fallbackInstallAnchor).toBeGreaterThan(guardAnchor);
    expect(fallbackInstallAnchor).toBeLessThan(guardCloseAnchor);
    expect(codexAnchor).toBeGreaterThan(guardCloseAnchor);
  });

  test('contains zero hardcoded secrets', () => {
    const verifyScript = readRepoFile('apps/sandbox/scripts/verify-external-harnesses.sh');
    const secretPatterns = [
      /\bsk-[A-Za-z0-9_-]{20,}\b/,
      /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
      /\bghp_[A-Za-z0-9]{20,}\b/,
      /\bAKIA[0-9A-Z]{16}\b/,
      /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
      /-----BEGIN [A-Z ]+PRIVATE KEY-----/,
    ];
    for (const text of [dockerfile, verifyScript]) {
      for (const re of secretPatterns) {
        expect(text).not.toMatch(re);
      }
    }
  });
});

describe('apps/sandbox/scripts/verify-external-harnesses.sh', () => {
  test('is executable, strict bash, and passes bash -n', () => {
    const st = statSync(VERIFY_SCRIPT_PATH);
    expect((st.mode & 0o111) !== 0).toBe(true);

    const script = readFileSync(VERIFY_SCRIPT_PATH, 'utf8');
    expect(script.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(script).toContain('set -euo pipefail');

    const check = spawnSync('bash', ['-n', VERIFY_SCRIPT_PATH], { encoding: 'utf8' });
    expect(check.status).toBe(0);
    expect(check.stderr).toBe('');
  });

  test('reports missing binaries/plugins and honors --allow-missing and --json', () => {
    const work = mkdtempSync(join(tmpdir(), 'kortix-verify-harnesses-'));
    try {
      const missingEnv = {
        ...process.env,
        KORTIX_CLAUDE_PATH: join(work, 'missing/claude'),
        KORTIX_CODEX_PATH: join(work, 'missing/codex'),
        KORTIX_DSH_PATH: join(work, 'missing/dsh'),
        KORTIX_HERMES_PATH: join(work, 'missing/hermes'),
        KORTIX_DSH_PLUGINS_DIR: join(work, 'missing/plugins'),
      };

      const failRun = spawnSync('bash', [VERIFY_SCRIPT_PATH, '--json'], {
        env: missingEnv,
        encoding: 'utf8',
      });
      expect(failRun.status).toBe(1);
      const failJson = JSON.parse(failRun.stdout);
      expect(failJson.ok).toBe(false);
      expect(failJson.allow_missing).toBe(false);
      expect(failJson.missing_count).toBe(6);

      const allowRun = spawnSync('bash', [VERIFY_SCRIPT_PATH, '--allow-missing', '--json'], {
        env: missingEnv,
        encoding: 'utf8',
      });
      expect(allowRun.status).toBe(0);
      const allowJson = JSON.parse(allowRun.stdout);
      expect(allowJson.ok).toBe(false);
      expect(allowJson.allow_missing).toBe(true);
      expect(allowJson.missing_count).toBe(6);
      expect(Object.keys(allowJson.binaries)).toEqual(['claude', 'codex', 'dsh', 'hermes']);
      expect(Object.keys(allowJson.plugins)).toEqual(['dsh-agent-teams', 'billion-context']);

      // Populate mock executable binaries and plugin directories.
      const binDir = join(work, 'bin');
      const pluginsDir = join(work, 'plugins');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(pluginsDir, 'dsh-agent-teams'), { recursive: true });
      mkdirSync(join(pluginsDir, 'billion-context'), { recursive: true });
      writeFileSync(join(pluginsDir, 'dsh-agent-teams/package.json'), '{"name":"@nanmicoder/dsh-agent-teams"}');
      writeFileSync(join(pluginsDir, 'billion-context/package.json'), '{"name":"billion-context"}');

      for (const [name, ver] of [
        ['claude', '2.1.316 (Claude Code)'],
        ['codex', 'codex-cli 0.172.0'],
        ['dsh', '0.2.2-rc.5'],
        ['hermes', 'hermes-agent 0.19.0'],
      ] as const) {
        const p = join(binDir, name);
        writeFileSync(p, `#!/usr/bin/env bash\necho '${ver}'\n`);
        chmodSync(p, 0o755);
      }

      const okRun = spawnSync('bash', [VERIFY_SCRIPT_PATH, '--json'], {
        env: {
          ...process.env,
          KORTIX_CLAUDE_PATH: join(binDir, 'claude'),
          KORTIX_CODEX_PATH: join(binDir, 'codex'),
          KORTIX_DSH_PATH: join(binDir, 'dsh'),
          KORTIX_HERMES_PATH: join(binDir, 'hermes'),
          KORTIX_DSH_PLUGINS_DIR: pluginsDir,
        },
        encoding: 'utf8',
      });
      expect(okRun.status).toBe(0);
      const okJson = JSON.parse(okRun.stdout);
      expect(okJson.ok).toBe(true);
      expect(okJson.missing_count).toBe(0);
      expect(okJson.binaries.claude.executable).toBe(true);
      expect(okJson.binaries.claude.version).toBe('2.1.316 (Claude Code)');
      expect(okJson.binaries.codex.version).toBe('codex-cli 0.172.0');
      expect(okJson.binaries.dsh.version).toBe('0.2.2-rc.5');
      expect(okJson.binaries.hermes.version).toBe('hermes-agent 0.19.0');
      expect(okJson.plugins['dsh-agent-teams'].has_manifest).toBe(true);
      expect(okJson.plugins['billion-context'].has_manifest).toBe(true);

      // Empty plugin directory without package.json must fail verification.
      rmSync(join(pluginsDir, 'billion-context/package.json'));
      const missingManifestRun = spawnSync('bash', [VERIFY_SCRIPT_PATH, '--json'], {
        env: {
          ...process.env,
          KORTIX_CLAUDE_PATH: join(binDir, 'claude'),
          KORTIX_CODEX_PATH: join(binDir, 'codex'),
          KORTIX_DSH_PATH: join(binDir, 'dsh'),
          KORTIX_HERMES_PATH: join(binDir, 'hermes'),
          KORTIX_DSH_PLUGINS_DIR: pluginsDir,
        },
        encoding: 'utf8',
      });
      expect(missingManifestRun.status).toBe(1);
      const missingManifestJson = JSON.parse(missingManifestRun.stdout);
      expect(missingManifestJson.ok).toBe(false);
      expect(missingManifestJson.missing_count).toBe(1);
      expect(missingManifestJson.plugins['billion-context'].present).toBe(true);
      expect(missingManifestJson.plugins['billion-context'].readable).toBe(true);
      expect(missingManifestJson.plugins['billion-context'].has_manifest).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
