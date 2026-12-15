// Read CNCjs's shared macros and tool settings with the parent widget's session.
export class CncjsMacros {
  constructor({ getToken, fetch = (...args) => globalThis.fetch(...args) } = {}) {
    this.getToken = getToken;
    this.fetch = fetch;
    this.notice = '';
  }

  hasToken() {
    const token = this.getToken?.();
    return typeof token === 'string' && token.length > 0;
  }

  async request(path, { label = 'CNCjs macros', format = 'json', signal } = {}) {
    const token = this.getToken?.();
    if (typeof token !== 'string' || !token) throw new Error(`${label}: waiting for a session token.`);
    const combined = combineSignals(AbortSignal.timeout(1000), signal);
    try {
      let response;
      try {
        response = await this.fetch(path, {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
          signal: combined.signal,
        });
      } catch (error) {
        if (signal?.aborted) throw new Error(`${label}: request canceled.`, { cause: error });
        const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
          ? 'request timed out' : 'request failed';
        throw new Error(`${label}: ${reason}.`, { cause: error });
      }
      if (response.status === 404 && path.startsWith('/api/macros/')) throw new Error('CNCjs macro no longer exists. Refresh the macro list.');
      if (!response.ok) throw new Error(`${label}: HTTP ${response.status}.`);
      try {
        if (format === 'json') return await response.json();
        const body = await response.text();
        // Native GET /api/tool sends an empty 200 body when the tool store is unset.
        return body === '' ? {} : JSON.parse(body);
      } catch (error) {
        if (signal?.aborted) throw new Error(`${label}: request canceled.`, { cause: error });
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          throw new Error(`${label}: request timed out.`, { cause: error });
        }
        throw new Error(`${label}: invalid JSON response.`, { cause: error });
      }
    } finally {
      combined.dispose();
    }
  }

  async list() {
    const data = await this.request('/api/macros');
    if (!Array.isArray(data?.records)) throw new Error('CNCjs macros: invalid macro list.');
    const records = [];
    for (const value of data.records) {
      try { records.push(validateRecord(value)); }
      catch { /* Keep valid choices available when CNCjs contains a malformed record. */ }
    }
    const omitted = data.records.length - records.length;
    this.notice = omitted ? `Skipped ${omitted} invalid CNCjs macro ${omitted === 1 ? 'record' : 'records'}.` : '';
    return records;
  }

  async read(id) {
    if (typeof id !== 'string' || !id) throw new Error('Select a saved CNCjs macro.');
    const record = validateRecord(await this.request(`/api/macros/${encodeURIComponent(id)}`));
    if (record.id !== id) throw new Error('CNCjs macros: response does not match the selected macro.');
    return record;
  }

  readToolChangeZ(options) { return this.readToolNumber('toolChangeZ', options); }

  readTouchPlateHeight(options) { return this.readToolNumber('touchPlateHeight', options); }

  async readToolNumber(key, { signal } = {}) {
    const nonnegative = key === 'touchPlateHeight';
    const tool = await this.request('/api/tool', { label: 'CNCjs tool settings', format: 'tool-settings', signal });
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) throw new Error('CNCjs tool settings: invalid tool record.');
    if (!Object.hasOwn(tool, key)) return 0;
    const value = tool[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || (nonnegative && value < 0)) {
      throw new Error(`CNCjs tool settings: ${key} must be a finite ${nonnegative ? 'nonnegative ' : ''}number of millimetres.`);
    }
    return value;
  }
}

function combineSignals(timeoutSignal, signal) {
  if (!signal) return { signal: timeoutSignal, dispose() {} };
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([timeoutSignal, signal]), dispose() {} };
  if (signal.aborted) return { signal, dispose() {} };
  if (timeoutSignal.aborted) return { signal: timeoutSignal, dispose() {} };
  const controller = new AbortController();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    timeoutSignal.removeEventListener('abort', onTimeout);
    signal.removeEventListener('abort', onCaller);
  };
  const onTimeout = () => { dispose(); controller.abort(timeoutSignal.reason); };
  const onCaller = () => { dispose(); controller.abort(signal.reason); };
  timeoutSignal.addEventListener('abort', onTimeout, { once: true });
  signal.addEventListener('abort', onCaller, { once: true });
  return { signal: controller.signal, dispose };
}

function validateRecord(value) {
  if (!value || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || typeof value.content !== 'string') {
    throw new Error('CNCjs macros: invalid macro record.');
  }
  return { id: value.id, name: value.name, content: value.content };
}
