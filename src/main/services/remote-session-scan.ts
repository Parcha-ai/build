/** Runs on the remote host. Reads bounded headers/tails and explicit title indices. */
export const REMOTE_SESSION_SCAN = String.raw`
import os,json,glob,sqlite3
from pathlib import Path
home=os.path.expanduser('~')
codex=os.environ.get('CODEX_HOME',os.path.join(home,'.codex'))
result=[];complete=True
def records(p,tail=False):
 global complete
 try:
  with open(p,'rb') as f:
   if tail:
    f.seek(0,2);size=f.tell();f.seek(max(0,size-262144))
    if f.tell():f.readline()
   data=f.read(262144)
  for line in data.splitlines():
   try:
    row=json.loads(line)
    if isinstance(row,dict):yield row
   except (ValueError,UnicodeError):pass
 except OSError:complete=False
def read_json(p):
 try:
  with open(p,'rb') as f:data=f.read(16777217)
  return json.loads(data) if len(data)<=16777216 else {}
 except (OSError,ValueError,UnicodeError):return {}
def text(value):return value.strip()[:500] if isinstance(value,str) else ''
def user_title(value):
 value=text(value)
 if not value or value.startswith(('<','# AGENTS.md','[Request interrupted')):return ''
 return value[:160]
def is_subagent(source):
 if isinstance(source,dict):return 'subagent' in source or 'sub_agent' in source
 return isinstance(source,str) and ('subagent' in source.lower() or 'sub_agent' in source.lower())
def title_of(r):
 msg=r.get('message',{});msg=msg if isinstance(msg,dict) else {}
 c=msg.get('content',r.get('content',''))
 if isinstance(c,list):c=' '.join(x.get('text','') for x in c if isinstance(x,dict) and isinstance(x.get('text',''),str))
 return user_title(c)
codex_titles={}
index_path=os.path.join(codex,'session_index.jsonl')
if os.path.isfile(index_path):
 try:
  with open(index_path,'r',encoding='utf-8') as f:
   for line in f:
    try:
     r=json.loads(line)
     if isinstance(r,dict) and isinstance(r.get('id'),str) and text(r.get('thread_name')):codex_titles[r['id']]=text(r['thread_name'])
    except (ValueError,UnicodeError):pass
 except (OSError,UnicodeError):pass
# Native desktop title and archive state are authoritative when present. Query
# metadata only; read-only URI prevents creating or modifying a database.
codex_threads={}
def db_version(p):
 try:return int(os.path.basename(p)[6:-7])
 except ValueError:return -1
for db in sorted(glob.glob(os.path.join(codex,'state_*.sqlite')),key=db_version,reverse=True):
 try:
  connection=sqlite3.connect(Path(db).resolve().as_uri()+'?mode=ro',uri=True,timeout=1)
  try:
   columns={r[1] for r in connection.execute('PRAGMA table_info(threads)')}
   if not {'id','title'}.issubset(columns):continue
   selected=[key for key in ('id','title','archived','source') if key in columns]
   for values in connection.execute('SELECT '+','.join(selected)+' FROM threads'):
    row=dict(zip(selected,values))
    if isinstance(row.get('id'),str):codex_threads.setdefault(row['id'],row)
  finally:connection.close()
 except (sqlite3.Error,OSError):complete=False
labels={};project_pins={}
state=read_json(os.path.join(codex,'.codex-global-state.json'))
if isinstance(state,dict):
 roots=state.get('electron-workspace-root-labels',{})
 if isinstance(roots,dict):
  for root,label in roots.items():
   if isinstance(root,str) and root.startswith('/') and text(label):labels[os.path.realpath(root)]=text(label)
 pinned_ids=state.get('pinned-project-ids')
 projects=state.get('local-projects',{})
 if isinstance(projects,dict):
  for project in projects.values():
   if not isinstance(project,dict) or not isinstance(project.get('rootPaths'),list):continue
   for root in project['rootPaths']:
    if isinstance(root,str) and root.startswith('/'):
     canonical_root=os.path.realpath(root)
     if text(project.get('name')):labels[canonical_root]=text(project['name'])
     if isinstance(pinned_ids,list) and isinstance(project.get('id'),str):project_pins[canonical_root]=project['id'] in pinned_ids
claude_indices={}
def scan_error(error):
 global complete
 complete=False
roots=[('claude',os.path.join(home,'.claude/projects')),('codex',os.path.join(codex,'sessions'))]
for harness,root in roots:
 paths=[]
 try:os.stat(root)
 except FileNotFoundError:continue
 except OSError:complete=False;continue
 for directory,dirs,files in os.walk(root,onerror=scan_error):
  depth=len(os.path.relpath(directory,root).split(os.sep)) if directory!=root else 0
  if harness=='claude' and depth>=1:dirs[:]=[]
  if harness=='claude' and depth!=1:continue
  paths.extend(os.path.join(directory,f) for f in files if f.endswith('.jsonl'))
 for p in paths:
  if os.path.basename(p).startswith('agent-'):continue
  rows=list(records(p));native='';cwd='';title='';branch='';skip=False
  if harness=='codex':
   meta=next((r.get('payload') for r in rows if r.get('type')=='session_meta' and isinstance(r.get('payload'),dict)),{})
   source=meta.get('source','')
   if is_subagent(source):continue
   native=meta.get('id','');cwd=meta.get('cwd','');git=meta.get('git',{});branch=git.get('branch','') if isinstance(git,dict) else ''
   db_row=codex_threads.get(native,{}) if isinstance(native,str) else {}
   if db_row.get('archived') in (1,True,'1') or is_subagent(db_row.get('source')):continue
   title=(user_title(codex_titles.get(native,'')) or user_title(db_row.get('title'))) if isinstance(native,str) else ''
   if not title:
    for r in rows:
     payload=r.get('payload',{})
     if r.get('type')=='event_msg' and isinstance(payload,dict) and payload.get('type')=='user_message':
      title=user_title(payload.get('message'))
      if title:break
  else:
   for r in rows:
    if r.get('isSidechain'):skip=True;break
    native=native or r.get('sessionId','');cwd=cwd or r.get('cwd','');branch=branch or r.get('gitBranch','')
    if not title and r.get('type')=='user':title=title_of(r)
   if skip:continue
   directory=os.path.dirname(p)
   if directory not in claude_indices:
    index=read_json(os.path.join(directory,'sessions-index.json'))
    entries=index.get('entries',[]) if isinstance(index,dict) else []
    claude_indices[directory]={r.get('sessionId'):r for r in entries if isinstance(r,dict) and isinstance(r.get('sessionId'),str)} if isinstance(entries,list) else {}
   indexed=claude_indices[directory].get(native,{}) if isinstance(native,str) else {}
   title=user_title(indexed.get('customTitle')) or user_title(indexed.get('summary')) or title
   for r in records(p,True):
    if r.get('type')=='custom-title' and r.get('sessionId',native)==native:title=user_title(r.get('customTitle')) or title
  if not isinstance(native,str) or not native or not isinstance(cwd,str) or not cwd.startswith('/'):
   complete=False;continue
  try:os.stat(cwd)
  except FileNotFoundError:continue
  except OSError:complete=False;continue
  if not os.path.isdir(cwd):continue
  try:stat=os.stat(p)
  except OSError:complete=False;continue
  cwd=os.path.realpath(cwd)
  title=title or ('Claude' if harness=='claude' else 'Codex')+' conversation in '+(os.path.basename(cwd) or cwd)
  project_roots=[root for root in set(labels)|set(project_pins) if cwd==root or cwd.startswith(root.rstrip('/')+'/')]
  project_root=max(project_roots,key=len) if project_roots else None
  item=dict(harness=harness,nativeId=native,cwd=cwd,title=title,branch=text(branch),mtime=stat.st_mtime,created=stat.st_ctime,projectName=labels.get(project_root,''))
  if project_root:item['projectPath']=project_root
  if project_root in project_pins:item['projectPinned']=project_pins[project_root]
  result.append(item)
print(json.dumps(dict(sessions=result,complete=complete,remoteHome=os.path.realpath(home)),separators=(',',':')))
`;
export interface RemoteSessionMetadata { harness: 'claude' | 'codex'; nativeId: string; cwd: string; title: string; branch: string; mtime: number; created: number; projectName?: string; projectPinned?: boolean; projectPath?: string }
export interface RemoteSessionScanResult { sessions: RemoteSessionMetadata[]; complete: boolean; remoteHome?: string }
export function parseRemoteSessionScan(raw: string): RemoteSessionScanResult {
 const value: unknown = JSON.parse(raw);
 const envelope = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
 const rows = Array.isArray(value) ? value : envelope?.sessions;
 if (!Array.isArray(rows)) throw new Error('Remote discovery returned invalid metadata.');
 const sessions = rows.filter((r): r is RemoteSessionMetadata => r && (r.harness === 'claude' || r.harness === 'codex') && typeof r.nativeId === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(r.nativeId) && typeof r.cwd === 'string' && r.cwd.startsWith('/') && !/[\0\r\n]/.test(r.cwd) && typeof r.title === 'string' && typeof r.branch === 'string' && Number.isFinite(r.mtime) && Number.isFinite(r.created) && (r.projectName === undefined || typeof r.projectName === 'string') && (r.projectPinned === undefined || typeof r.projectPinned === 'boolean') && (r.projectPath === undefined || typeof r.projectPath === 'string' && r.projectPath.startsWith('/') && !/[\0\r\n]/.test(r.projectPath)));
 return { sessions, complete: envelope?.complete === true && sessions.length === rows.length, ...(typeof envelope?.remoteHome === 'string' && envelope.remoteHome.startsWith('/') && !/[\0\r\n]/.test(envelope.remoteHome) ? { remoteHome: envelope.remoteHome } : {}) };
}
/** Compatibility for callers that do not reconcile absent rows. */
export function parseRemoteSessionMetadata(raw: string): RemoteSessionMetadata[] {
 return parseRemoteSessionScan(raw).sessions;
}
