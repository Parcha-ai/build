/**
 * Talk to a running Codex app-server daemon through `codex app-server proxy`.
 *
 * The managed daemon (started by ChatGPT/Codex remote control) holds the
 * single writer lock for every thread it has loaded, so Build's own
 * app-server can never resume those threads ("already has an active writer").
 * The daemon's control socket speaks JSON-RPC over WebSocket on a Unix socket
 * (codex-rs/app-server-transport/src/transport/unix_socket.rs), and
 * `app-server proxy` only relays raw bytes between stdio and that socket. This
 * adapter runs the WebSocket client over the proxy's stdio and exposes the
 * newline-delimited JSON streams CodexAppServerConnection already reads.
 */
import { Duplex, PassThrough, Writable, type Readable } from 'node:stream';
import WebSocket from 'ws';

export const CODEX_DAEMON_PROXY_ARGS = ['app-server', 'proxy'];

export interface CodexDaemonStreams {
  /** Write newline-delimited JSON-RPC here; each line becomes one WS message. */
  input: Writable;
  /** Newline-delimited JSON-RPC from the daemon. */
  output: Readable;
}

/** Join a process's stdin/stdout into the socket-like duplex `ws` expects. */
function stdioSocket(stdin: Writable, stdout: Readable): Duplex {
  const socket = new Duplex({
    read() {
      stdout.resume();
    },
    write(chunk, encoding, callback) {
      if (stdin.destroyed || stdin.writableEnded) {
        callback(new Error('Codex daemon proxy stdin is closed'));
        return;
      }
      stdin.write(chunk, encoding, callback);
    },
    final(callback) {
      stdin.end();
      callback();
    },
  });
  stdout.on('data', (data: Buffer) => {
    if (!socket.push(data)) stdout.pause();
  });
  stdout.once('end', () => socket.push(null));
  stdout.once('error', (error) => socket.destroy(error));
  stdin.once('error', (error) => socket.destroy(error));
  // http/ws call these on real sockets; the proxy pipe has no such knobs.
  const noop = () => socket;
  Object.assign(socket, { setNoDelay: noop, setTimeout: noop, setKeepAlive: noop, ref: noop, unref: noop });
  return socket;
}

export function connectCodexDaemonOverStdio(stdin: Writable, stdout: Readable): CodexDaemonStreams {
  const socket = stdioSocket(stdin, stdout);
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => socket as unknown as import('node:net').Socket,
    perMessageDeflate: false,
    maxPayload: 256 * 1024 * 1024,
  });
  const output = new PassThrough();
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('close', () => reject(new Error('Codex daemon closed the connection before it opened')));
  });
  opened.catch(() => undefined);

  ws.on('message', (data: WebSocket.RawData) => {
    const text = Array.isArray(data) ? Buffer.concat(data).toString('utf8') : data.toString();
    for (const line of text.split('\n')) {
      if (line.trim()) output.write(`${line}\n`);
    }
  });
  ws.on('error', (error) => {
    console.warn('[Codex Daemon] WebSocket error:', error.message);
  });
  // `app-server proxy` only exits once its stdin closes, even after the daemon
  // hangs up. Leaving it open strands a live-looking SSH bridge job that
  // blocks the session's queue, so end the process input with the socket.
  const closeProcessInput = () => {
    if (!stdin.writableEnded && !stdin.destroyed) stdin.end();
  };
  ws.on('close', () => {
    output.end();
    closeProcessInput();
  });

  let pending = '';
  const input = new Writable({
    write(chunk, _encoding, callback) {
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop() || '';
      opened
        .then(() => {
          for (const line of lines) if (line.trim()) ws.send(line);
          callback();
        })
        .catch((error) => callback(error instanceof Error ? error : new Error(String(error))));
    },
    final(callback) {
      opened
        .then(() => ws.close(), () => undefined)
        .finally(() => {
          // Don't wait on the close handshake: the proxy must see EOF either way.
          setTimeout(closeProcessInput, 2_000).unref?.();
          callback();
        });
    },
  });
  input.once('error', () => output.end());
  return { input, output };
}
