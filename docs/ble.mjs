export const BLE_SERVICE = 'b2e40001-f390-4c8d-b8ab-21f8815a891a';
const INFO = 'b2e40002-f390-4c8d-b8ab-21f8815a891a';
const CONTROL = 'b2e40003-f390-4c8d-b8ab-21f8815a891a';
const PHASE = 'b2e40004-f390-4c8d-b8ab-21f8815a891a';
const STATUS = 'b2e40005-f390-4c8d-b8ab-21f8815a891a';
const CONFIRM_FLASH_MS = 240;

function soloPixel(index, red, green, blue) {
  return Uint8Array.of(3, index & 255, index >> 8, red, green, blue, 0, 1);
}

export class NanoLink {
  #queue = Promise.resolve();
  #listeners;
  #indicatorPower;

  constructor(onClose, onInfo) { this.onClose = onClose; this.onInfo = onInfo; }
  get online() { return !!this.info && this.device?.gatt.connected; }

  async open(showAll = false) {
    if (!navigator.bluetooth) throw new Error('bluetoothUnavailable');
    let device;
    try {
      const options = showAll ? { acceptAllDevices: true } : {
        filters: [{ services: [BLE_SERVICE] }, { namePrefix: 'RGB-Nano' }, { namePrefix: 'ProjectRGB' }],
      };
      device = await navigator.bluetooth.requestDevice({ ...options, optionalServices: [BLE_SERVICE] });
    } catch (error) {
      throw new Error(error.name === 'NotFoundError' ? 'bluetoothNotSelected' : 'bluetoothPermission');
    }
    return this.#connect(device);
  }

