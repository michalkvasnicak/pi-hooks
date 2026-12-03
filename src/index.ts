import picomatch from 'picomatch';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { loadConfig, type Check, type ToolRule } from './config.js';
import { RepositoryRegistryService } from './services/repository-registry.js';
import { CheckRunnerService } from './services/check-runner.js';
import { CheckFailureService } from './services/check-failure.js';

function matches(rule: ToolRule, toolName: string, input: Record<string, unknown>): boolean {
  if (!picomatch.isMatch(toolName, rule.match.tool)) return false;
  return Object.entries(rule.match.arguments ?? {}).every(
    ([key, pattern]) =>
      typeof input[key] === 'string' && picomatch.isMatch(input[key] as string, pattern),
  );
}

export default function (pi: ExtensionAPI): void {
  const repositories = new RepositoryRegistryService(new CheckRunnerService());
  const failureMessages = new CheckFailureService();
  let checks: Check[] = [];
  let failFast = true;
  let maxRetries = 3;
  let retriesUsed = 0;
  let hasMutated = false;
  let toolRules: ToolRule[] = [];
  let checksEnabled = true;

  pi.registerCommand('checks', {
    description: 'Control automatic checks: /checks off|on|status',
    getArgumentCompletions: (prefix) => {
      const options = ['off', 'on', 'status'].filter((option) => option.startsWith(prefix));
      return options.length > 0 ? options.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      switch (args.trim()) {
        case 'off':
          checksEnabled = false;
          ctx.ui.setStatus('pi-hooks-checks', 'Checks off');
          ctx.ui.notify('Automatic checks disabled', 'info');
          break;
        case 'on':
          if (!checksEnabled) {
            try {
              await repositories.getOrCreate(ctx.cwd).snapshot(checks);
            } catch (error) {
              ctx.ui.notify(`Could not enable checks: ${String(error)}`, 'error');
              return;
            }
            hasMutated = false;
            retriesUsed = 0;
            checksEnabled = true;
          }
          ctx.ui.setStatus('pi-hooks-checks', undefined);
          ctx.ui.notify('Automatic checks enabled', 'info');
          break;
        case '':
        case 'status':
          ctx.ui.notify(`Automatic checks are ${checksEnabled ? 'on' : 'off'}`, 'info');
          break;
        default:
          ctx.ui.notify('Usage: /checks off|on|status', 'warning');
      }
    },
  });

  pi.on('session_start', async (_event, ctx) => {
    retriesUsed = 0;
    hasMutated = false;
    try {
      const loadedConfig = loadConfig(ctx.cwd);
      const config = loadedConfig?.agent_before_settle;
      checks = config?.checks ?? [];
      failFast = config?.failFast ?? true;
      maxRetries = config?.maxRetries ?? 3;
      toolRules = loadedConfig?.tool_call?.rules ?? [];
      await repositories.getOrCreate(ctx.cwd).snapshot(checks);
    } catch (error) {
      checks = [];
      failFast = true;
      maxRetries = 3;
      toolRules = [];
      ctx.ui.notify(`pi-hooks: ${(error as Error).message}`, 'error');
    }
  });

  pi.on('tool_call', (event) => {
    const rule = toolRules.find(
      (candidate) =>
        candidate.action === 'block' && matches(candidate, event.toolName, event.input),
    );
    if (rule?.action === 'block') return { block: true, reason: rule.reason };
  });

  pi.on('tool_result', (event) => {
    if (!event.isError && (event.toolName === 'edit' || event.toolName === 'write')) {
      hasMutated = true;
    }
    const rule = toolRules.find(
      (candidate) =>
        candidate.action === 'nudge' && matches(candidate, event.toolName, event.input),
    );
    if (rule?.action !== 'nudge') return;
    return {
      content: [
        ...event.content,
        { type: 'text' as const, text: `\n\n[pi-hooks nudge] ${rule.text}` },
      ],
      structuredContent: event.structuredContent,
    };
  });

  pi.on('agent_before_settle', async (event, ctx) => {
    if (!checksEnabled || !hasMutated || checks.length === 0) return;
    const repository = repositories.getOrCreate(ctx.cwd);
    const results = await repository.check(checks, {
      event: { outcome: event.outcome },
      failFast,
      onProgress: (progress) => {
        switch (progress.type) {
          case 'started': {
            const name = progress.check.name?.trim() || String(progress.index + 1);
            ctx.ui.setStatus('pi-hooks', `Running: ${name}`);
            break;
          }
          case 'succeeded':
          case 'failed':
            ctx.ui.setStatus('pi-hooks', undefined);
            break;
          case 'skipped':
            break;
        }
      },
    });
    const failures = await Promise.all(
      results.map(({ check, index, error }) => {
        const name = check.name?.trim() || String(index + 1);
        return failureMessages.format(name, error);
      }),
    );

    if (failures.length === 0) {
      retriesUsed = 0;
      return;
    }
    const shouldContinue = retriesUsed < maxRetries;
    if (shouldContinue) retriesUsed++;
    return {
      entries: failures.map((failure) => ({
        type: 'custom_message' as const,
        customType: 'pi-hooks-check-failure',
        content: failure,
        display: true,
      })),
      continue: shouldContinue,
    };
  });
}
