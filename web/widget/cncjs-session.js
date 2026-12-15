// FluidNC keeps machine limits in config.yaml and its $$ omits GRBL's numbered
// report-unit, resolution, and maximum-rate settings. CNCjs records replies to
// these config queries as settings; expose them under the GRBL numbers.
const FLUIDNC_SETTINGS = {
  $13: '$/report_inches',
  $100: '$/axes/x/steps_per_mm', $101: '$/axes/y/steps_per_mm', $102: '$/axes/z/steps_per_mm',
  $110: '$/axes/x/max_rate_mm_per_min', $111: '$/axes/y/max_rate_mm_per_min', $112: '$/axes/z/max_rate_mm_per_min',
};
const REQUIRED_SETTINGS = ['$13', '$110', '$111', '$112'];
const STOP_POLL = 250;
const VALID_WCS = new Set(['G54', 'G55', 'G56', 'G57', 'G58', 'G59', 'G59.1', 'G59.2', 'G59.3']);

export function isValidWcs(code) {
  return VALID_WCS.has(code);
}

export function parseParserStateLine(line) {
  if (typeof line !== 'string') return null;
  const match = /^\[GC:([^\]]+)\]\s*$/.exec(line);
  if (!match) return null;
  const modal = {};
  for (const word of match[1].trim().split(/\s+/)) {
    if (word === 'G20' || word === 'G21') modal.units = word;
    if (word === 'G90' || word === 'G91') modal.distance = word;
    if (word === 'G93' || word === 'G94') modal.feedrate = word;
    if (VALID_WCS.has(word)) modal.wcs = word;
  }
  return modal;
}

// Return the freshest GRBL active state observed on a session.
export function liveActiveState(session) {
  return session?.motionState || session?.activeState || session?.state?.status?.activeState || '';
}

// Evaluate whether CNCjs's sender has yielded serial reply ownership to the
// feeder: 'idle' | 'paused-drained' | 'paused-draining' | 'running' | 'unknown'.
export function serialReplyState(session) {
  const workflow = session?.workflowState;
  if (workflow === 'idle') return 'idle';
  if (workflow === 'running') return 'running';
  if (workflow !== 'paused') return 'unknown';
  const sender = session?.senderStatus;
  if (!sender || sender.hold !== true || sender.holdReason?.data === '%wait') return 'paused-draining';
  if (!Number.isInteger(sender.sent) || sender.sent < 0) return 'paused-draining';
  if (!Number.isInteger(sender.received) || sender.received < sender.sent) return 'paused-draining';
  return 'paused-drained';
}

// Return which CNCjs subsystem currently owns GRBL serial replies: 'feeder' | 'sender'.
export function serialReplyOwner(session) {
  return ['idle', 'paused-drained'].includes(serialReplyState(session)) ? 'feeder' : 'sender';
}

// Evaluate whether CNCjs's workflow, sender, and feeder allow modal-safe $J=
// jogging: 'idle' | 'paused-ready' | 'paused-draining' | 'feeder-held' | 'feeder-queued' | 'feeder-pending' | 'running' | 'unknown'.
export function jogWorkflowState(session) {
  const replies = serialReplyState(session);
  if (replies !== 'idle' && replies !== 'paused-drained') return replies;
  const feeder = session?.feederStatus;
  if (feeder) {
    if (feeder.hold === true) return 'feeder-held';
    if (feeder.queue !== undefined && feeder.queue !== null) {
      const queued = Array.isArray(feeder.queue) ? feeder.queue.length : feeder.queue;
      if (!Number.isInteger(queued) || queued !== 0) return 'feeder-queued';
    }
    if (feeder.pending === true) return 'feeder-pending';
  }
  return replies === 'paused-drained' ? 'paused-ready' : 'idle';
}

function withFluidncSettings(settings) {
  const reported = settings?.settings || {};
  const byPath = new Map(Object.entries(reported).map(([name, value]) => [name.toLowerCase(), String(value)]));
  const mapped = {};
  for (const [name, path] of Object.entries(FLUIDNC_SETTINGS)) {
    const value = byPath.get(path);
    if (Object.hasOwn(reported, name) || value === undefined) continue;
    if (name !== '$13') mapped[name] = value;
    else if (['true', 'false'].includes(value.toLowerCase())) mapped[name] = value.toLowerCase() === 'true' ? '1' : '0';
  }
  return Object.keys(mapped).length ? { ...settings, settings: { ...reported, ...mapped } } : settings;
}

