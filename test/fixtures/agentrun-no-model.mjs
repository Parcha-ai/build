// The integration test checks API admission with no runner, so no model call should run.
export default function noModel() {
  throw new Error('Unexpected model request in the AgentRun machine test');
}
