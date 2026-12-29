import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostProcess } from '../hosts/workspace-host';
import { decodeBytes, PROCESSES_ENDED as STOPPED, WORKSPACE, type ComputerClient } from './computer-client';

interface Page {
  data: string;
  nextOffset: number;
  dropped: number;
  exited: boolean;
  size: number;
}

interface ProcessList {
  processes: Array<{ id: string; pid: number; argv: string[]; pty: boolean }>;
  next: number;
  truncated: boolean;
}

const CHUNK = 512 * 1024;
const BATCH_MS = 8;

export async function spawnComputerTerminal(client: ComputerClient, id: string): Promise<HostProcess> {
  // The daemon numbers processes from p1 on *each* boot. A PID can also
  // repeat. The original argv retained by process.list identifies this PTY.
  const tag = 'BUILD_TERMINAL_ID=' + randomUUID();
  let generation = client.generation;
  const child = await client.call<{ id: string; pid: number }>('process.start', {
    argv: ['env', tag, 'sh', '-i'], cwd: WORKSPACE,
    pty: { cols: 80, rows: 24 }, env: { TERM: 'xterm-256color' },
  });
  if (!child?.id || typeof child.id !== 'string' || !Number.isSafeInteger(child.pid)) {
    throw new Error('AgentRun did not return a terminal process.');
  }
  if (generation !== client.generation) throw new Error(STOPPED);

  const abort = new AbortController();
  const data = new Set<(text: string) => void>();
  const exit = new Set<(reason?: string) => void>();
  const decoder = new StringDecoder('utf8');
  let offset = 0;
  let reconnecting = false;
  let input = '';
  let writing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason: string | undefined;

  function emit(text: string) {
    if (text) data.forEach(listener => listener(text));
  }
  function end(message?: string) {
    if (abort.signal.aborted) return;
    abort.abort();
    clearTimeout(timer);
    input = '';
    reason = message;
    emit(decoder.end());
    exit.forEach(listener => listener(message));
    data.clear();
    exit.clear();
  }
  function current() {
    if (generation !== client.generation && client.lastParkGeneration !== client.generation) end(STOPPED);
    return !abort.signal.aborted && generation === client.generation;
  }
  function fail(error: unknown, action: string) {
    if (abort.signal.aborted) return;
    const code = (error as { code?: string })?.code;
    if (code === 'asleep') {
      if (action === 'input') emit('\r\n[Asleep. Input not sent.]\r\n');
      return;
    }
    if (code === 'not_found' || code === 'gone') {
      if (generation === client.generation) client.markProcessesEnded();
      return end(STOPPED);
    }
    if (code === 'unsupported') return end('AgentRun does not support terminal ' + action + '.');
    end('Terminal ' + action + ' failed. Open a new terminal.');
  }

  async function sameProcess() {
    let from = 0;
    while (current()) {
      const page = await client.call<ProcessList>('process.list', { from }, abort.signal);
      const entry = page.processes.find(item => item.id === child.id);
      if (entry) return entry.pty && entry.pid === child.pid && entry.argv[1] === tag;
      if (!page.truncated || !Number.isSafeInteger(page.next) || page.next <= from) break;
      from = page.next;
    }
    return false;
  }

  async function pump() {
    let retries = 0;
    while (!abort.signal.aborted) {
      try {
        if (!current()) {
          if (abort.signal.aborted) return;
          // A panel's hello or an explicit wake can unpark this run. Never
          // send another poll, queued input, or a signal while it sleeps.
          reconnecting = true;
          clearTimeout(timer);
          timer = undefined;
          if (input) emit('\r\n[Asleep. Input not sent.]\r\n');
          input = '';
          const parked = client.lastParkGeneration;
          await client.waitUntilReady(abort.signal);
          if (abort.signal.aborted || parked !== client.generation) continue;
          generation = parked;
          retries = 0;
        }
        if (reconnecting) {
          if (retries) await delay(50 * 2 ** (retries - 1), undefined, { signal: abort.signal });
          const same = await sameProcess();
          if (!current()) continue;
          if (!same) {
            client.markProcessesEnded();
            return end(STOPPED);
          }
          reconnecting = false;
          scheduleWrite();
        }
        const page = await client.call<Page>('process.read', {
          id: child.id, stream: 'pty', offset, waitMs: 20_000,
        }, abort.signal);
        if (!current()) continue;
        retries = 0;
        const bytes = decodeBytes(page.data);
        if (bytes.length > CHUNK ||
            !Number.isSafeInteger(page.dropped) || page.dropped < 0 ||
            !Number.isSafeInteger(page.nextOffset) || page.nextOffset !== offset + page.dropped + bytes.length ||
            !Number.isSafeInteger(page.size) || page.size < page.nextOffset || typeof page.exited !== 'boolean') {
          return end('Invalid AgentRun terminal output.');
        }
        offset = page.nextOffset;
        if (page.dropped) {
          emit(decoder.end());
          emit('\r\n[Output gap: ' + page.dropped + ' bytes lost]\r\n');
        }
        emit(decoder.write(bytes));
        if (page.exited) return end();
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === 'asleep' && generation !== client.generation) continue;
        if (code !== 'transport' || ++retries > 5) return fail(error, 'read');
        reconnecting = true;
      }
    }
  }

  // Keep the long poll independent of writes. HTTP has no sequence field,
  // so only one input batch can be in flight. Never replay a failed write.
  function scheduleWrite() {
    if (!timer && !writing && !reconnecting && input && current()) timer = setTimeout(flush, BATCH_MS);
  }
  async function flush() {
    timer = undefined;
    if (!current() || reconnecting) return;
    writing = true;
    const bytes = Buffer.from(input);
    input = '';
    try {
      for (let at = 0; at < bytes.length; at += CHUNK) {
        if (!current()) return;
        if (reconnecting) return end('Terminal input interrupted.');
        await client.call('process.write', {
          id: child.id, data: bytes.subarray(at, at + CHUNK).toString('base64'),
        }, abort.signal);
      }
    } catch (error) {
      fail(error, 'input');
    } finally {
      writing = false;
      scheduleWrite();
    }
  }

  return {
    id,
    onData(listener) {
      if (abort.signal.aborted) return;
      const first = data.size === 0;
      data.add(listener);
      if (first) void pump();
    },
    onExit(listener: (reason?: string) => void) {
      if (abort.signal.aborted) listener(reason);
      else exit.add(listener);
    },
    write(text) {
      if (!current()) return;
      if (reconnecting) return emit('\r\n[Reconnecting. Input not sent.]\r\n');
      if (input.length + text.length > 8 * 1024 * 1024) {
        return emit('\r\n[Terminal input too large. Input not sent.]\r\n');
      }
      input += text;
      scheduleWrite();
    },
    resize(cols, rows) {
      if (!current() || reconnecting || ![cols, rows].every(n => Number.isInteger(n) && n > 0 && n <= 65535)) return;
      void client.call('process.resize', { id: child.id, cols, rows }, abort.signal)
        .catch(error => fail(error, 'resize'));
    },
    close() {
      if (abort.signal.aborted) return;
      const canSignal = current() && !reconnecting;
      end();
      if (canSignal) {
        void client.call('process.signal', { id: child.id, signal: 'HUP' }).catch(() => {
          console.warn('[AgentRun] Could not confirm terminal close.');
        });
      }
    },
  };
}
