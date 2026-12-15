import test from 'node:test';
import assert from 'node:assert/strict';
import { CncjsMacros } from '../web/widget/cncjs-macros.js';
import { SavedMacroRunner } from '../web/widget/macro-runner.js';
import { PendantControls } from '../web/widget/pendant-controls.js';
import { CncjsSession } from '../web/widget/cncjs-session.js';

function fixture({ units = 'G21', distance = 'G90', wcs = 'G54' } = {}) {
  const calls = [], commands = [], logs = [];
  const session = { generation: 1, motionEpoch: 1, workflowEpoch: 1, externalWriteEpoch: 0,
    status: { port: 'SIMULATOR' }, workflowState: 'idle',
    state: { parserstate: { modal: { units, distance, wcs } } } };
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
  return { calls, commands, logs, session, grbl, library, runner, controls,
    setToken: value => { token = value; }, setBody: value => { body = value; },
    setStatus: value => { status = value; }, setFailure: value => { fail = value; },
    defer() { let finish; pending = new Promise(resolve => { finish = resolve; }); return finish; } };
}

const actions = [
  { name: 'Safe-Z', key: 9, run: f => f.runner.runClearance(), field: 'toolChangeZ',
    expected: z => [`G21 G53 G0 G90 Z${z}`] },
  { name: 'W-Home', key: 10, run: f => f.runner.runClearance('work-home'), field: 'toolChangeZ',
    expected: z => [`G21 G53 G0 G90 Z${z}`, 'G21 G0 G90 X0 Y0'] },
  { name: 'Probe-Z', key: 13, run: f => f.runner.runProbe(), field: 'touchPlateHeight',
    expected: z => ['G21 G91', 'G38.2 Z-50 F120', `G10 L20 P0 Z${z + 0.001}`, 'G0 Z3', 'G90'] },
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
    assert.deepEqual(f.commands, []);
  });

  for (const change of ['Stop', 'another key', 'disconnect', 'generation', 'motionEpoch', 'workflowEpoch', 'externalWriteEpoch', 'units', 'units-lost', 'distance', 'distance-lost', 'wcs', 'port', 'program', 'jog']) {
    test(`${action.name} cannot dispatch after in-flight ${change}`, async () => {
      const f = fixture(), finish = f.defer(); const run = action.run(f);
      assert.equal(f.calls.length, 1);
      if (change === 'Stop') f.controls.key(2, 'plain');
      if (change === 'another key') f.controls.key(0, 'plain');
      if (change === 'disconnect') f.controls.suspend();
      if (['generation', 'motionEpoch', 'workflowEpoch', 'externalWriteEpoch'].includes(change)) f.session[change]++;
      if (change === 'units') f.session.state.parserstate.modal.units = 'G20';
      if (change === 'units-lost') delete f.session.state.parserstate.modal.units;
      if (change === 'distance') f.session.state.parserstate.modal.distance = 'G91';
      if (change === 'distance-lost') delete f.session.state.parserstate.modal.distance;
      if (change === 'wcs') f.session.state.parserstate.modal.wcs = 'G55';
      if (change === 'port') f.session.status.port = 'OTHER';
      if (change === 'program') f.session.workflowState = 'running';
      if (change === 'jog') f.grbl.jogPhase = 'canceling';
      finish(); assert.equal(await run, 'dropped');
      assert.deepEqual(f.commands, change === 'Stop' ? ['STOP'] : []);
    });
  }

  test(`${action.name} rejects unknown G20/G21 units or G90/G91 distance mode before fetching`, async () => {
    for (const units of [undefined, null, '', 'G99']) {
      const f = fixture();
      f.session.state.parserstate.modal.units = units;
      assert.equal(await action.run(f), 'dropped');
      assert.equal(f.calls.length, 0);
      assert.match(f.logs.at(-1), /G20\/G21/);
    }
    for (const distance of [undefined, null, '', 'G92']) {
      const f = fixture();
      f.session.state.parserstate.modal.distance = distance;
      assert.equal(await action.run(f), 'dropped');
      assert.equal(f.calls.length, 0);
      assert.match(f.logs.at(-1), /G90\/G91/);
    }
  });

  test(`${action.name} rejects busy or pending-jog controllers before fetching`, async () => {
    const f = fixture(); f.session.workflowState = 'running'; await action.run(f);
    f.session.workflowState = 'idle'; f.grbl.jogPhase = 'canceling'; await action.run(f);
    assert.equal(f.calls.length, 0);
  });
}

test('tool numeric reads reject actual nonfinite numbers without coercion', async () => {
  const f = fixture();
  for (const value of [NaN, Infinity, -Infinity, undefined]) {
    f.library.request = async () => ({ toolChangeZ: value, touchPlateHeight: value });
    await assert.rejects(f.library.readToolChangeZ(), /finite/);
    await assert.rejects(f.library.readTouchPlateHeight(), /finite/);
  }
});

