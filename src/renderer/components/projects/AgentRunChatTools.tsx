import React from 'react';
import type { AgentRunClientTool, AgentRunServer } from '../../../shared/types';
import { isAgentRunToolOrigin } from '../../../shared/utils/agentrun-chat';

export function AgentRunChatTools({ server, harness, inProject, tools, onChange }: {
  server?: AgentRunServer;
  harness: string;
  inProject: boolean;
  tools: AgentRunClientTool[];
  onChange: (tools: AgentRunClientTool[]) => void;
}) {
  if (!server?.signedIn || server.authKind !== 'session' || server.connectionState !== 'connected' ||
    !isAgentRunToolOrigin(server.url) || !server.capabilities?.clientToolHarnesses?.includes(harness)) return null;

  const option = (tool: AgentRunClientTool, label: string, description: string, disabled = false) => (
    <label className="flex items-start gap-2">
      <input type="checkbox" className="mt-0.5" disabled={disabled} checked={tools.includes(tool)}
        onChange={e => onChange(e.target.checked ? [...tools, tool] : tools.filter(t => t !== tool))} />
      <span><span className={disabled ? 'text-fg-4' : 'text-fg'}>{label}</span> · {description}</span>
    </label>
  );
  return (
    <fieldset className="col-span-2 space-y-2">
      <legend className="font-medium text-fg">Build tools for this chat</legend>
      <p>You can’t add tools to an existing chat. Build prepares each result locally and asks you to approve it before sharing.</p>
      {option('preview_snapshot', 'Preview snapshot', 'A picture and text outline of this chat’s preview tab.')}
      {option('captain_status', 'Captain status', inProject
        ? 'Make this chat a read-only Captain for tasks in this project on this server.'
        : 'Start a project chat to use this tool.', !inProject)}
    </fieldset>
  );
}