// Own one CNCjs socket and join only a port already opened by the operator.
export class CncjsSession {
  constructor({ io, origin, onStatus = () => {}, onState = () => {}, onConfig = () => {}, schedule = (...args) => setInterval(...args), cancel = (...args) => clearInterval(...args), now = () => performance.now() }) {
    Object.assign(this, { io, origin, onStatus, onState, onConfig, schedule, cancel, now });
    this.socket = null;
    this.timer = null;
    this.motionListeners = new Set();
    this.stopTimer = null;
    this.stopPolled = -Infinity;
    this.stopPhase = 'idle';
    this.stopIntent = 'motion';
    this.stopPort = null;
    this.holdRequest = 'not-requested';
    this.workflowState = 'unknown';
    this.senderStatus = null;
    this.feederStatus = null;
    this.state = {};
    this.settingsQuery = 'none';
    this.settings = {};
    this.reportSequence = 0;
    this.idleReports = 0;
    this.overrideSequence = 0;
    this.overrides = [];
    this.positionReport = null;
    this.rawPositionReport = null;
    this.positionReports = {};
    this.positionSequence = 0;
    this.statePositionSignatures = {};
    this.motionState = '';
    this.motionEpoch = 0;
    this.workflowEpoch = 0;
    this.externalWriteEpoch = 0;
    // Observed activity invalidates pending manual actions without interrupting
    // the independent jog receipt/ownership lifecycle.
    this.manualActivityEpoch = 0;
    this.errorSequence = 0;
    this.controllerError = null;
    this.jogReceipts = new Map();
    this.serialReplies = [];
    this.jogId = 0;
    this.jogOwner = crypto.randomUUID();
    this.latestJog = null;
    this.parserReply = 'none';
    this.parserQueryId = 0;
    this.parserStateWaiters = new Set();
    this.modalObservationSequence = 0;
    this.observedModal = {};
    this.replyTracking = 'unknown';
    this.activeState = '';
    this.selection = 'automatic';
    this.selectedPort = null;
    this.generation = 0;
    this.status = { phase: 'disconnected', port: null, controller: null, detail: '' };
  }

  subscribeMotion(listener) {
    this.motionListeners.add(listener);
    return () => this.motionListeners.delete(listener);
  }

  notifyMotion(motionProgress = false) {
    for (const listener of [...this.motionListeners]) {
      if (this.motionListeners.has(listener)) listener(motionProgress);
    }
  }

  update(phase, detail = '') {
    if (this.status.phase === phase && this.status.detail === detail) return;
    this.status.phase = phase;
    this.status.detail = detail;
    this.onStatus({ ...this.status });
  }

  clear() {
    this.clearJogReceipts();
    this.clearParserStateWaiters('controller state cleared while reading parser state.');
    this.latestJog = null;
    this.serialReplies = [];
    this.parserReply = 'none';
    this.observedModal = {};
    this.replyTracking = 'unknown';
    this.cancelStopPolling();
    if (this.stopPhase !== 'idle') this.stopPhase = 'interrupted';
    this.workflowState = 'unknown';
    this.senderStatus = null;
    this.feederStatus = null;
    this.state = {};
    this.settings = {};
    this.settingsQuery = 'none';
    this.activeState = '';
    this.overrides = [];
    this.positionReport = null;
    this.rawPositionReport = null;
    this.positionReports = {};
    this.statePositionSignatures = {};
    this.motionState = '';
    this.controllerError = null;
    this.idleReports = 0;
    this.generation += 1;
    this.pendingPort = null;
    this.status.port = null;
    this.status.controller = null;
    this.notifyMotion();
  }

  discover() {
    if (this.socket?.connected) this.socket.emit('list');
  }

  selectPort(port) {
    const next = typeof port === 'string' && port ? port : null;
    if (this.selection === 'explicit' && next === this.selectedPort) return;
    this.selection = 'explicit';
    this.selectedPort = next;
    this.refresh();
  }

  refresh() {
    this.clear();
    // Disconnect leaves the old controller room without closing the machine.
    this.socket?.disconnect();
    this.socket?.connect();
  }

