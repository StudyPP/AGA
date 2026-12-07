import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { createTermWs, hostOk, originOk, tokenOk, type TermWs } from '../server/terminal-ws.ts';
import type { TermConn, TermHub, TermSocket } from '../server/terminals.ts';
import { waitFor } from './helpers.ts';

const TOKEN = 'a'.repeat(64);

/** 假的终端管理：记下连接、收到的帧；有 t1 一个终端，缓存里是 "hello world" */
class FakeHub implements TermHub {
  ring = Buffer.from('hello world');
  socks: TermSocket[] = [];
  got: { data: string; binary: boolean }[] = [];
  closed = 0;
  has(tid: string) { return tid === 't1'; }
  attach(tid: string, sock: TermSocket, from: number): TermConn | null {
    if (tid !== 't1') return null;
    const prev = this.socks.at(-1);
    if (prev) { prev.send(JSON.stringify({ t: 'replaced' })); prev.close(4001, 'replaced'); }
    this.socks.push(sock);
    sock.send(JSON.stringify({ t: 'hello', start: 0, end: this.ring.length, from }));
    if (from >= 0 && from < this.ring.length) sock.send(this.ring.subarray(from));
    return {
      message: (data, binary) => this.got.push({ data: data.toString('utf8'), binary }),
      close: () => { this.closed++; },
    };
  }
}

let server: Server;
let port = 0;
let hub: FakeHub;
let tw: TermWs;

before(async () => {
  hub = new FakeHub();
  server = createServer((_q, res) => res.end('ok'));
  tw = createTermWs({ hub, token: TOKEN, port: () => port });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/api/terminals/')) return socket.destroy();
    tw.handle(req, socket, head);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
});

after(() => { tw.close(); server.close(); });

interface Opts { path?: string; origin?: string | null; host?: string; protocols?: string[] }
function connect(o: Opts = {}) {
  const headers: Record<string, string> = {};
  if (o.origin !== null) headers.origin = o.origin ?? `http://localhost:${port}`;
  if (o.host) headers.host = o.host;
  return new WebSocket(`ws://127.0.0.1:${port}${o.path ?? '/api/terminals/t1/ws?from=0'}`, o.protocols ?? ['aga-term', `tok.${TOKEN}`], { headers });
}

/** 握手失败时的 HTTP 状态；连上了返回 101 */
function status(ws: WebSocket): Promise<number | 'destroyed'> {
  return new Promise((resolve) => {
    ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); res.resume(); });
    ws.on('open', () => { resolve(101); ws.close(); });
    ws.on('error', () => resolve('destroyed'));
  });
}

/** 收帧直到条件成立 */
function collect(ws: WebSocket) {
  const frames: (string | Buffer)[] = [];
  ws.on('message', (d, binary) => frames.push(binary ? Buffer.from(d as Buffer) : d.toString()));
  return frames;
}

describe('terminal websocket checks', () => {
  it('compares origins, hosts and tokens exactly', () => {
    assert.equal(hostOk('localhost:80', 80), true);
    assert.equal(hostOk('127.0.0.1:80', 80), true);
    assert.equal(hostOk('evil.test:80', 80), false);
    assert.equal(hostOk(undefined, 80), false);
    assert.equal(originOk('http://localhost:80', 80), true);
    assert.equal(originOk('http://localhost:81', 80), false);
    assert.equal(originOk('https://localhost:80', 80), false);
    assert.equal(tokenOk(TOKEN, TOKEN), true);
    assert.equal(tokenOk(TOKEN.slice(1), TOKEN), false);
    assert.equal(tokenOk('', ''), false);
  });

  it('rejects a wrong, missing or other-port Origin', async () => {
    assert.equal(await status(connect({ origin: 'http://evil.test' })), 403);
    assert.equal(await status(connect({ origin: null })), 403);
    assert.equal(await status(connect({ origin: `http://localhost:${port + 1}` })), 403);
  });

  it('rejects a rebinding Host', async () => {
    assert.equal(await status(connect({ host: `evil.test:${port}` })), 403);
  });

  it('rejects a missing or wrong token', async () => {
    assert.equal(await status(connect({ protocols: ['aga-term'] })), 403);
    assert.equal(await status(connect({ protocols: ['aga-term', `tok.${'b'.repeat(64)}`] })), 403);
    assert.equal(await status(connect({ protocols: [`tok.${TOKEN}`] })), 403);
  });

  it('returns 404 for unknown terminals and drops other upgrades', async () => {
    assert.equal(await status(connect({ path: '/api/terminals/nope/ws' })), 404);
    assert.equal(await status(connect({ path: '/api/terminals/t1/other' })), 404);
    assert.equal(await status(connect({ path: '/socket' })), 'destroyed');
  });
});