test('machine Z accepts either sign and renders small and large values without exponents', async () => {
  const f = fixture();
  for (const [value, text] of [[-5, '-5'], [1e-7, '0.0000001'], [-1e-7, '-0.0000001'], [1e21, '1000000000000000000000']]) {
    f.setBody(JSON.stringify({ toolChangeZ: value })); await f.runner.runClearance();
    assert.deepEqual(f.commands.pop(), [`G21 G53 G0 G90 Z${text}`]);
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
      const handlers = new Map(), commands = [];
      const socket = { on(event, handler) { handlers.set(event, handler); return this; }, emit() {}, disconnect() {} };
      const session = new CncjsSession({ origin: 'http://localhost', io: () => socket,
        schedule: () => 0, cancel() {} });
      session.connect('token');
      session.status = { phase: 'joined', port: 'SIMULATOR' };
      session.workflowState = 'idle';
      session.settings = { settings: { $13: '0', $110: '3000', $111: '3000', $112: '3000' } };
      const parserstate = { modal: { units: 'G21', distance: 'G90', wcs: 'G54' } };
      session.state = { parserstate };
      const report = (state, x) => channel === 'native'
        ? handlers.get('controller:state')('Grbl', { status: { activeState: state, mpos: { x, y: 0, z: 0 } }, parserstate })
        : handlers.get('serialport:read')(`<${state}|MPos:${x},0,0>`);
      const origin = activity === 'no-op' ? 25.4 : 0;
      report('Idle', origin);
      let finish;
      const library = { readToolChangeZ: () => new Promise(resolve => { finish = resolve; }) };
      const grbl = { jogPhase: 'idle', manualReady: () => session.motionState === 'Idle',
        macro: code => { commands.push(code); return 'sent'; } };
      const runner = new SavedMacroRunner({ session, grbl, library });
      const pending = runner.runClearance();
      if (['Run', 'Jog'].includes(activity)) report(activity, 0);
      report('Idle', activity === 'position' ? 1 : origin);
      if (activity === 'no-op') {
        report('Idle', String(origin));
        session.settings.settings.$13 = '1';
        report('Idle', '1.0000');
        report('Idle', 1);
        handlers.get('config:change')();
        handlers.get('controller:settings')('Grbl', session.settings);
      }
      finish(-5);
      assert.equal(await pending, activity === 'no-op' ? 'sent' : 'dropped');
      assert.deepEqual(commands, activity === 'no-op' ? [['G21 G53 G0 G90 Z-5']] : []);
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
    ['G20 G91', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.492165', 'G0 Z0.11811', 'G90'],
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
      ['G21 G91', 'G38.2 Z-50 F120', 'G10 L20 P0 Z12.501', 'G0 Z3'],
    ]],
    ['G20', -5, [
      ['G20 G53 G0 G90 Z-0.19685', 'G91'],
      ['G20 G53 G0 G90 Z-0.19685', 'G20 G0 G90 X0 Y0', 'G91'],
      ['G20 G91', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.492165', 'G0 Z0.11811'],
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

test('G20 tool formatting handles exact inches, zero, tiny values, and large values without exponents or -0', async () => {
  const f = fixture({ units: 'G20', distance: 'G90' });
  for (const [value, text] of [
    [0, '0'], [-0, '0'], [-25.4, '-1'], [25.4, '1'], [1e-7, '0'], [-1e-7, '0'],
  ]) {
    f.setBody(JSON.stringify({ toolChangeZ: value }));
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
  assert.deepEqual(f.commands.pop(), ['G20 G91', 'G38.2 Z-1.968504 F4.724409', 'G10 L20 P0 Z0.000039', 'G0 Z0.11811', 'G90']);
});

test('pending tool action cancels on a foreign serial write before parserstate updates', async () => {
  const handlers = new Map(), commands = [];
  const socket = { on(event, handler) { handlers.set(event, handler); return this; }, emit() {}, disconnect() {} };
  const session = new CncjsSession({ origin: 'http://localhost', io: () => socket, schedule: () => 0, cancel() {} });
  session.connect('token');
  session.status = { phase: 'joined', port: 'SIMULATOR' };
  session.workflowState = 'idle';
  session.settings = { settings: { $13: '0', $110: '3000', $111: '3000', $112: '3000' } };
  handlers.get('controller:state')('Grbl', {
    status: { activeState: 'Idle', mpos: { x: 0, y: 0, z: 0 } },
    parserstate: { modal: { units: 'G20', distance: 'G90', wcs: 'G54' } },
  });
  let finish;
  const library = { readToolChangeZ: () => new Promise(resolve => { finish = resolve; }) };
  const grbl = { jogPhase: 'idle', manualReady: () => session.motionState === 'Idle',
    macro: code => { commands.push(code); return 'sent'; } };
  const runner = new SavedMacroRunner({ session, grbl, library });
  const pending = runner.runClearance();
  handlers.get('serialport:write')('G21\n', { source: 'feeder' });
  finish(-5);
  assert.equal(await pending, 'dropped');
  assert.deepEqual(commands, []);
});