  connect(token) {
    this.disconnect();
    if (!token) return;
    const socket = this.io(this.origin, { query: { token } });
    this.socket = socket;
    const on = (event, handler) => socket.on(event, (...args) => {
      if (this.socket === socket) handler(...args);
    });
    on('connect', () => {
      this.clear();
      this.update('discovering');
      this.discover();
    });
    on('disconnect', () => {
      this.clear();
      this.update('disconnected');
    });
    const connectionError = error => {
      this.clear();
      this.update('disconnected', String(error.message || error));
    };
    on('connect_error', connectionError);
    on('error', connectionError);
    on('config:change', () => this.onConfig());
    on('serialport:change', () => this.discover());
    on('serialport:close', () => {
      this.clear();
      this.update('discovering');
      this.discover();
    });
    on('serialport:open', (info) => {
      if (info?.port !== this.pendingPort && info?.port !== this.status.port) return;
      this.status.controller = info.controllerType;
    });
    on('controller:state', (type, state) => {
      if (type !== 'Grbl') return;
      const previousState = this.state?.status?.activeState;
      this.state = state;
      if (state?.parserstate?.modal) this.recordObservedModal(state.parserstate.modal);
      const status = state?.status || {};
      if (status.activeState && status.activeState !== 'Idle') this.manualActivityEpoch += 1;
      const sequence = this.positionSequence;
      const raw = this.rawPositionReport;
      const rawFrame = status[raw?.kind === 'MPos' ? 'mpos' : 'wpos'];
      const echo = raw && raw.activeState === status.activeState && raw.units === this.settings.settings?.$13
        && ['x', 'y', 'z'].every((axis, index) => rawFrame?.[axis] !== undefined && Number(rawFrame[axis]) === raw.values[index]);
      let changed = false;
      for (const [kind, position] of [['MPos', status.mpos], ['WPos', status.wpos]]) {
        const words = ['x', 'y', 'z'].map(axis => position?.[axis]);
        const signature = JSON.stringify([status.activeState, ...words]);
        if (signature === this.statePositionSignatures[kind] || words.some(value => value === undefined)) continue;
        this.statePositionSignatures[kind] = signature;
        changed = true;
        // CNCjs can publish both frames from one raw sample. Preserve that
        // sample's sequence rather than inventing fresh progress for its echo.
        this.recordPosition(kind, words.map(String), status.activeState, echo ? raw.sequence : undefined);
      }
      const progress = !echo && (sequence !== this.positionSequence || previousState !== status.activeState);
      if (changed) this.rawPositionReport = null;
      // A parser-only rebroadcast must not replace fresher raw motion feedback.
      if (progress && status.activeState) this.motionState = status.activeState;
      if (progress && this.motionState !== 'Idle') this.idleReports = 0;
      if (Array.isArray(state?.status?.ov) && state.status.ov.length === 3) this.overrides = state.status.ov.map(Number);
      this.requestSettings();
      this.onState(type, state);
      this.notifyMotion(progress);
      // CNCjs publishes changed state from its own 250 ms poll, unthrottled in
      // a hidden tab; the Stop poll timer may run only once a minute there.
      if (this.stopTimer !== null && this.now() - this.stopPolled >= STOP_POLL) this.pollStop();
    });
    on('controller:settings', (type, settings) => {
      if (type !== 'Grbl') return;
      this.settings = withFluidncSettings(settings);
      this.requestSettings();
      this.onState(type, this.state);
    });
    on('workflow:state', state => {
      if (!(this.pendingPort || this.status.port) || !['idle', 'running', 'paused'].includes(state)) return;
      const previous = this.workflowState;
      this.workflowState = state;
      if (state !== 'paused') this.senderStatus = null;
      if (state === 'running' || (state === 'paused' && previous !== 'paused')) {
        if (state !== previous) this.workflowEpoch += 1;
        // CNCjs consumes program acknowledgements internally. If the program is
        // stopped, remaining replies can become visible again without writes.
        this.resetReplyTracking();
      }
      this.requestSettings();
      this.notifyMotion();
    });
    on('sender:status', status => {
      if (!(this.pendingPort || this.status.port) || !status || typeof status !== 'object') return;
      const wasDrained = this.workflowState === 'paused' && serialReplyState(this) === 'paused-drained';
      this.senderStatus = status;
      if (this.workflowState === 'paused' && serialReplyState(this) !== 'paused-drained') {
        if (wasDrained) this.workflowEpoch += 1;
        this.resetReplyTracking();
      }
      this.requestSettings();
      this.notifyMotion();
    });
    on('feeder:status', status => {
      if (!(this.pendingPort || this.status.port) || !status || typeof status !== 'object') return;
      this.feederStatus = status;
      this.requestSettings();
      this.notifyMotion();
    });
    on('serialport:write', (data, context = {}) => {
      this.recordWrite(data, context);
      this.notifyMotion();
    });
    on('serialport:read', line => {
      this.recordReply(line);
      if (typeof line === 'string' && /^error:\d+(?:\s|$)/.test(line)) {
        this.controllerError = { sequence: ++this.errorSequence, line };
      }
      const version = typeof line === 'string' ? /^\[VER:(.*)\]$/.exec(line) : null;
      if (version) this.readFirmwareSettings(version[1]);
      if (typeof line === 'string' && line.startsWith('Grbl ')) {
        this.clearJogReceipts();
        this.clearParserStateWaiters('controller reset while reading parser state.');
        this.latestJog = null;
        this.serialReplies = [];
        this.parserReply = 'none';
        this.observedModal = {};
        this.replyTracking = this.workflowState === 'idle' ? 'synchronized' : 'unknown';
        this.motionEpoch += 1;
        this.motionState = '';
        this.activeState = '';
        this.positionReport = null;
        this.rawPositionReport = null;
        this.positionReports = {};
        this.overrides = [];
        this.statePositionSignatures = {};
        this.state = {};
        this.controllerError = null;
      }
      const state = typeof line === 'string' ? /^<([^|>]+)/.exec(line)?.[1] : null;
      if (state) {
        if (state !== 'Idle') this.manualActivityEpoch += 1;
        this.activeState = state;
        this.motionState = state;
        this.reportSequence += 1;
        this.idleReports = state === 'Idle' ? this.idleReports + 1 : 0;
      }
      const position = typeof line === 'string' ? /\|(MPos|WPos):([^|>]+)/.exec(line) : null;
      let movingProgress = false;
      if (position) {
        const words = position[2].split(',').slice(0, 3);
        const previous = this.positionReports[position[1]];
        this.rawPositionReport = this.recordPosition(position[1], words, state);
        const current = this.rawPositionReport;
        // External clients can request raw reports before CNCjs publishes their
        // native echo. Count changing moving positions once, but never replenish
        // an Idle confirmation burst with its own replies.
        movingProgress = ['Jog', 'Run'].includes(state) && current && previous
          && current.units === previous.units
          && current.values.some((value, index) => value !== previous.values[index]);
      }
      const overrides = typeof line === 'string' ? /\|Ov:(\d+),(\d+),(\d+)/.exec(line) : null;
      if (overrides) { this.overrides = overrides.slice(1).map(Number); this.overrideSequence += 1; }
      this.stopReport(line);
      this.notifyMotion(Boolean(movingProgress));
    });
    on('serialport:list', (ports) => this.join(ports));
    this.timer = this.schedule(() => this.discover(), 2000);
  }

