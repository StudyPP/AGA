// 终端的 WebSocket：ws://localhost:端口/api/terminals/<id>/ws?from=<字节偏移>
// 握手时检查 Host、Origin（必须是 AGA 自己的端口）和令牌（放在子协议里，不进网址和日志），都对了才交给 TerminalManager。
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { TermHub } from './terminals.ts';

export const TERM_PROTOCOL = 'aga-term';
const PATH_RE = /^\/api\/terminals\/([\w-]{1,64})\/ws$/;

/** Host 必须是本机的这个端口（挡住 DNS 重绑定：别的域名解析到 127.0.0.1 也不行） */
export function hostOk(host: string | undefined, port: number): boolean {
  return host === `localhost:${port}` || host === `127.0.0.1:${port}`;
}

/** Origin 必须正好是 AGA 自己的页面（本机别的端口上的预览页、开发服务器都不行） */
export function originOk(origin: string | undefined, port: number): boolean {
  return origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`;
}

/** 按固定时间比较令牌 */
export function tokenOk(got: string | undefined | null, token: string): boolean {
  if (!got || !token) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Sec-WebSocket-Protocol 里要有 aga-term 和 tok.<令牌> */
function protocolToken(header: string | undefined): string | null {
  const list = (header ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.includes(TERM_PROTOCOL)) return null;
  return list.find((p) => p.startsWith('tok.'))?.slice(4) ?? null;
}

function reject(socket: Duplex, code: 403 | 404 | 400) {
  const text = code === 403 ? 'Forbidden' : code === 404 ? 'Not Found' : 'Bad Request';
  try { socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* 已经断了 */ }
  socket.destroy();
}

const toBuffer = (d: RawData): Buffer => (Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d));

export interface TermWsOptions {
  hub: TermHub;
  token: string;
  /** 服务实际监听的端口（随机端口时 listen 之后才知道） */
  port: () => number;
}

export interface TermWs {
  /** http 服务的 upgrade 事件交给它 */
  handle(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** 退出时断开所有连接 */
  close(): void;
}

export function createTermWs(o: TermWsOptions): TermWs {
  const wss = new WebSocketServer({
    noServer: true, maxPayload: 1 << 20, perMessageDeflate: false,
    // 只回 aga-term，令牌不回给浏览器
    handleProtocols: (protocols) => (protocols.has(TERM_PROTOCOL) ? TERM_PROTOCOL : false),
  });
  // 还在握手的连接也要能在退出时断开
  const sockets = new Set<Duplex>();

  return {
    handle(req, socket, head) {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => { /* 对方断开 */ });
      const port = o.port();
      const url = new URL(req.url ?? '/', 'http://localhost');
      const m = PATH_RE.exec(url.pathname);
      if (!m) return reject(socket, 404);
      if (!hostOk(req.headers.host, port) || !originOk(req.headers.origin, port)) return reject(socket, 403);
      if (!tokenOk(protocolToken(req.headers['sec-websocket-protocol'] as string | undefined), o.token)) return reject(socket, 403);
      const tid = m[1];
      if (!o.hub.has(tid)) return reject(socket, 404);
      const fromRaw = url.searchParams.get('from');
      const from = fromRaw === null ? 0 : Number(fromRaw);
      wss.handleUpgrade(req, socket, head, (ws) => {
        const sock = {
          send: (d: Buffer | string) => { if (ws.readyState === WebSocket.OPEN) ws.send(d, { binary: typeof d !== 'string' }); },
          get bufferedAmount() { return ws.bufferedAmount; },
          close: (code: number, reason?: string) => ws.close(code, reason),
        };
        const conn = o.hub.attach(tid, sock, Number.isFinite(from) && from >= 0 ? Math.floor(from) : -1);
        if (!conn) { ws.close(4004, 'not-found'); return; }
        ws.on('message', (d, binary) => conn.message(toBuffer(d), binary));
        ws.on('close', () => conn.close());
        ws.on('error', () => { /* close 里处理 */ });
      });
    },
    close() {
      for (const c of wss.clients) c.terminate();
      for (const s of sockets) s.destroy();
      sockets.clear();
      wss.close();
    },
  };
}
