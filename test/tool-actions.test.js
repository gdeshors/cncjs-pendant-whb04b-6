import test from 'node:test';
import assert from 'node:assert/strict';
import { CncjsMacros } from '../web/widget/cncjs-macros.js';
import { SavedMacroRunner } from '../web/widget/macro-runner.js';
import { PendantControls } from '../web/widget/pendant-controls.js';
import { CncjsSession } from '../web/widget/cncjs-session.js';

function fixture({ units = 'G21', distance = 'G90', wcs = 'G54', feedrate = 'G94' } = {}) {
  const calls = [], commands = [], logs = [];
  const modal = { units, distance, wcs, feedrate };
  let parserFail = null;
  const session = { generation: 1, motionEpoch: 1, workflowEpoch: 1, externalWriteEpoch: 0,
    status: { port: 'SIMULATOR' }, workflowState: 'idle',
    async queryParserState({ signal } = {}) {
      if (signal?.aborted) throw new Error('parser state query canceled.');
      if (parserFail) throw parserFail;
      return { ...modal };
    } };
  let token = 'first', body = '{}', status = 200, fail = null, pending = null;
  const library = new CncjsMacros({ getToken: () => token, fetch: async (url, options) => {
    calls.push({ url, options });
    if (pending) await pending;
    if (fail) throw fail;
    return { ok: status === 200, status, text: async () => body };
  } });
  const grbl = { jogPhase: 'idle', manualReady: () => session.workflowState === 'idle',
    macro: code => { commands.push(code); return 'sent'; }, cancelJog() {}, stop() { commands.push('STOP'); } };
  const runner = new SavedMacroRunner({ session, grbl, library, log: message => logs.push(message) });
  const controls = new PendantControls(grbl, { onSuspend: () => runner.cancel(),
    onClearance: action => runner.runClearance(action), onProbe: () => runner.runProbe() });
  return { calls, commands, logs, modal, session, grbl, library, runner, controls,
    setToken: value => { token = value; }, setBody: value => { body = value; },
    setStatus: value => { status = value; }, setFailure: value => { fail = value; },
    setParserFailure: value => { parserFail = value; },
    defer() { let finish; pending = new Promise(resolve => { finish = resolve; }); return finish; } };
}

function sessionFixture({ gcLine = '[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]', autoReplyGc = true } = {}) {
  const handlers = new Map(), commands = [], emitted = [], logs = [], timers = new Map();
  let nextTimer = 1;
  const socket = {
    connected: true,
    on(event, handler) { handlers.set(event, handler); return this; },
    emit(event, ...args) {
      emitted.push([event, ...args]);
      if (autoReplyGc && event === 'writeln' && args[1] === '$G') {
        handlers.get('serialport:write')?.('$G\n', { source: 'client', ...args[2] });
        handlers.get('serialport:read')?.(gcLine);
        handlers.get('serialport:read')?.('ok');
      }
    },
    disconnect() { this.connected = false; },
  };
  const session = new CncjsSession({
    origin: 'http://localhost',
    io: () => socket,
    schedule: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    cancel: id => { timers.delete(id); },
  });
  session.connect('token');
  session.status = { phase: 'joined', port: 'SIMULATOR' };
  session.workflowState = 'idle';
  session.settings = { settings: { $13: '0', $110: '3000', $111: '3000', $112: '3000' } };
  return { handlers, commands, emitted, logs, timers, socket, session,
    fireParserTimers() { for (const [id, { fn }] of [...timers]) { if (id !== 1 && timers.has(id)) fn(); } } };
}

const actions = [
  { name: 'Safe-Z', key: 9, run: f => f.runner.runClearance(), field: 'toolChangeZ',
    expected: z => [`G21 G53 G0 G90 Z${z}`] },
  { name: 'W-Home', key: 10, run: f => f.runner.runClearance('work-home'), field: 'toolChangeZ',
    expected: z => [`G21 G53 G0 G90 Z${z}`, 'G21 G0 G90 X0 Y0'] },
  { name: 'Probe-Z', key: 13, run: f => f.runner.runProbe(), field: 'touchPlateHeight',
    expected: z => ['G21 G91 G94', 'G38.2 Z-50 F120', `G10 L20 P0 Z${z + 0.001}`, 'G0 Z3', 'G90'] },
];

