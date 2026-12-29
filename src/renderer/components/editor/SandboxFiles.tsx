import React, { useEffect, useState } from 'react';
import { ArrowUp, FileText, Folder, RefreshCw } from 'lucide-react';
import { useEditorStore } from '../../stores/editor.store';

type Entries = Awaited<ReturnType<typeof window.electronAPI.fs.listFiles>>;

// The file IPC returns a recursive list. Browse it in place without a second
// remote request for each directory.
export function SandboxFiles({ sessionId, onSelect }: { sessionId: string; onSelect: () => void }) {
  const [entries, setEntries] = useState<Entries>();
  const [directory, setDirectory] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const openFile = useEditorStore(state => state.openFile);
  useEffect(() => {
    let cancelled = false;
    setEntries(undefined);
    setError('');
    window.electronAPI.fs.listFiles(sessionId)
      .then(files => { if (!cancelled) setEntries(files); })
      .catch(cause => { if (!cancelled) setError(String(cause)); });
    return () => { cancelled = true; };
  }, [sessionId, revision]);

  const parent = (path: string) => path.substring(0, path.lastIndexOf('/'));
  const children = entries?.filter(entry => parent(entry.relativePath) === directory)
    .sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1);

  return (
    <div className="absolute inset-0 overflow-auto text-[13px] text-fg-2">
      <div className="sticky top-0 flex items-center gap-2 border-b border-line bg-ink-1 px-3 py-2">
        {directory && <button title="Parent folder" onClick={() => setDirectory(parent(directory))}><ArrowUp size={14} /></button>}
        <span className="flex-1 truncate font-mono">{directory || 'Workspace'}</span>
        <button title="Refresh files" onClick={() => setRevision(value => value + 1)}><RefreshCw size={14} /></button>
      </div>
      {(!children?.length || error) && (
        <div role="status" className="p-4 text-fg-4">{error || (children ? 'Empty folder' : 'Loading files…')}</div>
      )}
      {children?.map(entry => (
        <button key={entry.relativePath} className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/5"
          onClick={() => {
            if (entry.type === 'folder') return setDirectory(entry.relativePath);
            onSelect();
            void openFile(entry.path, undefined, sessionId);
          }}>
          {entry.type === 'folder' ? <Folder size={14} /> : <FileText size={14} />}
          <span className="truncate">{entry.name}</span>
        </button>
      ))}
    </div>
  );
}
