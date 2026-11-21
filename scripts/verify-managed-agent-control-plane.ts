import assert from 'assert';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

const types = read('src/shared/types/index.ts');
const tabs = read('src/renderer/components/chat/ForkTabs.tsx');
const roomPanel = read('src/renderer/components/managed-work/JobRoomPanel.tsx');
const roomService = read('src/main/services/job-room.service.ts');
const openclaw = read('src/main/services/openclaw.service.ts');
const claude = read('src/main/services/claude.service.ts');

assert.match(types, /managedAgentRole\?: ManagedAgentRole/, 'agent identity must persist on each Build tab');
assert.match(types, /interface ManagedJobRoom[\s\S]*?entries: JobRoomEntry\[\]/, 'managed sessions must have a durable shared room');
assert.match(tabs, /managedAgentRole === 'manager'[\s\S]*?ShieldCheck/, 'the manager must be represented distinctly in the tab bar');
assert.match(tabs, /managedAgentRole: 'manager'[\s\S]*?Attach Q/, 'an existing remote Q session must attach as the manager tab');
assert.match(tabs, /managedAgentRole: 'builder'[\s\S]*?managedAgentLabel: `Agent/, 'new tabs must become independent builder agents');
assert.match(roomPanel, /Shared Job Room|shared coordination/i, 'the room must be visible beside the active agent');
assert.match(roomService, /entries: \[\.\.\.current\.entries, entry\]/, 'coordination updates must be append-only');
assert.match(openclaw, /read_job_room[\s\S]*?post_job_room_entry/, 'Q must be able to read and write the shared room through tools');
assert.match(claude, /<build_job_room>[\s\S]*?Recent coordination/, 'worker prompts must receive current shared coordination context');
assert.match(claude, /ReadJobRoom[\s\S]*?PostJobRoom[\s\S]*?build-job-room/, 'native Build agents must be able to coordinate through Job Room tools');

console.log('Managed agent control plane verifier passed');
