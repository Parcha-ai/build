import assert from 'assert';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'fs';
import os from 'os';
import path from 'path';
import { REMOTE_SESSION_SCAN, parseRemoteSessionMetadata, parseRemoteSessionScan } from '../src/main/services/remote-session-scan';
import { remoteSessionId, remoteEndpoint } from '../src/main/services/remote-session-discovery';
const fixture = mkdtempSync(path.join(os.tmpdir(), 'build-discovery-'));
try {
 const repo = path.join(fixture, "repo's actual project"); mkdirSync(repo);
 const put = (name: string, rows: unknown[]) => { const file = path.join(fixture,name); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n')); };
 put('.claude/projects/encoded-not-a-path/main-session.jsonl', [{ type: 'user', sessionId: 'claude-12345', cwd: repo, message: { content: 'Conversation title, not project' }}]);
 put('.claude/projects/encoded-not-a-path/agent-worker.jsonl', [{sessionId:'hidden-worker',cwd:repo}]);
 put('.claude/projects/encoded-not-a-path/sidechain-session.jsonl', [{sessionId:'hidden-sidechain',cwd:repo,isSidechain:true}]);
 put('.codex/sessions/2026/09/29/main.jsonl', [{type:'session_meta',payload:{id:'codex-12345',cwd:repo,source:'cli'}},{type:'event_msg',payload:{type:'user_message',message:'Codex title'}}]);
 put('.codex/sessions/2026/09/29/worker.jsonl', [{type:'session_meta',payload:{id:'hidden-codex',cwd:repo,source:{subagent:{parent_thread_id:'codex-12345'}}}}]);
 put('.codex/archived_sessions/archived.jsonl', [{type:'session_meta',payload:{id:'archived-codex',cwd:repo}}]);
 put('.codex/session_index.jsonl', [{id:'codex-12345',thread_name:'Earlier name'}, {id:'codex-12345',thread_name:'Native renamed thread'}]);
 writeFileSync(path.join(fixture,'.codex/.codex-global-state.json'), JSON.stringify({'pinned-project-ids':['project-one'],'local-projects':{one:{id:'project-one',name:'Explicit remote project',rootPaths:[repo]}}}));
 writeFileSync(path.join(fixture,'.claude/projects/encoded-not-a-path/sessions-index.json'), JSON.stringify({entries:[{sessionId:'claude-12345',summary:'Indexed Claude name'}]}));
 const output = execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}});
 const rows = parseRemoteSessionMetadata(output);
 assert.equal(parseRemoteSessionScan(output).complete,true);
 assert.equal(parseRemoteSessionScan(output).remoteHome,realpathSync(fixture));
 assert.equal(rows.length,2); assert(rows.every(row => row.cwd===realpathSync(repo)));
 assert.equal(rows.find(row=>row.harness==='codex')?.title,'Native renamed thread');
 assert.equal(rows.find(row=>row.harness==='claude')?.title,'Indexed Claude name');
 assert(rows.every(row=>row.projectName==='Explicit remote project'));
 assert(rows.every(row=>row.projectPinned===true),'project pin applies to both harnesses at exact saved root');
 assert(rows.every(row=>row.projectPath===realpathSync(repo)));
 put('.claude/projects/encoded-not-a-path/main-session.jsonl', [{type:'user',sessionId:'claude-12345',cwd:repo,message:{content:'First question'}},{type:'custom-title',sessionId:'claude-12345',customTitle:'Latest custom title'}]);
 const renamed = parseRemoteSessionScan(execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}}));
 assert.equal(renamed.sessions.find(row=>row.harness==='claude')?.title,'Latest custom title');
 // Exercise actual read-only SQLite scanning, including DB-only archive/source flags.
 execFileSync('python3', ['-c', `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute('CREATE TABLE threads (id TEXT,title TEXT,archived INTEGER,source TEXT)')
c.executemany('INSERT INTO threads VALUES (?,?,?,?)', [('codex-12345','Native desktop SQLite title',0,'cli'),('archived-in-db','Archived title',1,'cli'),('worker-in-db','Worker title',0,'{"subagent":{}}')])
c.commit();c.close()`, path.join(fixture,'.codex/state_5.sqlite')]);
 for (const id of ['archived-in-db','worker-in-db']) put(`.codex/sessions/2026/09/29/${id}.jsonl`,[{type:'session_meta',payload:{id,cwd:repo,source:'cli'}}]);
 put('.claude/projects/encoded-not-a-path/injected.jsonl',[
  {type:'user',sessionId:'claude-injected',cwd:repo,message:{content:'<conversation_sync>injected context</conversation_sync>'}},
  {type:'user',sessionId:'claude-injected',cwd:repo,message:{content:'<selected-element>injected</selected-element>'}},
  {type:'user',sessionId:'claude-injected',cwd:repo,message:{content:'Fix the useful request'}},
 ]);
 put('.claude/projects/encoded-not-a-path/untitled.jsonl',[{type:'user',sessionId:'claude-untitled',cwd:repo,message:{content:'<system-reminder>context</system-reminder>'}}]);
 const native = parseRemoteSessionScan(execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}}));
 assert.equal(native.complete,true);
 assert.equal(native.sessions.find(row=>row.nativeId==='codex-12345')?.title,'Native renamed thread','explicit native index rename wins over raw DB prompt');
 assert(!native.sessions.some(row=>['archived-in-db','worker-in-db'].includes(row.nativeId)));
 assert.equal(native.sessions.find(row=>row.nativeId==='claude-injected')?.title,'Fix the useful request');
 assert.equal(native.sessions.find(row=>row.nativeId==='claude-untitled')?.title,`Claude conversation in ${path.basename(repo)}`);
 writeFileSync(path.join(fixture,'.codex/session_index.jsonl'),'');
 const fallback = parseRemoteSessionScan(execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}}));
 assert.equal(fallback.sessions.find(row=>row.nativeId==='codex-12345')?.title,'Native desktop SQLite title','DB title used without explicit index rename');
 execFileSync('python3',['-c',`import sqlite3,sys
c=sqlite3.connect(sys.argv[1]);c.execute("UPDATE threads SET title=? WHERE id=?",('<mission_control_policy>injected</mission_control_policy>','codex-12345'));c.commit();c.close()`,path.join(fixture,'.codex/state_5.sqlite')]);
 writeFileSync(path.join(fixture,'.claude/projects/encoded-not-a-path/sessions-index.json'),JSON.stringify({entries:[{sessionId:'claude-injected',summary:'<selected-element>injected</selected-element>'}]}));
 const sanitized = parseRemoteSessionScan(execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}}));
 assert.equal(sanitized.sessions.find(row=>row.nativeId==='codex-12345')?.title,'Codex title','injected DB title falls back to real user message');
 assert.equal(sanitized.sessions.find(row=>row.nativeId==='claude-injected')?.title,'Fix the useful request','injected native summary cannot replace useful request');
 writeFileSync(path.join(fixture,'.codex/.codex-global-state.json'),JSON.stringify({'pinned-project-ids':[],'local-projects':{one:{id:'project-one',name:'Explicit remote project',rootPaths:[repo]}}}));
 const unpinned = parseRemoteSessionScan(execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}}));
 assert(unpinned.sessions.every(row=>row.projectPinned===false),'native unpin is explicit false when metadata available');
 writeFileSync(path.join(fixture,'.codex/.codex-global-state.json'),JSON.stringify({'pinned-project-ids':['parent'],'local-projects':{one:{id:'parent',name:'Containing parent',rootPaths:[fixture]}}}));
 const contained = parseRemoteSessionScan(execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}}));
 assert(contained.sessions.every(row=>row.projectPath===realpathSync(fixture) && row.projectName==='Containing parent' && row.projectPinned===true),'sessions inside saved roots inherit native project metadata');
 put('.codex/sessions/2026/09/29/partial.jsonl',[{type:'session_meta',payload:null}]);
 const partial = parseRemoteSessionScan(execFileSync('python3',['-c',REMOTE_SESSION_SCAN],{encoding:'utf8',env:{...process.env,HOME:fixture,CODEX_HOME:path.join(fixture,'.codex')}}));
 assert.equal(partial.complete,false,'malformed/unreadable metadata must not authorize destructive reconciliation');
 assert.equal(parseRemoteSessionScan(JSON.stringify(rows)).complete,false,'legacy array protocol cannot imply completeness');
 assert.deepEqual(new Set(rows.map(row => row.harness)),new Set(['claude','codex']));
 const config={host:'M',username:'ubuntu',port:22,privateKeyPath:'/unused',remoteWorkdir:repo};
 assert.equal(remoteEndpoint(config),remoteEndpoint({...config,host:'m'}));
 assert.notEqual(remoteSessionId(config,rows[0]),remoteSessionId({...config,port:2222},rows[0]));
 assert.notEqual(remoteSessionId(config,rows[0]),remoteSessionId(config,{...rows[0],harness:rows[0].harness==='claude'?'codex':'claude'}));
 assert.deepEqual(parseRemoteSessionMetadata('[{"harness":"codex","nativeId":"bad"}]'),[]);
 console.log('Remote metadata discovery: canonical location, both harnesses, hidden/archived exclusion, endpoint identity passed.');
} finally { rmSync(fixture,{recursive:true,force:true}); }
