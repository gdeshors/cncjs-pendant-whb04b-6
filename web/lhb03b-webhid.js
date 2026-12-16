import {
    WHB04BWebHID
} from './whb04b-webhid.js';

export const LHB03B_VENDOR_ID = 0x10CE;
export const LHB03B_PRODUCT_ID = 0xEB99;

export const LHB03BKeys = {
    0x00: 'None',
    0x01: 'No',
    0x02: 'Yes',
    0x03: 'Stop',
    0x04: 'Start/Pause',
    0x05: 'Keep on',
    0x06: 'Probe',
    0x07: 'Safe Z',
    0x08: 'Move Left',
    0x09: 'W-origin',
    0x0A: 'Spindle On/Off',
    0x0B: 'M-origin',
    0x0C: 'Move Right',
    0x0D: 'Fine tuning',
    0x0E: '/2',
    0x0F: '=0',
    0x10: 'Fn'
};

export const LHB03BAxes = {
    0x06: 'Off',
    0x11: 'X',
    0x12: 'Y',
    0x13: 'Z'
};

export const LHB03BSteps = {
    0x0D: '0.01',
    0x0E: '0.05',
    0x0F: '0.1',
    0x10: '0.5',
    0x1A: '60%',
    0x1B: '100%',
    0x1C: 'H-speed'
};

export function parseLHB03BInput(bytes) {
    if (bytes.length !== 8 || bytes[0] !== 0x04) {
        throw new Error('Invalid LHB03B input report');
    }

    const jogRaw = bytes[6];

    return {
        firstKey: LHB03BKeys[bytes[2]] ?? 'Unknown',
        secondKey: LHB03BKeys[bytes[3]] ?? 'Unknown',

        rightDial: LHB03BSteps[bytes[4]] ?? 'Unknown',
        leftDial: LHB03BAxes[bytes[5]] ?? 'Unknown',

        firstKeyCode: bytes[2],
        secondKeyCode: bytes[3],

        rightDialCode: bytes[4],
        leftDialCode: bytes[5],

        jog: jogRaw > 127 ? jogRaw - 256 : jogRaw,

        raw: bytes
    };
}

export class LHB03BWebHID extends WHB04BWebHID {

    _matches(device) {
        return device &&
            device.vendorId === LHB03B_VENDOR_ID &&
            device.productId === LHB03B_PRODUCT_ID;
    }

    async requestDevice() {
        if (this._lifecycle !== 'active') return false;

        if (!LHB03BWebHID.isSupported()) {
            throw new Error('WebHID not supported');
        }

        const epoch = this._discoveryEpoch;

        const devices = await navigator.hid.requestDevice({
            filters: [{
                vendorId: LHB03B_VENDOR_ID,
                productId: LHB03B_PRODUCT_ID
            }]
        });

        if (
            epoch !== this._discoveryEpoch ||
            this._lifecycle !== 'active' ||
            !devices.length
        ) {
            return false;
        }

        await this._attach(devices[0]);
        return true;
    }

    _handleInput(event) {
        if (!this.connected ||
            event.currentTarget !== this.device ||
            event.reportId !== 0x04) {
            return;
        }

        const body = new Uint8Array(
            event.data.buffer,
            event.data.byteOffset,
            event.data.byteLength
        );

        if (body.length !== 7) return;

        const bytes = new Uint8Array(8);
        bytes[0] = event.reportId;
        bytes.set(body, 1);

        const input = parseLHB03BInput(bytes);

        const signature = bytes.join(',');

        // Do not discard identical reports containing wheel movement.
        if (signature === this._previous && input.jog === 0) {
            return;
        }

        this._previous = signature;

        this.dispatchEvent(new CustomEvent('use', {
            detail: input
        }));
    }

    // LCD protocol not yet identified.
    sendDisplayData() {
        return Promise.reject(
            new Error('LHB03B LCD protocol not supported yet')
        );
    }

    clearDisplay() {
        return Promise.resolve();
    }
}