import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { AmiTunnelManager, probeAmi } from '../src/ami/tunnel-manager.js';
import { makeConfig } from '../src/config.js';

function cfg(overrides = {}) {
  return makeConfig({
    AMI_TUNNEL_AUTO_START: 'true',
    AMI_TUNNEL_SSH_HOST: 'example.invalid',
    AMI_TUNNEL_SSH_USER: 'tester',
    ...overrides,
  });
}

async function listen(t, greeting = 'Asterisk Call Manager/2.7.0\r\n') {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    if (greeting) socket.write(greeting);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

test('Detect an existing AMI tunnel by real banner, without creating a second tunnel', async t => {
  const port = await listen(t);
  let launches = 0;
  const manager = new AmiTunnelManager({
    config: cfg({AMI_PORT: String(port)}),
    launch: async () => { launches++; },
  });
  const result = await manager.ensure();
  assert.equal(result.state, 'ready');
  assert.equal(result.reused, true);
  assert.equal(launches, 0);
  assert.equal(manager.status.state, 'reused');
});

test('Refuse to start SSH when the local port belongs to another service', async t => {
  const port = await listen(t, 'HTTP/1.1 200 OK\r\n');
  let launches = 0;
  const manager = new AmiTunnelManager({
    config: cfg({AMI_PORT: String(port)}),
    launch: async () => { launches++; },
  });
  const result = await manager.ensure();
  assert.equal(result.state, 'occupied');
  assert.equal(launches, 0);
});

test('Probe treats an empty port as free rather than mistaking it for a valid tunnel', async () => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  assert.equal((await probeAmi({port,timeoutMs: 200})).state, 'free');
});

test('When port is free, create a forward once and reuse it on the next startup', async t => {
  const reservation = net.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  let server;
  let launches = 0;
  const manager = new AmiTunnelManager({
    config: cfg({AMI_PORT: String(port)}),
    launch: async () => {
      launches++;
      server = net.createServer(sock => { sock.write('Asterisk Call Manager/2.7.0\r\n'); sock.on('error', () => {}); });
      await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    },
  });
  t.after(async () => { if (server) await new Promise(resolve => server.close(resolve)); });
  const results = await Promise.all([manager.ensure({ interactive: true }), manager.ensure({ interactive: true })]);
  assert.equal(results[0].state, 'ready');
  assert.equal(results[1].state, 'ready');
  assert.equal(launches, 1);
  assert.equal(manager.status.state, 'created');
  assert.equal((await manager.ensure()).state, 'ready');
  assert.equal(launches, 1);
});

test('When SSH launch fails, service reports failure without touching existing processes', async () => {
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  let launches = 0;
  const manager = new AmiTunnelManager({
    config: cfg({AMI_PORT: String(port)}),
    launch: async () => { launches++; throw Error('Permission denied (publickey,password)'); },
  });
  const result = await manager.ensure({ interactive: false });
  assert.equal(result.state, 'unavailable');
  assert.equal(launches, 1);
  assert.match(manager.status.lastError, /Permission denied/);
  assert.equal((await manager.ensure({interactive: false})).state, 'waiting');
  assert.equal(launches, 1);
});

test('Auto-start refuses to forward to an external AMI_HOST', () => {
  assert.throws(() => cfg({AMI_HOST: '0.0.0.0'}), /AMI_HOST=127.0.0.1/);
});

test('Tunnel management can be disabled without accessing network', async () => {
  const manager = new AmiTunnelManager({
    config: makeConfig({ AMI_TUNNEL_AUTO_START: 'false' }),
    probe: () => { throw Error('Should not be called'); },
  });
  assert.equal((await manager.ensure()).state, 'disabled');
});
