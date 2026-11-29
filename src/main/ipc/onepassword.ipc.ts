import { BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants/channels';
import type { BrowserFillCredentialsRequest, BrowserFillCredentialsResult } from '../../shared/types';
import { browserService } from '../services/browser.service';
import { OnePasswordError, onePasswordService } from '../services/onepassword.service';
import { APP_NAME } from '../../shared/constants/brand';

/**
 * 1Password IPC is callable only from Build's own app windows: never from a
 * <webview> guest (the pages being filled), and there is deliberately no
 * agent/MCP route to any of it.
 */
function assertAppRenderer(event: IpcMainInvokeEvent): BrowserWindow {
  const sender = event.sender;
  const win = BrowserWindow.fromWebContents(sender);
  const frame = event.senderFrame;
  const fromMainFrame = Boolean(frame)
    && frame?.processId === sender.mainFrame.processId
    && frame?.routingId === sender.mainFrame.routingId;
  if (!win || sender.getType() !== 'window' || !fromMainFrame) {
    throw new Error(`1Password is only available from the ${APP_NAME} app window.`);
  }
  return win;
}

function userMessage(error: unknown): string {
  if (error instanceof OnePasswordError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

export function registerOnePasswordHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.ONEPASSWORD_STATUS, async (event) => {
    assertAppRenderer(event);
    return onePasswordService.status();
  });

  ipcMain.handle(
    IPC_CHANNELS.ONEPASSWORD_LIST_FOR_URL,
    async (event, pageUrl: unknown, options: unknown) => {
      assertAppRenderer(event);
      if (typeof pageUrl !== 'string' || pageUrl.length > 8192) throw new Error('Invalid page URL.');
      const opts = (options && typeof options === 'object' ? options : {}) as { includeAll?: unknown; refresh?: unknown };
      try {
        return await onePasswordService.listLoginsForUrl(pageUrl, {
          includeAll: opts.includeAll === true,
          refresh: opts.refresh === true,
        });
      } catch (error) {
        throw new Error(userMessage(error));
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_FILL_CREDENTIALS,
    async (event, request: unknown): Promise<BrowserFillCredentialsResult> => {
      assertAppRenderer(event);
      const req = request as Partial<BrowserFillCredentialsRequest> | null;
      if (
        !req
        || typeof req.sessionId !== 'string' || req.sessionId.length === 0 || req.sessionId.length > 200
        || typeof req.webContentsId !== 'number' || !Number.isInteger(req.webContentsId)
        || typeof req.itemKey !== 'string' || req.itemKey.length > 200
      ) {
        return { success: false, filled: [], error: 'Invalid fill request.' };
      }

      // The target must be a webview embedded in the very window asking.
      const guest = browserService.getRegisteredWebview(req.sessionId, req.webContentsId);
      if (!guest || guest.hostWebContents?.id !== event.sender.id) {
        return { success: false, filled: [], error: 'This browser tab is no longer available.' };
      }

      try {
        const { logins } = await onePasswordService.listLoginsForUrl(guest.getURL(), { includeAll: true });
        const listed = logins.find((login) => login.key === req.itemKey);
        if (!listed) return { success: false, filled: [], error: 'That 1Password login is no longer available.' };

        const itemKey = req.itemKey;
        return await browserService.fillCredentials(
          { sessionId: req.sessionId, webContentsId: req.webContentsId },
          listed.urls,
          () => onePasswordService.getCredential(itemKey),
          { submit: req.submit === true, allowSiteMismatch: req.allowSiteMismatch === true },
        );
      } catch (error) {
        return { success: false, filled: [], error: userMessage(error) };
      }
    },
  );
}
