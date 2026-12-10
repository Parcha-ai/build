// npx tsx test/new-chat-sdk-sentinel.test.ts
// SSH chats carry sdkSessionId 'new' until their first turn. The new-chat settings row
// (New worktree + Branch) and prepareChatWorktree must treat that as not started, or the
// row hides and the worktree step refuses, leaving the composer's send silently dead.
import assert from 'assert';
import { hasStartedSdkSession } from '../src/shared/utils/sdk-session';

assert.strictEqual(hasStartedSdkSession('new'), false);
assert.strictEqual(hasStartedSdkSession(undefined), false);
assert.strictEqual(hasStartedSdkSession(''), false);
assert.strictEqual(hasStartedSdkSession('0f2c1d4e-real-sdk-id'), true);
console.log('new-chat-sdk-sentinel: ok');
