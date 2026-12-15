import { PROGRAM_UNITS } from './grbl.js';
import { validateMacroContent } from './macro-validation.js';

const PROBE_TRAVEL_MM = -50;
const PROBE_FEED_MM_PER_MIN = 120;
const PROBE_OFFSET_EPSILON_MM = 0.001;
const PROBE_RETRACT_MM = 3;

function readToolModal(session) {
  const modal = session?.state?.parserstate?.modal;
  const units = modal?.units === 'G20' || modal?.units === 'G21' ? PROGRAM_UNITS[modal.units] : null;
  const distance = modal?.distance === 'G90' || modal?.distance === 'G91' ? modal.distance : null;
  const wcs = typeof modal?.wcs === 'string' && modal.wcs ? modal.wcs : null;
  return { units, distance, wcs };
}

// Fetch on each physical press; run the checked snapshot through CNCjs's feeder.
// Async discovery must never turn a canceled button press into delayed motion.
export class SavedMacroRunner {
  constructor({ session, grbl, library, log = () => {} }) {
    Object.assign(this, { session, grbl, library, log });
    this.intent = 0;
  }

  cancel() { this.intent++; }

  run(id) {
    return this.execute('Saved macro', async () => {
      const record = await this.library.read(id);
      validateMacroContent(record.content);
      return record;
    });
  }

  runClearance(action = 'safe-z') {
    const workHome = action === 'work-home';
    const label = workHome ? 'W-Home' : 'Safe-Z';
    return this.execute(label, async ({ units, distance }) => {
      const z = await this.library.readToolChangeZ();
      const content = [`${units.code} G53 G0 G90 Z${formatInUnits(z, units.scale, units.distanceDecimals)}`];
      if (workHome) content.push(`${units.code} G0 G90 X0 Y0`);
      if (distance === 'G91') content.push('G91');
      return { name: label, content };
    }, { modal: 'required' });
  }

  runProbe() {
    return this.execute('Probe-Z', async ({ units, distance }) => {
      const height = await this.library.readTouchPlateHeight();
      const content = [
        `${units.code} G91`,
        `G38.2 Z${formatInUnits(PROBE_TRAVEL_MM, units.scale, units.distanceDecimals)} F${formatInUnits(PROBE_FEED_MM_PER_MIN, units.scale, units.feedDecimals)}`,
        `G10 L20 P0 Z${formatInUnits(height + PROBE_OFFSET_EPSILON_MM, units.scale, units.distanceDecimals)}`,
        `G0 Z${formatInUnits(PROBE_RETRACT_MM, units.scale, units.distanceDecimals)}`,
      ];
      if (distance === 'G90') content.push('G90');
      return { name: 'Probe-Z', content };
    }, { modal: 'required' });
  }

  async execute(label, load, { modal = 'none' } = {}) {
    const intent = ++this.intent;
    if (!this.grbl.manualReady() || this.grbl.jogPhase !== 'idle') {
      this.log(`${label}: wait for an idle controller with no running program or pending jog.`);
      return 'dropped';
    }
    const initialModal = modal === 'required' ? readToolModal(this.session) : null;
    if (initialModal && !initialModal.units) {
      this.log(`${label}: waiting for known GRBL G20/G21 program units.`);
      return 'dropped';
    }
    if (initialModal && !initialModal.distance) {
      this.log(`${label}: waiting for known GRBL G90/G91 distance mode.`);
      return 'dropped';
    }
    const { generation, motionEpoch, workflowEpoch, manualActivityEpoch, externalWriteEpoch } = this.session;
    const port = this.session.status.port;
    try {
      const record = await load(initialModal);
      if (intent !== this.intent) { this.log(`${label} request canceled.`); return 'dropped'; }
      const currentModal = initialModal ? readToolModal(this.session) : null;
      const modalChanged = initialModal && (
        currentModal.units?.code !== initialModal.units.code
        || currentModal.distance !== initialModal.distance
        || currentModal.wcs !== initialModal.wcs
      );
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
      if (intent === this.intent) this.log(`${label}: ${error.message}`);
      return 'dropped';
    }
  }
}

function formatInUnits(mm, scale, decimals) {
  if (scale === 1) return decimal(mm === 0 ? 0 : mm);
  const scaled = mm / scale;
  if (Math.abs(scaled) >= 1e21) return decimal(scaled);
  const trimmed = scaled.toFixed(decimals).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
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