  recordPosition(kind, words, activeState, sequence) {
    const values = words.map(Number);
    if (!activeState || words.length !== 3 || !values.every(Number.isFinite)) return;
    const previous = this.positionReports[kind];
    const units = this.settings.settings?.$13;
    const scale = Number(units) === 1 ? 25.4 : 1;
    const previousScale = Number(previous?.units) === 1 ? 25.4 : 1;
    if (previous && values.some((value, index) => {
      const current = value * scale, before = previous.values[index] * previousScale;
      return Math.abs(current - before) > Number.EPSILON * Math.max(1, Math.abs(current), Math.abs(before)) * 4;
    })) this.manualActivityEpoch += 1;
    this.motionState = activeState;
    this.positionReport = { kind, values, activeState, sequence: sequence ?? ++this.positionSequence,
      units: this.settings.settings?.$13,
      resolution: Math.max(...words.map(word => 10 ** -(word.split('.')[1]?.length || 0))) };
    this.positionReports[kind] = this.positionReport;
    return this.positionReport;
  }

  join(ports) {
    if (!this.socket?.connected || !Array.isArray(ports)) return;
    const available = ports.filter((port) => port.inuse === true && typeof port.port === 'string');
    const target = this.selection === 'explicit'
      ? available.find((port) => port.port === this.selectedPort)
      : available.length === 1 ? available[0] : null;
    if (!target) {
      if (this.status.port) this.refresh();
      this.clear();
      this.update('discovering', 'Open and select a GRBL port in CNCjs.');
      return;
    }
    if (target.port === this.status.port || target.port === this.pendingPort) return;
    if (this.status.port) {
      this.refresh();
      return;
    }
    this.workflowState = 'unknown';
    this.senderStatus = null;
    this.feederStatus = null;
    this.status.controller = null;
    this.pendingPort = target.port;
    this.update('joining');
    const generation = ++this.generation;
    // CNCjs's open RPC also joins an existing controller and sends its current
    // state. It has no separate join-only RPC, so only in-use ports qualify.
    this.socket.emit('open', target.port, { controllerType: 'Grbl', baudrate: 115200 }, (error) => {
      if (generation !== this.generation || !this.socket?.connected) return;
      this.pendingPort = null;
      if (error) {
        this.workflowState = 'unknown';
        this.senderStatus = null;
        this.feederStatus = null;
        this.status.controller = null;
        this.update('discovering', `Cannot join port: ${String(error.message || error)}`);
        return;
      }
      this.status.port = target.port;
      this.update(this.status.controller === 'Grbl' ? 'joined' : 'unsupported',
        this.stopPhase === 'interrupted' ? 'Stop interrupted: inspect CNCjs, then press Stop or Reset to recover.' : '');
      this.requestSettings();
    });
  }

