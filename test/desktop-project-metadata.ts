import assert from 'assert';
import { promises as fs } from 'fs';
import { matchDesktopProjectName, matchDesktopProjectMetadata, findDesktopProjectName } from '../src/main/services/desktop-project-metadata';

const state = {
  'codex-managed-remote-connections': [{ hostId: 'remote-ssh-codex-managed:dev', hostname: 'ubuntu@dev.example', sshPort: 2222, alias: 'dev' }],
  'pinned-project-ids': ['remote-one'],
  'remote-projects': [{ id: 'remote-one', hostId: 'remote-ssh-codex-managed:dev', remotePath: '/srv/project/', label: 'Saved project' }],
  'local-projects': { one: { id: 'local-one', name: 'Local label', rootPaths: ['/work/project'] } },
};
const location = { host: 'dev.example', username: 'ubuntu', port: 2222, cwd: '/srv/project' };
assert.equal(matchDesktopProjectName(state, location), 'Saved project');
assert.equal(matchDesktopProjectName({...state,'remote-projects':[{...state['remote-projects'][0],remotePath:'~//project'}]},{...location,cwd:'/srv/project',remoteHome:'/srv'}),'Saved project');
assert.equal(matchDesktopProjectName({...state,'remote-projects':[{...state['remote-projects'][0],remotePath:'~//project'}]},location),undefined);
assert.deepEqual(matchDesktopProjectMetadata(state, location), {name:'Saved project',pinned:true,projectPath:'/srv/project'});
assert.deepEqual(matchDesktopProjectMetadata(state, {host:'local',cwd:'/work/project'}), {name:'Local label',pinned:false,projectPath:'/work/project'});
assert.equal(matchDesktopProjectMetadata({...state,'pinned-project-ids':undefined},location)?.pinned,undefined);
assert.equal(matchDesktopProjectMetadata({...state,'pinned-project-ids':[]},location)?.pinned,false);
assert.equal(matchDesktopProjectName({'electron-workspace-root-labels':{'/work/legacy':'Legacy saved name'}},{host:'local',cwd:'/work/legacy'}),'Legacy saved name');
assert.equal(matchDesktopProjectName(state, { ...location, host: 'DEV' }), 'Saved project');
assert.equal(matchDesktopProjectName(state, { ...location, host: 'ubuntu@dev.example' }), 'Saved project');
assert.equal(matchDesktopProjectName(state, { ...location, username: 'other' }), undefined);
assert.equal(matchDesktopProjectName(state, { ...location, port: 22 }), undefined);
assert.equal(matchDesktopProjectName(state, { ...location, host: 'other.example' }), undefined);
assert.equal(matchDesktopProjectName(state, { ...location, cwd: '/srv/project-other' }), undefined);
assert.equal(matchDesktopProjectName(state, { ...location, cwd: '/srv/project/subdir' }), 'Saved project');
assert.equal(matchDesktopProjectName(state, { ...location, cwd: '~/project' }), undefined);
const nestedState = {...state, 'remote-projects':[...state['remote-projects'],{...state['remote-projects'][0],id:'nested',remotePath:'/srv/project/subdir',label:'Nested project'}]};
assert.deepEqual(matchDesktopProjectMetadata(nestedState,{...location,cwd:'/srv/project/subdir/deeper'}),{name:'Nested project',pinned:false,projectPath:'/srv/project/subdir'});
assert.equal(matchDesktopProjectName(nestedState,{...location,cwd:'/srv/project/subdirectory'}),'Saved project');
assert.equal(matchDesktopProjectMetadata(state,{host:'local',cwd:'/work/project/subdir'})?.projectPath,'/work/project');
assert.equal(matchDesktopProjectName(state, { host: 'local', cwd: '/work/project' }), 'Local label');
assert.equal(matchDesktopProjectName({ title: 'Conversation title' }, location), undefined);
assert.equal(matchDesktopProjectName(null, location), undefined);
assert.equal(matchDesktopProjectName({ ...state, 'remote-projects': [null, {}, ...state['remote-projects']] }, location), 'Saved project');
assert.equal(matchDesktopProjectName({ ...state, 'remote-projects': [...state['remote-projects'], { ...state['remote-projects'][0], label: 'Conflicting label' }] }, location), undefined);
console.log('Desktop saved project labels: exact host/account/port/path matching, aliases, ambiguity and malformed input verified.');

async function verifySingleFlight() {
  const originalStat = fs.stat;
  const originalRead = fs.readFile;
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    (fs as any).stat = async () => ({ mtimeMs: 42, size: 100 });
    (fs as any).readFile = async () => { reads++; await gate; return JSON.stringify(state); };
    const lookups = Array.from({ length: 40 }, () => findDesktopProjectName(location));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1, 'concurrent cold lookups must share one metadata read');
    release();
    assert((await Promise.all(lookups)).every(name => name === 'Saved project'));
  } finally { fs.stat = originalStat; fs.readFile = originalRead; }
  console.log('Concurrent desktop metadata lookups share one read.');
}
verifySingleFlight().catch(error => { console.error(error); process.exitCode = 1; });
