import { isValidWcs } from './cncjs-session.js';
import { programUnits } from './grbl.js';
import { validateMacroContent } from './macro-validation.js';

const PROBE_TRAVEL_MM = -50;
const PROBE_FEED_MM_PER_MIN = 120;
const PROBE_OFFSET_EPSILON_MM = 0.001;
const PROBE_RETRACT_MM = 3;

const MODAL_FIELDS = {
  units: {
    read: modal => programUnits(modal?.units),
    missing: 'waiting for known GRBL G20/G21 program units.',
  },
  distance: {
    read: modal => (modal?.distance === 'G90' || modal?.distance === 'G91' ? modal.distance : null),
    missing: 'waiting for known GRBL G90/G91 distance mode.',
  },
  wcs: {
    read: modal => (isValidWcs(modal?.wcs) ? modal.wcs : null),
    missing: 'waiting for known GRBL G54-G59 work coordinate system.',
  },
  feedrate: {
    read: modal => (modal?.feedrate === 'G93' || modal?.feedrate === 'G94' ? modal.feedrate : null),
    missing: 'waiting for known GRBL G93/G94 feed rate mode.',
  },
};

function validateToolModal(rawModal, required) {
  const validated = {};
  for (const field of required) {
    const value = MODAL_FIELDS[field].read(rawModal);
    if (!value) throw new Error(MODAL_FIELDS[field].missing);
    validated[field] = value;
  }
  return validated;
}

// Fetch on each physical press; run the checked snapshot through CNCjs's feeder.
// Async discovery must never turn a canceled button press into delayed motion.
export class SavedMacroRunner {
  constructor({ session, grbl, library, log = () => {} }) {
    Object.assign(this, { session, grbl, library, log });
    this.intent = 0;
    this.pendingAbort = null;
    this.pendingLabel = null;
  }

  cancel() {
    this.intent++;
    const label = this.pendingLabel;
    const abort = this.pendingAbort;
    this.pendingLabel = null;
    this.pendingAbort = null;
    if (label) this.log(`${label} request canceled.`);
    abort?.abort();
  }

  run(id) {
    return this.execute('Saved macro', async () => {
      const record = await this.library.read(id);
      validateMacroContent(record.content);
      return record;
    });
  }

  async readToolAndModal(readTool, signal) {
    if (this.library.hasToken?.() === false) return [await readTool({ signal }), null];
    return Promise.all([readTool({ signal }), this.session.queryParserState({ signal })]);
  }

  runClearance(action = 'safe-z') {
    const workHome = action === 'work-home';
    const label = workHome ? 'W-Home' : 'Safe-Z';
    const required = workHome ? ['units', 'distance', 'wcs'] : ['units', 'distance'];
    return this.execute(label, async ({ signal }) => {
      const [z, rawModal] = await this.readToolAndModal(options => this.library.readToolChangeZ(options), signal);
      const { units, distance } = validateToolModal(rawModal, required);
      const content = [`${units.code} G53 G0 G90 Z${formatInUnits(z, units.scale, units.distanceDecimals)}`];
      if (workHome) content.push(`${units.code} G0 G90 X0 Y0`);
      if (distance === 'G91') content.push('G91');
      return { name: label, content, modalSequence: rawModal?.observationSequence };
    });
  }

  runProbe() {
    return this.execute('Probe-Z', async ({ signal }) => {
      const [height, rawModal] = await this.readToolAndModal(options => this.library.readTouchPlateHeight(options), signal);
      const { units, distance, feedrate } = validateToolModal(rawModal, ['units', 'distance', 'wcs', 'feedrate']);
      const content = [
        `${units.code} G91 G94`,
        `G38.2 Z${formatInUnits(PROBE_TRAVEL_MM, units.scale, units.distanceDecimals)} F${formatInUnits(PROBE_FEED_MM_PER_MIN, units.scale, units.feedDecimals)}`,
        `G10 L20 P0 Z${formatInUnits(height + PROBE_OFFSET_EPSILON_MM, units.scale, units.distanceDecimals, 'rounded')}`,
        `G0 Z${formatInUnits(PROBE_RETRACT_MM, units.scale, units.distanceDecimals)}`,
      ];
      const restore = [];
      if (distance === 'G90') restore.push('G90');
      if (feedrate === 'G93') restore.push('G93');
      if (restore.length) content.push(restore.join(' '));
      return { name: 'Probe-Z', content, modalSequence: rawModal?.observationSequence };
    });
  }

  async execute(label, load) {
    this.cancel();
    const intent = this.intent;
    if (!this.grbl.manualReady() || this.grbl.jogPhase !== 'idle') {
      this.log(`${label}: wait for an idle controller with no running program or pending jog.`);
      return 'dropped';
    }
    const abortController = new AbortController();
    this.pendingAbort = abortController;
    this.pendingLabel = label;
    const { generation, motionEpoch, workflowEpoch, manualActivityEpoch, externalWriteEpoch } = this.session;
    const port = this.session.status.port;
    try {
      const record = await load({ signal: abortController.signal });
      if (intent !== this.intent) return 'dropped';
      const modalChanged = record.modalSequence !== undefined
        && record.modalSequence !== this.session.modalObservationSequence;
      if (generation !== this.session.generation || motionEpoch !== this.session.motionEpoch
        || workflowEpoch !== this.session.workflowEpoch || port !== this.session.status.port
        || manualActivityEpoch !== this.session.manualActivityEpoch
        || externalWriteEpoch !== this.session.externalWriteEpoch
        || modalChanged
        || !this.grbl.manualReady() || this.grbl.jogPhase !== 'idle') {
        this.log(`${label} canceled: the controller changed while loading it. Press the button again when idle.`);
        return 'dropped';
      }
      const result = this.grbl.macro(record.content);
      if (result === 'sent') this.log(`${label === 'Saved macro' ? 'Saved CNCjs macro' : label} queued: ${record.name}`);
      return result;
    } catch (error) {
      if (intent !== this.intent) return 'dropped';
      this.log(`${label}: ${error.message}`);
      return 'dropped';
    } finally {
      if (this.pendingAbort === abortController) {
        this.pendingAbort = null;
        this.pendingLabel = null;
      }
      abortController.abort();
    }
  }
}

function formatInUnits(mm, scale, decimals, precision = 'exact') {
  if (scale === 1 && precision === 'exact') return decimal(mm);
  const scaled = mm / scale;
  if (Math.abs(scaled) >= 1e21) return decimal(scaled);
  const trimmed = scaled.toFixed(decimals).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
  return trimmed === '-0' ? '0' : trimmed;
}

// GRBL accepts decimal words, not JavaScript's exponential number notation.
function decimal(value) {
  const text = String(value);
  if (!/[eE]/.test(text)) return text;
  const [coefficient, exponent] = text.split(/[eE]/);
  const negative = coefficient.startsWith('-');
  const unsigned = negative ? coefficient.slice(1) : coefficient;
  const [whole, fraction = ''] = unsigned.split('.');
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  const expanded = point <= 0 ? `0.${'0'.repeat(-point)}${digits}`
    : point >= digits.length ? digits + '0'.repeat(point - digits.length)
    : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${expanded}` : expanded;
}