for (const action of actions) {
  test(`${action.name} fetches fresh metric values with the current bearer on each press`, async () => {
    const f = fixture();
    f.setBody(JSON.stringify({ [action.field]: 12.5 }));
    assert.equal(await action.run(f), 'sent');
    f.setToken('second'); f.setBody(JSON.stringify({ [action.field]: 7 }));
    assert.equal(await action.run(f), 'sent');
    assert.deepEqual(f.commands, [action.expected(12.5), action.expected(7)]);
    assert.deepEqual(f.calls.map(({ url, options }) => [url, options.headers.Authorization, options.cache]),
      [['/api/tool', 'Bearer first', 'no-store'], ['/api/tool', 'Bearer second', 'no-store']]);
    assert.ok(f.calls.every(({ options }) => options.signal instanceof AbortSignal));
  });

  for (const body of ['', '{}', '{"unrelated":42}']) {
    test(`${action.name} matches native unset default 0 for ${JSON.stringify(body)}`, async () => {
      const f = fixture(); f.setBody(body);
      assert.equal(await action.run(f), 'sent'); assert.deepEqual(f.commands, [action.expected(0)]);
    });
  }

  for (const value of [null, '4', false, [], {}, ...(action.field === 'touchPlateHeight' ? [-1] : [])]) {
    test(`${action.name} refuses present invalid ${JSON.stringify(value)}`, async () => {
      const f = fixture(); f.setBody(JSON.stringify({ [action.field]: value }));
      assert.equal(await action.run(f), 'dropped'); assert.deepEqual(f.commands, []);
      assert.match(f.logs.at(-1), /finite/);
    });
  }

  for (const body of [' ', 'null', '[]', '""', 'false', '{', `{"${action.field}":1e400}`]) {
    test(`${action.name} refuses malformed or nonfinite response ${body}`, async () => {
      const f = fixture(); f.setBody(body);
      assert.equal(await action.run(f), 'dropped'); assert.deepEqual(f.commands, []);
    });
  }

  test(`${action.name} rejects missing credentials and failed reads without fallback motion`, async () => {
    const f = fixture(); f.setToken(null);
    assert.equal(await action.run(f), 'dropped'); assert.equal(f.calls.length, 0);
    f.setToken('token');
    for (const status of [401, 403, 404, 500]) {
      f.setStatus(status); assert.equal(await action.run(f), 'dropped');
      assert.match(f.logs.at(-1), new RegExp(`HTTP ${status}`));
    }
    f.setStatus(200);
    for (const error of [new TypeError('offline'), new DOMException('timeout', 'TimeoutError')]) {
      f.setFailure(error); assert.equal(await action.run(f), 'dropped');
    }
    f.setFailure(null);
    f.setParserFailure(new Error('timed out waiting for GRBL parser state ($G).'));
    assert.equal(await action.run(f), 'dropped');
    assert.match(f.logs.at(-1), /parser state/);
    assert.deepEqual(f.commands, []);
  });

  for (const change of ['Stop', 'another key', 'disconnect', 'generation', 'motionEpoch', 'workflowEpoch', 'externalWriteEpoch', 'port', 'program', 'jog']) {
    test(`${action.name} cannot dispatch after in-flight ${change}`, async () => {
      const f = fixture(), finish = f.defer(); const run = action.run(f);
      assert.equal(f.calls.length, 1);
      if (change === 'Stop') f.controls.key(2, 'plain');
      if (change === 'another key') f.controls.key(0, 'plain');
      if (change === 'disconnect') f.controls.suspend();
      if (['generation', 'motionEpoch', 'workflowEpoch', 'externalWriteEpoch'].includes(change)) f.session[change]++;
      if (change === 'port') f.session.status.port = 'OTHER';
      if (change === 'program') f.session.workflowState = 'running';
      if (change === 'jog') f.grbl.jogPhase = 'canceling';
      finish(); assert.equal(await run, 'dropped');
      assert.deepEqual(f.commands, change === 'Stop' ? ['STOP'] : []);
    });
  }

  test(`${action.name} rejects unknown G20/G21 units or G90/G91 distance mode from $G`, async () => {
    for (const units of [undefined, null, '', 'G99']) {
      const f = fixture();
      f.modal.units = units;
      assert.equal(await action.run(f), 'dropped');
      assert.deepEqual(f.commands, []);
      assert.match(f.logs.at(-1), /G20\/G21/);
    }
    for (const distance of [undefined, null, '', 'G92']) {
      const f = fixture();
      f.modal.distance = distance;
      assert.equal(await action.run(f), 'dropped');
      assert.deepEqual(f.commands, []);
      assert.match(f.logs.at(-1), /G90\/G91/);
    }
  });

  test(`${action.name} rejects busy or pending-jog controllers before fetching`, async () => {
    const f = fixture(); f.session.workflowState = 'running'; await action.run(f);
    f.session.workflowState = 'idle'; f.grbl.jogPhase = 'canceling'; await action.run(f);
    assert.equal(f.calls.length, 0);
  });
}

