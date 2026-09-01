import assert from 'assert';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '..');
const sessionStore = fs.readFileSync(path.join(root, 'src/renderer/stores/session.store.ts'), 'utf8');

const sendMessageStart = sessionStore.indexOf('sendMessage: async (sessionId, message, attachments, opts) => {');
const loadMessagesStart = sessionStore.indexOf('\n  loadMessages:', sendMessageStart);
const sendMessageMethod = sendMessageStart >= 0 && loadMessagesStart > sendMessageStart
  ? sessionStore.slice(sendMessageStart, loadMessagesStart)
  : '';

assert.ok(sendMessageMethod, 'must find renderer sendMessage implementation');

const normalSendStart = sendMessageMethod.indexOf('sendMessage: async (sessionId, message, attachments, opts) => {');
const optimisticComment = sendMessageMethod.indexOf('pressing Enter must always produce a chat bubble');
const addUserMessageIndex = sendMessageMethod.indexOf('state.addMessage(sessionId, userMessage);');
const optimisticStreamingIndex = sendMessageMethod.indexOf('state.setStreaming(sessionId, true);');
const preVisibleSendPath = sendMessageMethod.slice(normalSendStart, addUserMessageIndex);
const postVisibleRemoteProbeIndex = sendMessageMethod.indexOf('window.electronAPI.ssh.hasActiveRemoteProcess(sessionId)', addUserMessageIndex);
const setStreamingIndex = sendMessageMethod.indexOf('setStreaming(sessionId, true);');
const secureScanIndex = sendMessageMethod.indexOf('window.electronAPI.secureKeys.interceptAndReplace');
const sanitizedUpdateIndex = sendMessageMethod.indexOf('if (modifiedText !== message) {');
const supplementalPersistIndex = sendMessageMethod.indexOf('persistSupplementalMessage(sessionId, outboundUserMessage)');
const ipcSendIndex = sendMessageMethod.indexOf('window.electronAPI.claude.sendMessage(');

assert.ok(normalSendStart >= 0, 'must locate send branch');
assert.ok(optimisticComment > normalSendStart, 'normal send branch must document immediate feedback behavior');
assert.ok(addUserMessageIndex > normalSendStart, 'normal send branch must add a user message');
assert.doesNotMatch(
  preVisibleSendPath,
  /hasActiveRemoteProcess|hasActiveQuery/,
  'renderer sendMessage must not block visible feedback on backend or remote active-process probes',
);
assert.ok(postVisibleRemoteProbeIndex > addUserMessageIndex, 'remote-active probe must run only after the user message is visible');
assert.ok(optimisticStreamingIndex > addUserMessageIndex, 'working indicator must start after the optimistic user bubble');
assert.ok(optimisticStreamingIndex < postVisibleRemoteProbeIndex, 'working indicator must start before backend/remote probes');
assert.ok(addUserMessageIndex < secureScanIndex, 'user message must be shown before secure-key scanning');
assert.ok(setStreamingIndex === -1 || setStreamingIndex >= optimisticStreamingIndex, 'legacy streaming activation must not precede optimistic activation');
assert.ok(sanitizedUpdateIndex > secureScanIndex, 'sanitized text must update the optimistic bubble after scanning');
assert.ok(supplementalPersistIndex > sanitizedUpdateIndex, 'supplemental persistence must use the sanitized outbound user message');
assert.ok(ipcSendIndex > supplementalPersistIndex, 'Claude IPC send must run after sanitized message preparation');
assert.match(
  sendMessageMethod,
  /catch \(error\) \{\s*console\.warn\('\[SessionStore\] Secure-key scan failed; sending original text:', error\);/,
  'secure-key scanning must not strand the optimistic send state on failure',
);

console.log('immediate user message verifier passed');
