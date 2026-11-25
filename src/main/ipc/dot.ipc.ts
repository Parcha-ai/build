import { session as electronSession, type IpcMain } from 'electron';
import { arcBrowserImportService } from '../services/arc-browser-import.service';
import { Q_PANEL_PARTITION } from '../../shared/constants/dot';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import { chatGptDotService } from '../services/chatgpt-dot.service';

/** ChatGPT Dot (Q): read-only status. Sending happens in the official web page (QPanel). */
export function registerDotHandlers(ipcMain: IpcMain, broadcast: (channel: string, ...args: unknown[]) => void): void {
  chatGptDotService.setChangeListener((state) => broadcast(IPC_CHANNELS.DOT_STATE_CHANGED, state));
  ipcMain.handle(IPC_CHANNELS.DOT_GET_STATE, () => chatGptDotService.getState());
  ipcMain.handle(IPC_CHANNELS.DOT_REFRESH, () => chatGptDotService.refresh());
  // Reuse the user's existing ChatGPT login from Arc: only ChatGPT/OpenAI cookies go into Q's partition.
  ipcMain.handle(IPC_CHANNELS.DOT_IMPORT_ARC_LOGIN, async (_event, profileId: unknown) => {
    if (typeof profileId !== 'string') throw new Error('Invalid Arc profile.');
    const result = await arcBrowserImportService.importCookies(profileId, electronSession.fromPartition(Q_PANEL_PARTITION), {
      hostSuffixes: ['chatgpt.com', 'openai.com'],
    });
    console.log(`[Dot] Imported ${result.imported} ChatGPT cookies from Arc (${result.failed} failed)`);
    return result;
  });
}