test('W-Home and Probe-Z require a valid WCS while Safe-Z uses machine G53 without WCS', async () => {
  for (const wcs of [undefined, null, '', 'G53', 'G60']) {
    const f = fixture();
    f.modal.wcs = wcs;
    assert.equal(await f.runner.runClearance('work-home'), 'dropped');
    assert.match(f.logs.at(-1), /G54-G59/);
    assert.equal(await f.runner.runProbe(), 'dropped');
    assert.match(f.logs.at(-1), /G54-G59/);
    assert.equal(await f.runner.runClearance(), 'sent');
  }
  for (const wcs of ['G54', 'G55', 'G59', 'G59.1', 'G59.3']) {
    const f = fixture({ wcs });
    assert.equal(await f.runner.runClearance('work-home'), 'sent');
    assert.equal(await f.runner.runProbe(), 'sent');
  }
});

test('Probe-Z requires known G93/G94 feed mode and restores G93 after probing in G94', async () => {
  for (const feedrate of [undefined, null, '', 'G95']) {
    const f = fixture();
    f.modal.feedrate = feedrate;
    assert.equal(await f.runner.runProbe(), 'dropped');
    assert.deepEqual(f.commands, []);
    assert.match(f.logs.at(-1), /G93\/G94/);
    // Rapid-only Safe-Z and W-Home do not depend on G93/G94.
    assert.equal(await f.runner.runClearance(), 'sent');
    assert.equal(await f.runner.runClearance('work-home'), 'sent');
  }
  for (const [units, distance, expected] of [
    ['G21', 'G90', ['G21 G91 G94', 'G38.2 Z-50 F120', 'G10 L20 P0 Z12.501', 'G0 Z3', 'G90 G93']],
    ['G21', 'G91', ['G21 G91 G94', 'G38.2 Z-50 F120', 'G10 L20 P0 Z12.501', 'G0 Z3', 'G93']],
    ['G20', 'G90', ['G20 G91 G94', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.492165', 'G0 Z0.11811', 'G90 G93']],
    ['G20', 'G91', ['G20 G91 G94', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.492165', 'G0 Z0.11811', 'G93']],
  ]) {
    const f = fixture({ units, distance, feedrate: 'G93' });
    f.setBody(JSON.stringify({ touchPlateHeight: 12.5 }));
    assert.equal(await f.runner.runProbe(), 'sent');
    assert.deepEqual(f.commands, [expected]);
  }
});

test('tool numeric reads reject actual nonfinite numbers without coercion', async () => {
  const f = fixture();
  for (const value of [NaN, Infinity, -Infinity, undefined]) {
    f.library.request = async () => ({ toolChangeZ: value, touchPlateHeight: value });
    await assert.rejects(f.library.readToolChangeZ(), /finite/);
    await assert.rejects(f.library.readTouchPlateHeight(), /finite/);
  }
});

test('machine Z accepts either sign and renders small, negative-zero, and large values without exponents', async () => {
  const f = fixture();
  for (const [body, text] of [
    ['{"toolChangeZ":-5}', '-5'],
    ['{"toolChangeZ":-0}', '0'],
    ['{"toolChangeZ":1e-7}', '0.0000001'],
    ['{"toolChangeZ":-1e-7}', '-0.0000001'],
    ['{"toolChangeZ":1e21}', '1000000000000000000000'],
  ]) {
    f.setBody(body); await f.runner.runClearance();
    assert.deepEqual(f.commands.pop(), [`G21 G53 G0 G90 Z${text}`]);
  }
});

test('G21 Probe-Z rounds plate height + 0.001 cleanly without IEEE-754 float noise', async () => {
  const f = fixture({ units: 'G21', distance: 'G90' });
  for (const [height, expectedZ] of [[19.2, '19.201'], [19.3, '19.301'], [0.3, '0.301'], [19.05, '19.051'], [0, '0.001']]) {
    f.setBody(JSON.stringify({ touchPlateHeight: height }));
    assert.equal(await f.runner.runProbe(), 'sent');
    assert.equal(f.commands.pop()[2], `G10 L20 P0 Z${expectedZ}`);
  }
});

test('a newer tool action supersedes the pending one through the same intent lifecycle', async () => {
  const f = fixture(), finish = f.defer();
  const first = f.runner.runClearance(); const second = f.runner.runProbe();
  finish(); assert.equal(await first, 'dropped'); assert.equal(await second, 'sent');
  assert.deepEqual(f.commands, [actions[2].expected(0)]);
});

test('fire-and-forget physical dispatch contains read rejections and logs failures', async () => {
  const f = fixture(); f.setFailure(new Error('offline'));
  let logged;
  const settled = new Promise(resolve => { logged = resolve; });
  f.runner.log = message => { f.logs.push(message); logged(); };
  f.controls.key(13, 'plain'); await settled;
  assert.deepEqual(f.commands, []); assert.match(f.logs.at(-1), /request failed/);
});

for (const action of actions) {
  test(`${action.name} cannot replay after a same-dial wheel jog completes during its read`, async () => {
    const f = fixture(), jogs = [];
    let cancellations = 0;
    f.grbl.cancelJog = () => { cancellations++; };
    f.grbl.jogUnits = { label: 'mm', scale: 1 };
    f.grbl.maxRate = () => 3000;
    f.grbl.jog = (...args) => { jogs.push(args); f.grbl.jogPhase = 'active'; return 'sent'; };
    const report = { firstKeyCode: 0, secondKeyCode: 0, leftDialCode: 0x11, rightDialCode: 0x0f, jog: 0 };
    f.controls.handleInput(report);
    const finish = f.defer(), pending = action.run(f);
    assert.equal(f.calls.length, 1);
    const beforeWheel = cancellations;
    f.controls.handleInput({ ...report, jog: 1 });
    assert.deepEqual(jogs, [['X', 0.1, 3000]]);
    assert.equal(cancellations, beforeWheel, 'wheel input must not cancel the jog queue');
    // The ordinary jog has fully completed before the server answers; transient
    // jogPhase readiness alone cannot identify the superseded tool-button intent.
    f.grbl.jogPhase = 'idle';
    finish();
    assert.equal(await pending, 'dropped');
    assert.deepEqual(f.commands, []);
  });
}

for (const channel of ['native', 'raw']) {
  for (const activity of ['Run', 'Jog', 'position', 'no-op']) {
    test(`pending tool action observes external ${channel} ${activity} activity ending Idle`, async () => {
      const f = sessionFixture();
      const parserstate = { modal: { units: 'G21', distance: 'G90', wcs: 'G54', feedrate: 'G94' } };
      const report = (state, x) => channel === 'native'
        ? f.handlers.get('controller:state')('Grbl', { status: { activeState: state, mpos: { x, y: 0, z: 0 } }, parserstate })
        : f.handlers.get('serialport:read')(`<${state}|MPos:${x},0,0>`);
      const origin = activity === 'no-op' ? 25.4 : 0;
      report('Idle', origin);
      let finish;
      const library = { readToolChangeZ: () => new Promise(resolve => { finish = resolve; }) };
      const grbl = { jogPhase: 'idle', manualReady: () => f.session.motionState === 'Idle',
        macro: code => { f.commands.push(code); return 'sent'; } };
      const runner = new SavedMacroRunner({ session: f.session, grbl, library });
      const pending = runner.runClearance();
      if (['Run', 'Jog'].includes(activity)) report(activity, 0);
      report('Idle', activity === 'position' ? 1 : origin);
      if (activity === 'no-op') {
        report('Idle', String(origin));
        f.session.settings.settings.$13 = '1';
        report('Idle', '1.0000');
        report('Idle', 1);
        f.handlers.get('config:change')();
        f.handlers.get('controller:settings')('Grbl', f.session.settings);
      }
      finish(-5);
      assert.equal(await pending, activity === 'no-op' ? 'sent' : 'dropped');
      assert.deepEqual(f.commands, activity === 'no-op' ? [['G21 G53 G0 G90 Z-5']] : []);
    });
  }
}

test('Safe-Z, W-Home, and Probe-Z preserve G20 inches without switching to G21', async () => {
  const f = fixture({ units: 'G20', distance: 'G90', wcs: 'G55' });
  f.setBody(JSON.stringify({ toolChangeZ: -5, touchPlateHeight: 12.5 }));
  assert.equal(await f.runner.runClearance(), 'sent');
  assert.equal(await f.runner.runClearance('work-home'), 'sent');
  assert.equal(await f.runner.runProbe(), 'sent');
  assert.deepEqual(f.commands, [
    ['G20 G53 G0 G90 Z-0.19685'],
    ['G20 G53 G0 G90 Z-0.19685', 'G20 G0 G90 X0 Y0'],
    ['G20 G91 G94', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.492165', 'G0 Z0.11811', 'G90'],
  ]);
  for (const lines of f.commands) {
    assert.equal(lines.some(line => /\b(G21|G54|P1)\b/.test(line)), false);
  }
});

test('Safe-Z, W-Home, and Probe-Z preserve G91 incremental distance mode in both G21 and G20', async () => {
  for (const [units, z, expected] of [
    ['G21', -5, [
      ['G21 G53 G0 G90 Z-5', 'G91'],
      ['G21 G53 G0 G90 Z-5', 'G21 G0 G90 X0 Y0', 'G91'],
      ['G21 G91 G94', 'G38.2 Z-50 F120', 'G10 L20 P0 Z12.501', 'G0 Z3'],
    ]],
    ['G20', -5, [
      ['G20 G53 G0 G90 Z-0.19685', 'G91'],
      ['G20 G53 G0 G90 Z-0.19685', 'G20 G0 G90 X0 Y0', 'G91'],
      ['G20 G91 G94', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.492165', 'G0 Z0.11811'],
    ]],
  ]) {
    const f = fixture({ units, distance: 'G91', wcs: 'G56' });
    f.setBody(JSON.stringify({ toolChangeZ: z, touchPlateHeight: 12.5 }));
    assert.equal(await f.runner.runClearance(), 'sent');
    assert.equal(await f.runner.runClearance('work-home'), 'sent');
    assert.equal(await f.runner.runProbe(), 'sent');
    assert.deepEqual(f.commands, expected);
  }
});

test('G20 tool formatting handles exact inches, zero, real negative zero, tiny values, and large values without exponents', async () => {
  const f = fixture({ units: 'G20', distance: 'G90' });
  for (const [body, text] of [
    ['{"toolChangeZ":0}', '0'],
    ['{"toolChangeZ":-0}', '0'],
    ['{"toolChangeZ":-25.4}', '-1'],
    ['{"toolChangeZ":25.4}', '1'],
    ['{"toolChangeZ":1e-7}', '0'],
    ['{"toolChangeZ":-1e-7}', '0'],
  ]) {
    f.setBody(body);
    assert.equal(await f.runner.runClearance(), 'sent');
    assert.deepEqual(f.commands.pop(), [`G20 G53 G0 G90 Z${text}`]);
  }
  for (const value of [1e21, 1e23]) {
    f.setBody(JSON.stringify({ toolChangeZ: value }));
    assert.equal(await f.runner.runClearance(), 'sent');
    const [hugeLine] = f.commands.pop();
    assert.match(hugeLine, /^G20 G53 G0 G90 Z\d+$/);
  }
  f.setBody('{}');
  assert.equal(await f.runner.runProbe(), 'sent');
  assert.deepEqual(f.commands.pop(), ['G20 G91 G94', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.000039', 'G0 Z0.11811', 'G90']);
});

test('tool actions query live $G via writeln and ignore stale pre-press cached parserstate', async () => {
  const f = sessionFixture({ gcLine: '[GC:G0 G55 G17 G20 G91 G93 M5 M9 T0 F0 S0]' });
  // Cached controller:state is still stale G21/G90/G54/G94 after a pre-press console writeln('G20').
  f.handlers.get('controller:state')('Grbl', {
    status: { activeState: 'Idle', mpos: { x: 0, y: 0, z: 0 } },
    parserstate: { modal: { units: 'G21', distance: 'G90', wcs: 'G54', feedrate: 'G94' } },
  });
  f.handlers.get('serialport:write')('G20\n', { source: 'client' });
  f.handlers.get('serialport:read')('ok');
  const library = { readToolChangeZ: async () => -5, readTouchPlateHeight: async () => 12.5 };
  const grbl = { jogPhase: 'idle', manualReady: () => f.session.motionState === 'Idle',
    macro: code => { f.commands.push(code); return 'sent'; } };
  const runner = new SavedMacroRunner({ session: f.session, grbl, library, log: m => f.logs.push(m) });
  assert.equal(await runner.runClearance(), 'sent');
  assert.equal(await runner.runClearance('work-home'), 'sent');
  assert.equal(await runner.runProbe(), 'sent');
  assert.deepEqual(f.emitted.filter(([event]) => event === 'writeln').map(([, port, data]) => [port, data]), [
    ['SIMULATOR', '$G'],
    ['SIMULATOR', '$G'],
    ['SIMULATOR', '$G'],
  ]);
  assert.deepEqual(f.commands, [
    ['G20 G53 G0 G90 Z-0.19685', 'G91'],
    ['G20 G53 G0 G90 Z-0.19685', 'G20 G0 G90 X0 Y0', 'G91'],
    ['G20 G91 G94', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.492165', 'G0 Z0.11811', 'G93'],
  ]);
});

test('queryParserState ignores stale [GC:] before our $G echo and while an earlier write is unacknowledged even when unsynchronized', async () => {
  const f = sessionFixture({ autoReplyGc: false });
  assert.equal(f.session.replyTracking, 'unknown');
  f.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  // Earlier G20 write is on the wire, not yet acknowledged with ok.
  f.handlers.get('serialport:write')('G20\n', { source: 'client' });
  const library = { readToolChangeZ: async () => -5 };
  const grbl = { jogPhase: 'idle', manualReady: () => f.session.motionState === 'Idle',
    macro: code => { f.commands.push(code); return 'sent'; } };
  const runner = new SavedMacroRunner({ session: f.session, grbl, library, log: m => f.logs.push(m) });
  const pending = runner.runClearance();
  const [, , , context] = f.emitted.find(([event]) => event === 'writeln');
  // Stale [GC:] arriving BEFORE our $G write echo must be ignored.
  f.handlers.get('serialport:read')('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
  f.handlers.get('serialport:read')('ok');
  // Now our $G write echo arrives while G20\n is still awaiting its ok.
  f.handlers.get('serialport:write')('$G\n', { source: 'client', ...context });
  // Another stale [GC:] arriving before G20's ok must still be ignored.
  f.handlers.get('serialport:read')('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]');
  f.handlers.get('serialport:read')('ok');
  // Now G20's ok arrives, followed by our fresh [GC:] showing G20.
  f.handlers.get('serialport:read')('ok');
  f.handlers.get('serialport:read')('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T0 F0 S0]');
  f.handlers.get('serialport:read')('ok');
  assert.equal(await pending, 'sent');
  assert.deepEqual(f.commands, [['G20 G53 G0 G90 Z-0.19685']]);
});

test('GRBL error:N on $G fails the eligible waiter immediately without misaligning later serialReplies', async () => {
  const f = sessionFixture({ autoReplyGc: false });
  f.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  const query = f.session.queryParserState();
  const [, , , context] = f.emitted.find(([event]) => event === 'writeln');
  f.handlers.get('serialport:write')('$G\n', { source: 'client', ...context });
  // A later write queues behind $G; error:9 belongs to $G and must not shift that write.
  f.handlers.get('serialport:write')('G0 X1\n', { source: 'feeder' });
  assert.equal(f.session.serialReplies.length, 1);
  f.handlers.get('serialport:read')('error:9');
  await assert.rejects(query, /error:9/);
  assert.equal(f.session.serialReplies.length, 1);
  assert.equal(f.session.parserStateWaiters.size, 0);
  assert.equal(f.timers.size, 1);
  f.handlers.get('serialport:read')('ok');
  assert.equal(f.session.serialReplies.length, 0);
});

test('pending tool action cancels on out-of-band modal changes during /api/tool without canceling on matching catch-up', async () => {
  const f = sessionFixture({ gcLine: '[GC:G0 G54 G17 G20 G90 G94 M5 M9 T0 F0 S0]' });
  f.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  let finish;
  const library = { readToolChangeZ: () => new Promise(resolve => { finish = resolve; }) };
  const grbl = { jogPhase: 'idle', manualReady: () => f.session.motionState === 'Idle',
    macro: code => { f.commands.push(code); return 'sent'; } };
  const runner = new SavedMacroRunner({ session: f.session, grbl, library, log: m => f.logs.push(m) });

  // Matching controller:state catch-up (including partial FluidNC G59.1 where CNCjs omits wcs) does not cancel.
  const matching = runner.runClearance();
  f.handlers.get('controller:state')('Grbl', {
    status: { activeState: 'Idle', mpos: { x: 0, y: 0, z: 0 } },
    parserstate: { modal: { units: 'G20', distance: 'G90', wcs: 'G54', feedrate: 'G94' } },
  });
  finish(-5);
  assert.equal(await matching, 'sent');
  assert.deepEqual(f.commands.pop(), ['G20 G53 G0 G90 Z-0.19685']);

  const partial = sessionFixture({ gcLine: '[GC:G0 G59.1 G17 G20 G90 G94 M5 M9 T0 F0 S0]' });
  partial.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  let finishPartial;
  const partialRunner = new SavedMacroRunner({
    session: partial.session,
    grbl: { jogPhase: 'idle', manualReady: () => partial.session.motionState === 'Idle', macro: code => { partial.commands.push(code); return 'sent'; } },
    library: { readToolChangeZ: () => new Promise(resolve => { finishPartial = resolve; }) },
  });
  const fluidncMove = partialRunner.runClearance('work-home');
  partial.handlers.get('controller:state')('Grbl', {
    status: { activeState: 'Idle', mpos: { x: 0, y: 0, z: 0 } },
    parserstate: { modal: { units: 'G20', distance: 'G90', wcs: '', feedrate: 'G94' } },
  });
  partial.handlers.get('controller:state')('Grbl', {
    status: { activeState: 'Idle', mpos: { x: 0, y: 0, z: 0 } },
    parserstate: { modal: { units: 'G20', distance: 'G90', wcs: null, feedrate: 'G94' } },
  });
  finishPartial(-5);
  assert.equal(await fluidncMove, 'sent');
  assert.deepEqual(partial.commands, [['G20 G53 G0 G90 Z-0.19685', 'G20 G0 G90 X0 Y0']]);

  // Out-of-band modal change (e.g. FluidNC WebUI without serialport:write) cancels.
  const outOfBand = runner.runClearance();
  f.handlers.get('controller:state')('Grbl', {
    status: { activeState: 'Idle', mpos: { x: 0, y: 0, z: 0 } },
    parserstate: { modal: { units: 'G21', distance: 'G90', wcs: 'G54', feedrate: 'G94' } },
  });
  finish(-5);
  assert.equal(await outOfBand, 'dropped');
  assert.deepEqual(f.commands, []);
});

test('pending tool action cancels on a foreign serial write or $G timeout without dangling timers', async () => {
  const f = sessionFixture({ autoReplyGc: false });
  f.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  let finish;
  const library = { readToolChangeZ: () => new Promise(resolve => { finish = resolve; }) };
  const grbl = { jogPhase: 'idle', manualReady: () => f.session.motionState === 'Idle',
    macro: code => { f.commands.push(code); return 'sent'; } };
  const runner = new SavedMacroRunner({ session: f.session, grbl, library, log: m => f.logs.push(m) });

  const foreignPending = runner.runClearance();
  const [, , , context] = f.emitted.find(([event]) => event === 'writeln');
  f.handlers.get('serialport:write')('$G\n', { source: 'client', ...context });
  f.handlers.get('serialport:read')('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T0 F0 S0]');
  f.handlers.get('serialport:read')('ok');
  f.handlers.get('serialport:write')('G21\n', { source: 'feeder' });
  finish(-5);
  assert.equal(await foreignPending, 'dropped');
  assert.deepEqual(f.commands, []);

  const timeoutPending = runner.runClearance();
  finish(-5);
  assert.equal(f.timers.size, 2);
  f.fireParserTimers();
  assert.equal(await timeoutPending, 'dropped');
  assert.match(f.logs.at(-1), /timed out waiting for GRBL parser state/);
  assert.equal(f.timers.size, 1);
  assert.deepEqual(f.commands, []);
});

test('queryParserState enforces idle preconditions and cleans up on abort, reset, clear, stop, workflow, raw write, and emit throw', async () => {
  const f = sessionFixture({ autoReplyGc: false });
  // Not Idle yet -> rejects without emitting writeln.
  await assert.rejects(f.session.queryParserState(), /idle/);
  f.handlers.get('serialport:read')('<Alarm|MPos:0,0,0>');
  await assert.rejects(f.session.queryParserState(), /idle/);
  f.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  f.session.workflowState = 'running';
  await assert.rejects(f.session.queryParserState(), /idle/);
  assert.equal(f.emitted.filter(([event]) => event === 'writeln').length, 0);

  for (const cause of ['abort', 'clear', 'stop', 'grbl-reset', 'workflow', 'raw-write', 'command-reset']) {
    const s = sessionFixture({ autoReplyGc: false });
    s.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
    const controller = new AbortController();
    const pending = s.session.queryParserState({ signal: controller.signal });
    assert.equal(s.session.parserStateWaiters.size, 1);
    assert.equal(s.timers.size, 2);
    if (cause === 'abort') controller.abort();
    if (cause === 'clear') s.session.clear();
    if (cause === 'stop') s.session.stop();
    if (cause === 'grbl-reset') s.handlers.get('serialport:read')('Grbl 1.1h');
    if (cause === 'workflow') s.handlers.get('workflow:state')('running');
    if (cause === 'raw-write') s.handlers.get('serialport:write')('G20\r', { source: 'client' });
    if (cause === 'command-reset') s.session.command('reset');
    await assert.rejects(pending);
    assert.equal(s.session.parserStateWaiters.size, 0, cause);
    assert.equal(s.timers.size, cause === 'stop' ? 2 : 1, cause);
  }

  // Synchronous throw inside socket.emit cleans up waiter and timer.
  const failing = sessionFixture({ autoReplyGc: false });
  failing.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  failing.socket.emit = () => { throw new Error('socket closed'); };
  await assert.rejects(failing.session.queryParserState(), /socket closed/);
  assert.equal(failing.session.parserStateWaiters.size, 0);
  assert.equal(failing.timers.size, 1);
});

test('missing token does not emit $G and runner.cancel aborts in-flight /api/tool fetch', async () => {
  const f = sessionFixture({ autoReplyGc: false });
  f.handlers.get('serialport:read')('<Idle|MPos:0,0,0>');
  let token = null, observedSignal = null;
  const library = new CncjsMacros({
    getToken: () => token,
    fetch: async (_url, options) => {
      observedSignal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    },
  });
  const grbl = { jogPhase: 'idle', manualReady: () => f.session.motionState === 'Idle',
    macro: code => { f.commands.push(code); return 'sent'; } };
  const runner = new SavedMacroRunner({ session: f.session, grbl, library, log: m => f.logs.push(m) });

  assert.equal(await runner.runClearance(), 'dropped');
  assert.equal(f.emitted.filter(([event]) => event === 'writeln').length, 0);

  token = 'valid';
  const pending = runner.runClearance();
  assert.equal(f.session.parserStateWaiters.size, 1);
  assert.ok(observedSignal && !observedSignal.aborted);
  runner.cancel();
  f.logs.push('Stop completed.');
  assert.equal(observedSignal.aborted, true);
  assert.equal(await pending, 'dropped');
  assert.deepEqual(f.logs.slice(-2), ['Safe-Z request canceled.', 'Stop completed.']);
  assert.equal(f.session.parserStateWaiters.size, 0);
  assert.equal(f.timers.size, 1);
});
