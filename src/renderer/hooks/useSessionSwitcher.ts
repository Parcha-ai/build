import { useState, useEffect, useCallback, useRef } from 'react';
import { useSessionStore } from '../stores/session.store';
import { useUIStore } from '../stores/ui.store';
import { focusComposer } from '../stores/workspace.store';
import { readMru, switcherOrder, touchMru, writeMru } from '../utils/session-mru';

/** Open a chat from the switcher: leave the full-width views that would hide it, then focus its composer. */
export function openFromSwitcher(sessionId: string): void {
  const ui = useUIStore.getState();
  if (ui.isCommandCenterActive) ui.toggleCommandCenter();
  if (ui.isFactoryActive) ui.toggleFactory();
  if (ui.isAgentViewActive) ui.toggleAgentView();
  if (ui.isTasksViewActive) ui.toggleTasksView();
  if (sessionId !== useSessionStore.getState().activeSessionId) void useSessionStore.getState().setActiveSession(sessionId);
  focusComposer(sessionId);
}

interface SwitcherState {
  isOpen: boolean;
  selectedIndex: number;
  orderedSessionIds: string[];
}

export function useSessionSwitcher() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const [state, setState] = useState<SwitcherState>({
    isOpen: false,
    selectedIndex: 0,
    orderedSessionIds: [],
  });

  const stateRef = useRef(state);
  stateRef.current = state;
  const switcherActiveRef = useRef(false);
  const focusBeforeRef = useRef<Element | null>(null);

  // Remember every chat visited, however it was opened.
  useEffect(() => {
    if (activeSessionId) writeMru(touchMru(readMru(), activeSessionId));
  }, [activeSessionId]);

  // Core actions — used by both native keyboard and IPC paths
  const doOpen = useCallback((direction: 'next' | 'prev') => {
    const { sessions, activeSessionId: current } = useSessionStore.getState();
    const ordered = switcherOrder(sessions, readMru(), current);
    if (ordered.length === 0 || (ordered.length === 1 && ordered[0] === current)) return;
    // The current chat is first, so one press goes to the previous one. With no chat open, start at the top.
    const first = ordered[0] === current ? 1 : 0;
    focusBeforeRef.current = document.activeElement;
    const newState: SwitcherState = {
      isOpen: true,
      selectedIndex: direction === 'prev' ? ordered.length - 1 : first,
      orderedSessionIds: ordered,
    };
    setState(newState);
    stateRef.current = newState;
    switcherActiveRef.current = true;
  }, []);

  const doCycle = useCallback((direction: 'next' | 'prev') => {
    // From the ref, not a state updater: a quick Ctrl release must see this press.
    const prev = stateRef.current;
    const len = prev.orderedSessionIds.length;
    if (!len) return;
    const next = { ...prev, selectedIndex: (prev.selectedIndex + (direction === 'next' ? 1 : len - 1)) % len };
    stateRef.current = next;
    setState(next);
  }, []);

  const confirmAndClose = useCallback(() => {
    const s = stateRef.current;
    if (s.isOpen) {
      const selectedId = s.orderedSessionIds[s.selectedIndex];
      if (selectedId) openFromSwitcher(selectedId);
    }
    const closed: SwitcherState = { isOpen: false, selectedIndex: 0, orderedSessionIds: [] };
    setState(closed);
    stateRef.current = closed;
    switcherActiveRef.current = false;
  }, []);

  const cancelAndClose = useCallback(() => {
    const closed: SwitcherState = { isOpen: false, selectedIndex: 0, orderedSessionIds: [] };
    setState(closed);
    stateRef.current = closed;
    switcherActiveRef.current = false;
    (focusBeforeRef.current as HTMLElement | null)?.focus?.();
    focusBeforeRef.current = null;
  }, []);

  useEffect(() => {
    // Native keyboard — works when renderer (chat/sidebar) has focus
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        const direction = e.shiftKey ? 'prev' : 'next';
        if (!switcherActiveRef.current) doOpen(direction);
        else doCycle(direction);
      }
      if (e.key === 'Escape' && switcherActiveRef.current) {
        e.preventDefault();
        cancelAndClose();
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control' && switcherActiveRef.current) {
        confirmAndClose();
      }
    };

    // IPC from main process — works when webview has focus
    // (webview's before-input-event forwards Ctrl+Tab/Ctrl release)
    const ipcUnsub = (window as any).electronAPI?.app?.onSessionSwitcher?.((data: { action: string }) => {
      if (data.action === 'next' || data.action === 'prev') {
        if (!switcherActiveRef.current) doOpen(data.action);
        else doCycle(data.action);
      } else if (data.action === 'confirm') {
        if (switcherActiveRef.current) confirmAndClose();
      }
    });

    // Switching to another app swallows the Ctrl release, which used to leave the switcher stuck open.
    const handleBlur = () => {
      setTimeout(() => {
        if (switcherActiveRef.current && !document.hasFocus()) cancelAndClose();
      }, 0);
    };

    window.addEventListener('blur', handleBlur);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);

    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      ipcUnsub?.();
    };
  }, [doOpen, doCycle, confirmAndClose, cancelAndClose]);

  return {
    isOpen: state.isOpen,
    selectedIndex: state.selectedIndex,
    orderedSessionIds: state.orderedSessionIds,
    closeSwitcher: cancelAndClose,
  };
}