  async openLast(id) {
    if (!id || typeof navigator.bluetooth?.getDevices !== 'function') throw new Error('lastNanoChooser');
    const devices = await navigator.bluetooth.getDevices().catch(() => []);
    const device = devices.find(item => item.id === id);
    if (!device) throw new Error('lastNanoChooser');
    const abort = new AbortController();
    let timer;
    try {
      return await Promise.race([
        this.#connect(device, abort.signal),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('lastNanoUnreachable'));
            abort.abort();
            this.close();
          }, 8000);
        }),
      ]);
    } catch {
      throw new Error('lastNanoUnreachable');
    } finally {
      clearTimeout(timer);
    }
  }

  async #connect(device, signal) {
    this.device = device;
    const listeners = new AbortController();
    this.#listeners = listeners;
    try {
      this.device.addEventListener('gattserverdisconnected', () => {
        this.info = null;
        this.#indicatorPower = undefined;
        listeners.abort();
        this.onClose?.();
      }, { signal: listeners.signal });
      const server = await this.device.gatt.connect();
      signal?.throwIfAborted();
      const service = await server.getPrimaryService(BLE_SERVICE).catch(error => {
        if (error.name === 'NotFoundError') throw new Error('deviceService');
        throw error;
      });
      this.readInfo = await service.getCharacteristic(INFO);
      this.control = await service.getCharacteristic(CONTROL);
      this.phase = await service.getCharacteristic(PHASE);
      signal?.throwIfAborted();
      // The first encrypted write allows Android to complete pairing before a long transfer.
      await this.control.writeValueWithResponse(Uint8Array.of(6));
      const status = await service.getCharacteristic(STATUS).catch(() => null);
      if (status?.properties?.notify) {
        status.addEventListener('characteristicvaluechanged', event => {
          if (this.#applyInfo(event.target.value)) this.onInfo?.();
        }, { signal: listeners.signal });
        await status.startNotifications().catch(() => {});
      }
      const info = await this.readInfo.readValue();
      signal?.throwIfAborted();
      if (!this.#applyInfo(info)) throw new Error('protocolError');
      return this.info;
    } catch (error) {
      if (!signal?.aborted) this.close();
      throw new Error(['protocolError', 'deviceService'].includes(error.message) ? error.message : 'connectionError');
    }
  }

  #applyInfo(data) {
    if (!data || data.byteLength !== 18 || data.getUint8(0) !== 2) return false;
    const pixels = data.getUint16(1, true), packet = data.getUint8(4), channels = data.getUint8(5);
    if (pixels < 1 || pixels > 512 || packet < 20 || packet > 244 || ![3, 4].includes(channels)) return false;
    this.info = { pixels, packet, powered: !!data.getUint8(3), max: data.getUint32(6, true),
      order: new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset + 14, channels)) };
    return true;
  }

  close() {
    this.#listeners?.abort();
    const connected = this.online;
    this.info = null;
    this.#indicatorPower = undefined;
    this.device?.gatt.disconnect();
    if (connected) this.onClose?.();
  }

  #serialize(action) {
    const operation = this.#queue.then(async () => {
      if (!this.online) throw new Error('disconnected');
      try { return await action(); } catch (error) {
        if (error.name === 'AbortError') throw error;
        if (['burstTiming', 'cameraTimeout', 'cameraChanged'].includes(error.message)) throw error;
        throw new Error(this.online ? 'bluetoothWrite' : 'disconnected');
      }
    });
    this.#queue = operation.catch(() => {});
    return operation;
  }

  #write(packet) { return this.control.writeValueWithResponse(packet); }

  #command(...bytes) { return this.#serialize(() => this.#write(Uint8Array.from(bytes))); }

  off() { return this.#command(1); }
  async #writePower(enabled) {
    await this.#write(Uint8Array.of(2, Number(enabled)));
    if (this.info) this.info.powered = enabled;
  }
  power(enabled) { return this.#serialize(() => this.#writePower(enabled)); }
  pixel(index) { return this.#serialize(() => this.#write(soloPixel(index, 192, 192, 192))); }
  play() { return this.#command(7); }
  pattern(mode, bit, inverse = false) { return this.#command(8, mode, bit, Number(inverse)); }
  async #startMeasurement() {
    await this.#write(Uint8Array.of(10));
    if (this.info) this.info.powered = true;
  }
  beginMeasurement() { return this.#serialize(() => this.#startMeasurement()); }
  endMeasurement() { return this.#command(11); }

  indicatePixel(index) {
    return this.#serialize(async () => {
      if (this.#indicatorPower === undefined) {
        this.#indicatorPower = this.info.powered;
        // The firmware clears measurement output if the BLE connection drops.
        await this.#startMeasurement();
      }
      await this.#write(soloPixel(index, 192, 0, 0));
    });
  }

  finishIndicator(index) {
    return this.#serialize(async () => {
      const powered = this.#indicatorPower;
      if (powered === undefined) return;
      try {
        if (index !== undefined) {
          await this.#write(soloPixel(index, 0, 192, 0));
          await new Promise(resolve => setTimeout(resolve, CONFIRM_FLASH_MS));
        }
      } finally {
        this.#indicatorPower = undefined;
        if (this.online) {
          try { await this.#write(Uint8Array.of(11)); }
          finally { if (!powered && this.online) await this.#writePower(false); }
        }
      }
    });
  }

  scene(effect, brightness, controls, order) {
    const positions = new Uint8Array(order.length * 2);
    const view = new DataView(positions.buffer);
    order.forEach((led, i) => view.setUint16(2 * i, led, true));
    return this.#transfer(Uint8Array.of(14, effect, brightness, ...controls, order.length & 255, order.length >> 8), positions);
  }

  updateScene(effect, brightness, controls) { return this.#command(15, effect, brightness, ...controls); }

  burst(period, states, onPhase, signal) {
    return this.#serialize(async () => {
      await this.phase.startNotifications();
      signal.throwIfAborted();
      let cleanup;
      const completion = new Promise((resolve, reject) => {
        let next = 0, busy = false, done = false;
        const abort = () => reject(signal.reason);
        const disconnect = () => reject(new Error('disconnected'));
        const timer = setTimeout(() => reject(new Error('burstTiming')), period * states + 5000);
        const phaseEvent = async event => {
          if (done) return;
          const phase = event.target.value.getUint8(0);
          if (phase === 255 && !busy && next === states) { done = true; resolve(); return; }
          if (busy || phase !== next || next >= states) {
            done = true;
            reject(new Error('burstTiming'));
            return;
          }
          busy = true;
          next++;
          try { await onPhase(phase); } catch (error) { done = true; reject(error); }
          finally { busy = false; }
        };
        this.phase.addEventListener('characteristicvaluechanged', phaseEvent);
        this.device.addEventListener('gattserverdisconnected', disconnect);
        signal.addEventListener('abort', abort, { once: true });
        cleanup = () => {
          done = true;
          clearTimeout(timer);
          this.phase.removeEventListener('characteristicvaluechanged', phaseEvent);
          this.device.removeEventListener('gattserverdisconnected', disconnect);
          signal.removeEventListener('abort', abort);
        };
      });
      try { await Promise.all([this.#write(Uint8Array.of(12, period & 255, period >> 8)), completion]); }
      finally { cleanup(); }
    });
  }

  frame(frame, previous) {
    if (frame.length !== this.info?.pixels * 4) throw new Error('pixelMismatch');
    if (previous?.length === frame.length) {
      const patch = [13];
      for (let offset = 0; offset < frame.length && patch.length <= this.info.packet; offset += 4) {
        const color = frame.subarray(offset, offset + 4);
        if (color.every((value, i) => previous[offset + i] === value)) continue;
        const pixel = offset / 4;
        patch.push(pixel & 255, pixel >> 8, ...color);
      }
      if (patch.length === 1) return Promise.resolve();
      if (patch.length <= this.info.packet && patch.length < frame.length + 1) {
        return this.#serialize(() => this.#write(Uint8Array.from(patch)));
      }
    }
    return this.#transfer(Uint8Array.of(4), frame);
  }

  upload(show, signal, progress) {
    if (show.length > this.info?.max) throw new Error('showTooLarge');
    const header = Uint8Array.of(5, 0, 0, 0, 0);
    new DataView(header.buffer).setUint32(1, show.length, true);
    return this.#transfer(header, show, signal, progress);
  }

  #transfer(header, data, signal, progress) {
    return this.#serialize(async () => {
      const size = this.info.packet;
      try {
        for (let offset = 0; offset < data.length;) {
          signal?.throwIfAborted();
          const prefix = offset ? Uint8Array.of(9) : header;
          const chunk = data.subarray(offset, offset + size - prefix.length);
          const packet = new Uint8Array(prefix.length + chunk.length);
          packet.set(prefix);
          packet.set(chunk, prefix.length);
          await this.#write(packet);
          offset += chunk.length;
          progress?.(offset, data.length);
        }
      } catch (error) {
        if (this.online) await this.#write(Uint8Array.of(6)).catch(() => {});
        throw error;
      }
    });
  }
}