  canQuerySettings(pending = 'idle-only') {
    if (this.status.phase !== 'joined' || this.stopPhase !== 'idle' || liveActiveState(this) !== 'Idle') return false;
    const workflow = jogWorkflowState(this);
    return ['idle', 'paused-ready'].includes(workflow)
      || (pending === 'allow-pending' && workflow === 'feeder-pending');
  }

  // Identify the firmware once per join when GRBL's $$ lacks settings the
  // pendant needs. Only read-only queries are sent, and only while idle.
  requestSettings() {
    if (this.settingsQuery !== 'none' || !this.canQuerySettings()) return;
    const settings = this.settings.settings || {};
    if (REQUIRED_SETTINGS.every(name => Object.hasOwn(settings, name))) return;
    this.settingsQuery = 'identifying';
    if (this.command('gcode', '$I') === 'dropped') this.settingsQuery = 'none';
  }

  readFirmwareSettings(version) {
    if (this.settingsQuery !== 'identifying') return;
    if (!/\bFluidNC\b/i.test(version)) { this.settingsQuery = 'other-firmware'; return; }
    if (!this.canQuerySettings('allow-pending')) { this.settingsQuery = 'none'; return; }
    this.settingsQuery = 'reading';
    if (this.command('gcode', Object.values(FLUIDNC_SETTINGS).join('\n')) === 'dropped') this.settingsQuery = 'none';
  }

  jog(code) {
    if (this.jogReceipts.size >= 256) {
      this.update(this.status.phase, 'Jog dropped: too many commands awaiting controller acknowledgement; cancel jogging before continuing.');
      return { state: 'dropped', reportSequence: null };
    }
    const id = `${this.jogOwner}:${this.generation}:${++this.jogId}`;
    const receipt = { state: 'queued', transmission: 'queued', reportSequence: null, externalWriteEpoch: null };
    this.latestJog = { id, receipt };
    this.jogReceipts.set(id, receipt);
    if (this.command('gcode', code, { pendantJog: id }) === 'dropped') {
      this.jogReceipts.delete(id);
      receipt.state = 'dropped';
    }
    return receipt;
  }

  clearJogReceipts() {
    for (const receipt of this.jogReceipts.values()) receipt.state = 'discarded';
    this.jogReceipts.clear();
  }

  resetReplyTracking() {
    this.clearJogReceipts();
    this.clearParserStateWaiters('controller workflow changed while reading parser state.');
    this.latestJog = null;
    this.serialReplies = [];
    this.replyTracking = 'unknown';
  }

