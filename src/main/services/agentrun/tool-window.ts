import { Notification, type BrowserWindow } from 'electron';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentRunClientTool } from '../../../shared/types/agentrun';
import { IPC_CHANNELS } from '../../../shared/constants/channels';

/** One notification per claimed call. Only its click may activate the app.
 * The renderer must still acknowledge selection through its watch list. */
export function createToolFocusWaiter(parent: BrowserWindow, id: string, name: string, tool: AgentRunClientTool,
  deadline: number, signal: AbortSignal, bound: () => boolean, selected: () => boolean) {
  const current = () => !signal.aborted && Date.now() < deadline && !parent.isDestroyed() && bound();
  let notified = false;
  return async function waitForFocus() {
    let notice: Notification | undefined;
    const activate = () => {
      if (!current()) return;
      if (parent.isMinimized()) parent.restore();
      parent.show();
      parent.focus();
      parent.webContents.send(IPC_CHANNELS.AGENTRUN_SELECT_CHAT, id);
    };
    try {
      while (current()) {
        if (parent.isVisible() && parent.isFocused() && selected()) return true;
        if (!notified) {
          notified = true;
          try {
            if (Notification.isSupported()) {
              notice = new Notification({ title: name, body: tool === 'preview_snapshot' ? 'Preview snapshot' : 'Captain status' });
              notice.once('click', activate);
              notice.show();
            }
          } catch { /* Manual focus still works without notification permission. */ }
        }
        await sleep(100, undefined, { signal }).catch(() => undefined);
      }
      return false;
    } finally {
      notice?.off('click', activate);
      notice?.close();
    }
  };
}