describe('terminal websocket session', () => {
  it('accepts the right handshake and echoes only aga-term', async () => {
    const ws = connect();
    await new Promise((r) => ws.on('open', r));
    assert.equal(ws.protocol, 'aga-term');
    ws.close();
  });

  it('round-trips input and output and replays from an offset', async () => {
    const ws = connect({ path: '/api/terminals/t1/ws?from=6' });
    const frames = collect(ws);
    await new Promise((r) => ws.on('open', r));
    await waitFor(() => frames.length >= 2);
    assert.equal(JSON.parse(frames[0] as string).from, 6);
    assert.ok(Buffer.isBuffer(frames[1]));
    assert.equal(frames[1].toString(), 'world');
    ws.send(Buffer.from('ls\r'));
    ws.send(JSON.stringify({ t: 'resize', cols: 100, rows: 30 }));
    await waitFor(() => hub.got.length >= 2);
    assert.deepEqual(hub.got.slice(-2), [{ data: 'ls\r', binary: true }, { data: '{"t":"resize","cols":100,"rows":30}', binary: false }]);
    // 服务端主动发的文字帧和二进制帧
    hub.socks.at(-1)!.send(Buffer.from([0xe4, 0xbd, 0xa0]));
    await waitFor(() => frames.length >= 3);
    assert.equal((frames[2] as Buffer).toString(), '你');
    const closed = hub.closed;
    ws.close();
    await waitFor(() => hub.closed === closed + 1);
  });

  it('closes with 1009 when a frame is too big', async () => {
    const ws = connect();
    await new Promise((r) => ws.on('open', r));
    const code = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    ws.on('error', () => {});
    ws.send(Buffer.alloc((1 << 20) + 1));
    assert.equal(await code, 1009);
  });

  it('tells the first viewer it was replaced when a second one attaches', async () => {
    const a = connect();
    const fa = collect(a);
    await new Promise((r) => a.on('open', r));
    const closedA = new Promise<number>((r) => a.on('close', (c) => r(c)));
    const b = connect();
    await new Promise((r) => b.on('open', r));
    assert.equal(await closedA, 4001);
    assert.ok(fa.some((f) => typeof f === 'string' && JSON.parse(f).t === 'replaced'));
    b.close();
  });

  it('drops open sockets when the server closes', async () => {
    const extra = createServer();
    let p2 = 0;
    const tw2 = createTermWs({ hub: new FakeHub(), token: TOKEN, port: () => p2 });
    extra.on('upgrade', (req, socket, head) => tw2.handle(req, socket, head));
    await new Promise<void>((r) => extra.listen(0, '127.0.0.1', () => r()));
    p2 = (extra.address() as AddressInfo).port;
    const ws = new WebSocket(`ws://127.0.0.1:${p2}/api/terminals/t1/ws`, ['aga-term', `tok.${TOKEN}`], { headers: { origin: `http://localhost:${p2}` } });
    await new Promise((r) => ws.on('open', r));
    const closed = new Promise((r) => ws.on('close', r));
    tw2.close();
    extra.close();
    await closed;
  });
});