  recordWrite(data, context) {
    if (typeof data !== 'string' || serialReplyOwner(this) !== 'feeder') return;
    const commands = data.replace(/[?!~\x18\x80-\xff]/g, '');
    // Feed hold, safety door, and jog cancel end jog motion like a foreign
    // line does. The pendant sends its own only to Stop or cancel, which drop merged input.
    if (/[!\x84\x85]/.test(data)) this.externalWriteEpoch += 1;
    if (data.includes('\x18') || (commands && (!commands.endsWith('\n') || commands.includes('\r')))) {
      // Arbitrary raw/partial serial writes are not CNCjs's complete-line
      // feeder protocol; do not guess which later ACK belongs to which line.
      this.clearJogReceipts();
      this.clearParserStateWaiters('raw serial write interrupted parser state query.');
      this.serialReplies = [];
      this.replyTracking = 'unknown';
      this.externalWriteEpoch += 1;
      return;
    }
    for (const line of commands.split('\n').slice(0, -1)) {
      const command = line.trim();
      // CNCjs consumes $G acknowledgements separately from the feeder. Its
      // automatic queries are not broadcast as writes at all.
      if (command.toUpperCase().replace(/\s/g, '') === '$G') {
        if (context.pendantParserQuery) this.markParserQueryWritten(context.pendantParserQuery);
        continue;
      }
      // Bound bookkeeping if a controller stops replying. Losing correlation
      // must retain jog ownership rather than manufacture an acknowledgement.
      if (this.serialReplies.length >= 256) {
        this.clearJogReceipts();
        this.clearParserStateWaiters('serial reply queue overflowed while reading parser state.');
        this.serialReplies = [];
        this.replyTracking = 'unknown';
      }
      const receipt = this.jogReceipts.get(context.pendantJog);
      // A discarded receipt still names this pendant's latest line, not a foreign one.
      const own = receipt || (this.latestJog && this.latestJog.id === context.pendantJog ? this.latestJog.receipt : null);
      if (receipt) receipt.state = 'written';
      // Echoes arrive in wire order: foreign writes counted so far went out
      // ahead of this line, however late their echo reached this client.
      if (own) Object.assign(own, { transmission: 'written', externalWriteEpoch: this.externalWriteEpoch });
      else this.externalWriteEpoch += 1;
      this.serialReplies.push({ id: context.pendantJog, receipt });
    }
  }

  recordObservedModal(modal) {
    if (!modal || typeof modal !== 'object') return;
    let changed = false;
    for (const key of ['units', 'distance', 'wcs', 'feedrate']) {
      const value = modal[key];
      if (typeof value !== 'string' || !value) continue;
      if (this.observedModal[key] !== undefined && this.observedModal[key] !== value) changed = true;
      this.observedModal[key] = value;
    }
    if (changed) this.modalObservationSequence += 1;
  }

  clearParserStateWaiters(message) {
    for (const waiter of [...this.parserStateWaiters]) waiter.fail(message);
  }

  markParserQueryWritten(id) {
    for (const waiter of this.parserStateWaiters) {
      if (waiter.id !== id || waiter.state === 'written') continue;
      waiter.state = 'written';
      waiter.pendingBefore = this.serialReplies.length;
    }
  }

  resolveParserStateWaiters(modal) {
    const result = { ...modal, observationSequence: this.modalObservationSequence };
    for (const waiter of [...this.parserStateWaiters]) {
      if (waiter.state !== 'written' || waiter.pendingBefore > 0) continue;
      waiter.succeed(result);
    }
  }

  failEligibleParserStateWaiter(line) {
    for (const waiter of [...this.parserStateWaiters]) {
      if (waiter.state !== 'written' || waiter.pendingBefore > 0) continue;
      waiter.fail(`controller ${line.trim()} while reading parser state ($G).`);
      return true;
    }
    return false;
  }

