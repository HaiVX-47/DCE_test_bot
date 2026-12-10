import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { AmiClient } from '../src/ami/client.js';
import { AmiFramer } from '../src/ami/protocol.js';
import { MissedCallMonitor } from '../src/ami/missed-monitor.js';

const HOTLINE = '0901778008';
const PHONE = '0340000000';
const inbound = (id, linked = id) => ({ Event: 'Newchannel',
  Context: 'from-trunk-sip-test', Exten: HOTLINE,
  Uniqueid: id, Linkedid: linked, CallerIDNum: PHONE });
const hangup = id => ({ Event: 'Hangup', Uniqueid: id });
const waitFor = async (check, timeout = 900) => {
  const deadline = Date.now() + timeout;
  while (!check() && Date.now() < deadline) await delay(5);
  assert.ok(check(), 'Condition not reached before deadline');
};

async function withAmiServer(t, onAction) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('Asterisk Call Manager/2.7.0\r\n');
    const framer = new AmiFramer(message => onAction(message, socket));
    socket.on('data', bytes => framer.push(bytes));
    socket.on('error', () => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

function cfg(port) {
  return {
    amiEnabled: true, amiHost: '127.0.0.1', amiPort: port,
    amiUser: 'test', amiSecret: 'not-a-real-secret', amiReconnectMs: 20,
    amiConnectTimeoutMs: 100, amiAuthTimeoutMs: 100,
    amiPingIntervalMs: 40, amiPingTimeoutMs: 35,
  };
}

test('Ping/Pong keeps an authenticated AMI connection healthy without call traffic', async t => {
  let pings = 0;
  const port = await withAmiServer(t, (req, sock) => {
    if (req.Action === 'Login') sock.write(`Response: Success\r\nActionID: ${req.ActionID}\r\nMessage: Authentication accepted\r\n\r\n`);
    if (req.Action === 'Ping') {
      pings++;
      sock.write(`Response: Success\r\nActionID: ${req.ActionID}\r\nPing: Pong\r\n\r\n`);
    }
  });
  const cli = new AmiClient({ config: cfg(port), onEvent: () => {} });
  t.after(() => cli.stop());
  cli.start();
  await waitFor(() => pings >= 2 && cli.status.lastPongAt);
  assert.equal(cli.status.authenticated, true);
  assert.equal(cli.status.reconnects, 0);
  assert.ok(cli.status.lastPingRttMs >= 0);
});

test('Unresponsive AMI Ping forces socket teardown, UNKNOWN callback and reconnect', async t => {
  let sessions = 0;
  const port = await withAmiServer(t, (req, sock) => {
    if (req.Action === 'Login') {
      sock.write(`Response: Success\r\nActionID: ${req.ActionID}\r\nMessage: Authentication accepted\r\n\r\n`);
    }
    if (req.Action === 'Ping') sessions += 1;
    // Deliberately never answer Ping, like a silent/stuck SSH tunnel.
  });
  let disconnects = 0;
  const cli = new AmiClient({ config: cfg(port), onEvent: () => {},
    onDisconnect: () => { disconnects++; } });
  t.after(() => cli.stop());
  cli.start();
  await waitFor(() => cli.status.pingTimeouts >= 1 && cli.status.reconnects >= 1);
  await waitFor(() => cli.status.connectAttempts >= 2);
  assert.ok(sessions >= 1);
  assert.ok(disconnects >= 1);
});

test('Fragmented UTF-8 caller name remains intact across TCP chunks', () => {
  const parsed = [];
  const framer = new AmiFramer(message => parsed.push(message));
  const bytes = Buffer.from('Event: Newchannel\r\nCallerIDName: Nguyễn\r\n\r\n');
  const split = bytes.indexOf(Buffer.from('ễ')[0]);
  framer.push(bytes.subarray(0, split + 1));
  framer.push(bytes.subarray(split + 1));
  assert.equal(parsed[0].CallerIDName, 'Nguyễn');
});

test('Two concurrent calls are tracked separately and only NOT_ANSWERED sends', async () => {
  const output = [];
  const monitor = new MissedCallMonitor({ hotline: HOTLINE, decisionMs: 4,
    onFinished: call => output.push({ id: call.uniqueid, state: call.status }) });
  monitor.onEvent(inbound('callA'));
  monitor.onEvent(inbound('callB'));
  monitor.onEvent({ Event:'Newchannel', Linkedid:'callA', Uniqueid:'peerA', Exten:'100' });
  monitor.onEvent({ Event:'DialEnd', Uniqueid:'peerA', Linkedid:'callA', DialStatus:'ANSWER' });
  // Hangup of a child must NOT finish the incoming caller's lifecycle.
  monitor.onEvent(hangup('peerA'));
  assert.equal(monitor.status.currentlyActive, 2);
  monitor.onEvent(hangup('callB'));
  monitor.onEvent(hangup('callA'));
  await waitFor(() => output.length === 2);
  assert.deepEqual(output.sort((a, b) => a.id.localeCompare(b.id)), [
    { id:'callA', state:'ANSWERED' }, { id:'callB', state:'MISSED' },
  ]);
  assert.equal(monitor.status.currentlyActive, 0);
});

test('A late ANSWER within Hangup decision window takes precedence over MISSED', async () => {
  const statuses = [];
  const monitor = new MissedCallMonitor({ hotline: HOTLINE, decisionMs: 30,
    onFinished: call => statuses.push(call.status) });
  monitor.onEvent(inbound('late'));
  monitor.onEvent(hangup('late'));
  await delay(5);
  monitor.onEvent({ Event:'Newstate', Uniqueid:'late', ChannelStateDesc:'Up' });
  await waitFor(() => statuses.length === 1);
  assert.deepEqual(statuses, ['ANSWERED']);
});

test('One BridgeEnter is not enough to mark a call answered', async () => {
  const states = [];
  const monitor = new MissedCallMonitor({ hotline: HOTLINE, decisionMs: 0,
    onFinished: call => states.push(call.status) });
  monitor.onEvent(inbound('solo'));
  monitor.onEvent({ Event:'BridgeEnter', Uniqueid:'solo', Linkedid:'solo', BridgeUniqueid:'br-1' });
  monitor.onEvent(hangup('solo'));
  await waitFor(() => states.length === 1);
  assert.deepEqual(states, ['MISSED']);
});

test('Lost Hangup becomes UNKNOWN (not MISSED), and empty timers get cleaned', async () => {
  const states = [];
  const monitor = new MissedCallMonitor({ hotline: HOTLINE, decisionMs: 0,
    staleTimeoutMs: 22,
    onFinished: call => states.push(call.status) });
  monitor.onEvent(inbound('nohangup'));
  await waitFor(() => states.length === 1);
  assert.deepEqual(states, ['UNKNOWN']);
  assert.equal(monitor.status.currentlyActive, 0);
  assert.equal(monitor.status.missed, 0);
});

test('AMI loss during decision window stops a pending MISSED dispatch', async () => {
  const states = [];
  const monitor = new MissedCallMonitor({ hotline: HOTLINE, decisionMs: 25,
    onFinished: call => states.push(call.status) });
  monitor.onEvent(inbound('interrupted'));
  monitor.onEvent(hangup('interrupted'));
  monitor.resetOnDisconnect();
  await delay(40);
  assert.deepEqual(states, []);
  assert.equal(monitor.status.unknown, 1);
  assert.equal(monitor.status.missed, 0);
});

test('Missing Login reply triggers authentication timeout and reconnect', async t => {
  const port = await withAmiServer(t, () => { /* no Login response */ });
  const config = { ...cfg(port), amiAuthTimeoutMs: 30 };
  const cli = new AmiClient({ config, onEvent: () => {} });
  t.after(() => cli.stop());
  cli.start();
  await waitFor(() => cli.status.reconnects >= 1);
  assert.equal(cli.status.authenticated, false);
  assert.match(cli.status.lastError, /authentication timeout/);
});

test('100 simultaneous incoming calls do not await their Portal callbacks', async () => {
  const finalized = [];
  let incoming = 0;
  const monitor = new MissedCallMonitor({ hotline: HOTLINE, decisionMs: 0,
    onIncoming: async () => { incoming++; await delay(30); },
    onFinished: call => finalized.push(call.status) });
  for (let i = 0; i < 100; i++) monitor.onEvent(inbound(`stress${i}`));
  assert.equal(monitor.status.currentlyActive, 100);
  for (let i = 0; i < 100; i++) monitor.onEvent(hangup(`stress${i}`));
  await waitFor(() => finalized.length === 100);
  assert.equal(monitor.status.currentlyActive, 0);
  assert.equal(monitor.status.missed, 100);
  await waitFor(() => incoming === 100);
});

test('Trunk child sharing Linkedid is not treated as a second incoming call', () => {
  const monitor = new MissedCallMonitor({ hotline: HOTLINE, decisionMs: 0 });
  monitor.onEvent(inbound('rootShared'));
  monitor.onEvent(inbound('anotherChannel', 'rootShared'));
  assert.equal(monitor.status.totalIncoming, 1);
  assert.equal(monitor.status.currentlyActive, 1);
  monitor.stop();
});
