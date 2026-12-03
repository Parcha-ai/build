import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { Harness, MetaWorkflowMode } from '../../shared/types';
import { APP_NAME } from '../../shared/constants/brand';

export function assertNativeManagerWorkersSupported(harness: Harness): void {
  if (harness !== 'claude' && harness !== 'codex' && harness !== 'cursor' && harness !== 'opencode') {
    throw new Error(`Manager + workers is not supported by ${APP_NAME}'s ${harness} adapter yet. Choose another workflow or a supported harness.`);
  }
}

export function nativeManagerInstructions(harness: Harness): string {
  return [
    'Native manager + workers workflow is active.',
    `You are the accountable manager in the ${harness} harness. Use its native subagent tools for bounded worker assignments when work can be separated.`,
    'Before delegation, define each worker\'s objective, owned files or read-only scope, dependencies, and expected evidence. Workers share the workspace: preserve other workers\' changes and avoid overlapping edits.',
    `Delegate independent work concurrently when useful. Keep coordination and integration with the manager. Never launch another harness, create ${APP_NAME} tabs, or claim delegation without actually invoking a native subagent tool.`,
    'All workers inherit the current permissions, planning restrictions, and user constraints. A plan or read-only turn must remain read-only; do not escalate permissions to enable delegation.',
    'Wait for workers, inspect their results and diffs, integrate changes, and run appropriate verification. Resolve failures yourself before the final answer. Do not end with a handoff while workers are still running.',
    'If a native delegation tool is unavailable, report that limitation explicitly; do not claim that workers ran. Small indivisible tasks may be completed directly with a brief explanation.',
  ].join('\n');
}

export function claudeManagerAgents(): Record<string, AgentDefinition> {
  return {
    'build-worker': {
      description: 'Implement a bounded independent task with explicitly assigned file ownership.',
      prompt: 'Complete only the manager-assigned scope. You share the workspace with other workers: do not revert their edits. Respect inherited permissions and plan mode. Do not delegate further. Report changed files, checks, results, and blockers to the manager.',
      model: 'inherit',
      disallowedTools: ['Agent', 'Task'],
    },
    'build-reviewer': {
      description: 'Review implementation and run bounded verification requested by the manager.',
      prompt: 'Inspect the manager-assigned changes, run relevant checks when permitted, and return concrete findings and evidence. Do not edit files or delegate. Respect inherited permissions and user constraints.',
      model: 'inherit',
      tools: ['Read', 'Glob', 'Grep', 'Bash'],
    },
  };
}

export function codexManagerConfigArgs(workflow?: MetaWorkflowMode): string[] {
  return workflow === 'manager-workers'
    ? ['--config', 'features.multi_agent=true', '--config', 'agents.max_threads=4']
    : [];
}