  queryParserState({ timeout = 1000, signal } = {}) {
    if (!this.socket?.connected || this.status.phase !== 'joined' || this.stopPhase !== 'idle'
      || jogWorkflowState(this) !== 'idle' || liveActiveState(this) !== 'Idle') {
      return Promise.reject(new Error('waiting for a joined idle GRBL controller.'));
    }
    if (signal?.aborted) return Promise.reject(new Error('parser state query canceled.'));
    return new Promise((resolve, reject) => {
      let timer = null;
      const id = `${this.jogOwner}:${this.generation}:${++this.parserQueryId}`;
      const cleanup = () => {
        this.parserStateWaiters.delete(waiter);
        if (timer !== null) this.cancel(timer);
        timer = null;
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => { cleanup(); reject(new Error('parser state query canceled.')); };
      const waiter = {
        id,
        state: 'sending',
        pendingBefore: 0,
        succeed(modal) { cleanup(); resolve(modal); },
        fail(message) { cleanup(); reject(new Error(message)); },
      };
      try {
        this.parserStateWaiters.add(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
        // CncjsSession's schedule may be setInterval (timers.repeat); cleanup cancels it on first tick.
        timer = this.schedule(() => waiter.fail('timed out waiting for GRBL parser state ($G).'), timeout);
        // Use CNCjs's direct writeln RPC so $G sets replyParserState and never stalls the feeder.
        this.socket.emit('writeln', this.status.port, '$G', { pendantParserQuery: id });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  recordReply(line) {
    if (typeof line !== 'string') return;
    if (line.startsWith('[GC:')) {
      this.parserReply = 'pending';
      const modal = parseParserStateLine(line);
      if (modal) {
        this.recordObservedModal(modal);
        this.resolveParserStateWaiters(modal);
      }
      return;
    }
    const isError = /^error:\d+(?:\s|$)/.test(line);
    if (!/^ok\s*$/.test(line) && !isError) return;
    if (this.parserReply === 'pending') { this.parserReply = 'none'; return; }
    if (isError && this.failEligibleParserStateWaiter(line)) return;
    for (const waiter of this.parserStateWaiters) {
      if (waiter.state === 'written' && waiter.pendingBefore > 0) waiter.pendingBefore -= 1;
    }
    const pending = this.serialReplies.shift();
    if (!pending?.receipt || pending.receipt.state !== 'written') return;
    pending.receipt.state = line.trim() !== 'ok' ? 'rejected'
      : this.replyTracking === 'synchronized' ? 'acknowledged' : 'uncertain';
    pending.receipt.reportSequence = this.reportSequence;
    this.jogReceipts.delete(pending.id);
  }

  command(directive, data, context) {
    if (!this.socket?.connected || this.status.phase !== 'joined') {
      this.update(this.status.phase, 'Command dropped: no joined GRBL controller.');
      return 'dropped';
    }
    if (this.stopPhase !== 'idle' && !['reset', 'statusreport'].includes(directive)) {
      this.update('joined', this.stopPhase === 'interrupted'
        ? 'Command dropped: Stop interrupted; inspect CNCjs, then press Stop or Reset to recover.'
        : 'Command dropped: Stop is waiting for the controller.');
      return 'dropped';
    }
    if (this.stopPhase !== 'idle' && directive === 'reset') {
      if (this.stopPort !== this.status.port) this.stopIntent = 'motion';
      this.stopPort = this.status.port;
      this.stopPhase = 'resetting';
      this.update('joined', 'Stopping: waiting for controller reset.');
      this.startStopPolling();
    }
    if (directive === 'feeder:stop' || directive === 'reset') this.clearJogReceipts();
    if (directive === 'reset') {
      this.clearParserStateWaiters('controller reset canceled parser state query.');
      this.replyTracking = 'unknown';
    }
    if (context) this.socket.emit('command', this.status.port, directive, data, context);
    if (!context) this.socket.emit('command', this.status.port, directive, data);
    return 'sent';
  }

  stop() {
    if (!this.socket?.connected || this.status.phase !== 'joined') {
      this.update(this.status.phase, 'Stop dropped: no joined GRBL controller.');
      return;
    }
    if (!['idle', 'interrupted'].includes(this.stopPhase)) return;
    this.clearJogReceipts();
    this.clearParserStateWaiters('Stop canceled parser state query.');
    // A dwell reports Idle while the sender is still running. Preserve this
    // intent before gcode:stop changes workflow state, including after reconnect.
    const retryProgram = this.stopPhase === 'interrupted' && this.stopIntent === 'program' && this.stopPort === this.status.port;
    this.stopIntent = retryProgram || ['running', 'paused'].includes(this.workflowState) ? 'program' : 'motion';
    this.stopPort = this.status.port;
    this.holdRequest = 'not-requested';
    this.stopPhase = 'querying';
    this.update('joined', 'Stopping: waiting for controller status.');
    this.socket.emit('command', this.status.port, 'gcode:stop');
    this.socket.emit('command', this.status.port, 'feeder:stop');
    this.socket.emit('command', this.status.port, 'jogCancel');
    if (this.stopIntent === 'program') this.requestHold();
    this.pollStop();
    // CNCjs's forced stop uses a cached state and a fixed 500 ms reset delay.
    // Explicit reports retain GRBL's Hold substate; never reset during Hold:1.
    this.startStopPolling();
    this.notifyMotion();
  }

  startStopPolling() {
    if (this.stopTimer !== null) return;
    const generation = this.generation;
    this.stopTimer = this.schedule(() => {
      if (generation === this.generation && this.stopPhase !== 'idle') this.pollStop();
    }, STOP_POLL);
  }

  pollStop() {
    this.stopPolled = this.now();
    this.command('statusreport');
  }

  cancelStopPolling() {
    if (this.stopTimer !== null) this.cancel(this.stopTimer);
    this.stopTimer = null;
  }

  requestHold() {
    if (this.holdRequest === 'requested') return;
    this.holdRequest = 'requested';
    this.socket.emit('command', this.status.port, 'feedhold');
  }

  stopReport(line) {
    if (['idle', 'interrupted'].includes(this.stopPhase) || this.status.phase !== 'joined') return;
    if (typeof line !== 'string') return;
    if (this.stopPhase === 'resetting') {
      if (!line.startsWith('Grbl ')) return;
      this.stopIntent = 'motion';
      this.stopPhase = 'confirming';
      this.update('joined', 'Stopping: reset received; confirming controller status.');
      this.pollStop();
      return;
    }
    const state = /^<([^|>]+)/.exec(line)?.[1];
    if (!state) return;
    if (state === 'Idle' && this.stopIntent === 'program') {
      this.stopPhase = 'holding';
      this.update('joined', 'Stopping: waiting for program hold before reset.');
      return;
    }
    // A previous explicit status query can already be in flight at Stop.
    // Require another report before releasing the motion interlock, and ask
    // for it now rather than on the (possibly hidden-tab-throttled) timer.
    if (state === 'Idle' && this.stopPhase !== 'idle-confirmation') {
      this.stopPhase = 'idle-confirmation';
      this.pollStop();
      return;
    }
    if (state === 'Alarm' && this.stopPhase !== 'alarm-confirmation') {
      this.stopPhase = 'alarm-confirmation';
      this.pollStop();
      return;
    }
    if (state === 'Idle' || state === 'Alarm') {
      this.finishStop();
      this.update('joined', state === 'Alarm' ? 'Stop completed with controller alarm; inspect CNCjs.' : 'Stop completed.');
      return;
    }
    // GRBL homing cannot be feed-held; reset aborts it and may raise an alarm.
    if (state === 'Home') {
      this.update('joined', 'Stopping: aborting homing with controller reset.');
      this.command('reset');
      return;
    }
    if (state === 'Hold:0') {
      if (this.stopPhase !== 'hold-confirmation') {
        this.stopPhase = 'hold-confirmation';
        this.update('joined', 'Stopping: confirming completed hold.');
        this.pollStop();
        return;
      }
      this.update('joined', 'Stopping: hold complete; resetting controller.');
      this.command('reset');
      return;
    }
    if (state === 'Hold:1') {
      this.stopPhase = 'holding';
      this.update('joined', 'Stopping: waiting for deceleration.');
      return;
    }
    if (state !== 'Run' && state !== 'Jog') {
      this.stopPhase = 'querying';
      this.update('joined', `Stop waiting for controller (${state}); inspect CNCjs.`);
      return;
    }
    this.stopPhase = 'holding';
    this.update('joined', `Stopping: canceling ${state === 'Jog' ? 'jog' : 'programmed motion'}.`);
    if (state === 'Jog') this.socket.emit('command', this.status.port, 'jogCancel');
    if (state === 'Run') this.requestHold();
  }

  finishStop() {
    this.cancelStopPolling();
    this.stopPhase = 'idle';
    this.stopIntent = 'motion';
    this.stopPort = null;
    this.holdRequest = 'not-requested';
  }

  disconnect() {
    this.clear();
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.socket?.disconnect();
    this.socket = null;
    this.update('disconnected');
  }
}

export function isParentMessage(event, parent, origin) {
  return event.source === parent && event.origin === origin;
}
