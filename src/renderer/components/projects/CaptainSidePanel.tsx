import React, { useEffect, useMemo } from 'react';
import { Kanban, X } from 'lucide-react';
import type { Session } from '../../../shared/types';
import type { Project } from '../../../shared/types/workspace';
import { distinctCrewName, isCrewCaptain } from '../../../shared/utils/captain';
import { harnessFromModel } from '../../../shared/utils/message-recovery';
import { useSessionStore } from '../../stores/session.store';
import { useCaptainTabs, useCaptainTabsStore } from '../../stores/captain-tabs.store';
import { FACTORY_TAB } from '../../utils/captain-tabs';
import { openLinkInAppBrowser } from '../../utils/open-link-in-browser';
import { getSessionDisplayName } from '../../utils/session-display';
import HarnessIcon from '../brand/HarnessIcon';
import ChatContainer from '../chat/ChatContainer';
import FactoryBoard from '../factory/FactoryBoard';
import { CaptainMessageLog } from './ProjectView';

/**
 * On a Captain's screen the side panel's tab strip starts with Factory and the
 * agents opened from its cards, ahead of any browser tabs. MainContent draws
 * these in the side panel header and content area.
 */

const tabClass = (active: boolean) =>
  `group flex h-7 flex-shrink-0 items-center gap-2 whitespace-nowrap rounded-[8px] pl-2.5 text-[12.5px] transition-colors cursor-pointer ${
    active ? 'bg-white/[0.08] text-fg' : 'text-fg-4 hover:bg-white/[0.04] hover:text-fg-2'
  }`;

function useTabSessions(captainId: string): Session[] {
  const { tabs } = useCaptainTabs(captainId);
  const sessions = useSessionStore((s) => s.sessions);
  return useMemo(
    () => tabs.map((id) => sessions.find((s) => s.id === id)).filter((s): s is Session => Boolean(s)),
    [tabs, sessions],
  );
}

/** Factory, then one tab per opened agent. `active` is the effective selection. */
export function CaptainSideTabs({ captainId, active }: { captainId: string; active: string }) {
  const select = useCaptainTabsStore((s) => s.select);
  const close = useCaptainTabsStore((s) => s.close);
  const sessions = useTabSessions(captainId);
  const names = sessions.map(getSessionDisplayName);
  return (
    <>
      <div
        role="tab"
        tabIndex={0}
        aria-selected={active === FACTORY_TAB}
        onClick={() => select(captainId, FACTORY_TAB)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') select(captainId, FACTORY_TAB); }}
        className={`${tabClass(active === FACTORY_TAB)} pr-2.5`}
        title="Factory board"
        data-captain-tab={FACTORY_TAB}
      >
        <Kanban size={13} strokeWidth={1.8} className="flex-shrink-0" />
        Factory
      </div>
      {sessions.map((s, index) => {
        const isActive = active === s.id;
        return (
          <div
            key={s.id}
            role="tab"
            tabIndex={0}
            aria-selected={isActive}
            title={names[index]}
            onClick={() => select(captainId, s.id)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') select(captainId, s.id); }}
            onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); close(captainId, s.id); } }}
            className={`${tabClass(isActive)} pr-1`}
            data-captain-tab={s.id}
          >
            <HarnessIcon harness={harnessFromModel(s.model)} size={12} className={isActive ? 'text-fg-3' : ''} />
            <span className="max-w-[180px] truncate">{distinctCrewName(names[index], names)}</span>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); close(captainId, s.id); }}
              className={`ml-0.5 rounded-[5px] p-0.5 text-fg-5 hover:bg-white/10 hover:text-fg ${isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
              aria-label={`Close ${names[index]}`}
              title="Close tab"
              data-captain-tab-close={s.id}
            >
              <X size={11} />
            </button>
          </div>
        );
      })}
    </>
  );
}

function AgentTabPane({ session }: { session: Session }) {
  const loadMessages = useSessionStore((s) => s.loadMessages);
  useEffect(() => {
    void loadMessages(session.id);
  }, [session.id, loadMessages]);
  return <ChatContainer session={session} />;
}

/** The board (kept mounted) or the selected agent's chat. */
export function CaptainSideContent({ captain, project, active }: { captain: Session; project: Project; active: string }) {
  const select = useCaptainTabsStore((s) => s.select);
  const prune = useCaptainTabsStore((s) => s.prune);
  const sessions = useSessionStore((s) => s.sessions);
  const tabSessions = useTabSessions(captain.id);
  const mission = isCrewCaptain(captain);
  useEffect(() => {
    if (sessions.length > 0) prune(captain.id, (id) => sessions.some((s) => s.id === id));
  }, [captain.id, sessions, prune]);
  const agent = active === FACTORY_TAB ? undefined : tabSessions.find((s) => s.id === active);
  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden" data-captain-side={captain.id}>
      <div className={`min-h-0 flex-1 flex-col overflow-hidden ${agent ? 'hidden' : 'flex'}`} data-captain-factory-pane>
        <div className="min-h-0 flex-1 overflow-hidden">
          <FactoryBoard
            projectId={project.id}
            captainId={mission ? captain.id : undefined}
            onOpenLink={(url) => { void openLinkInAppBrowser(url, captain.id, { forceInApp: true, newTab: true }); }}
            onOpenSession={(id) => select(captain.id, id)}
          />
        </div>
        <CaptainMessageLog projectId={project.id} captainId={mission ? captain.id : undefined} />
      </div>
      {agent && (
        <div className="flex min-h-0 flex-1 overflow-hidden" data-captain-agent-pane={agent.id}>
          <AgentTabPane key={agent.id} session={agent} />
        </div>
      )}
    </div>
  );
}
