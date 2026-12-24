import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hexToHsv, hsvToHex, locatePoint, sampleFrame, validateMapping } from '../docs/core.mjs';
import { FastDecoder, combineCameraFrames, cropPixels, fillMissingPoints, resizeCrop } from '../docs/mapping.mjs';
import { animationDocument, filename, packShow, validateAnimation } from '../docs/animation.mjs';
import { BLE_SERVICE, NanoLink } from '../docs/ble.mjs';
import { colormapFrame, sceneOrder } from '../docs/scenes.mjs';
import { colormaps } from '../docs/scilab-colormaps.mjs';

test('scene order follows mapped axes or strip indices and colormaps leave unmapped LEDs dark', () => {
  const map = { points: [[9, 6], null, [2, 1], [4, 8]] };
  assert.deepEqual(sceneOrder(4, map, 'vertical', false), [3, 0, 2]);
  assert.deepEqual(sceneOrder(4, map, 'horizontal', true), [0, 3, 2]);
  assert.deepEqual(sceneOrder(4, null, 'strip', true), [3, 2, 1, 0]);
  assert.throws(() => sceneOrder(4, null, 'vertical', false), /mappingRequired/);
  assert.throws(() => sceneOrder(5, map, 'horizontal', false), /pixelMismatch/);
  assert.equal(new Set(colormaps.map(map => map.name)).size, 54);
  assert.equal(colormaps.some(map => map.name === 'parula'), false);
  const autumn = colormaps.find(map => map.name === 'autumn');
  assert.deepEqual([...colormapFrame(autumn, [3, 0, 2], 4, 50)],
    [128, 64, 0, 0, 0, 0, 0, 0, 128, 128, 0, 0, 128, 0, 0, 0]);
  const flag = colormaps.find(map => map.name === 'flag');
  const frame = colormapFrame(flag, [0, 1, 2, 3, 4], 5, 100);
  assert.deepEqual([...frame.slice(0, 4)], [...frame.slice(16)]);
});

test('samples independent RGBW pixels and composites image alpha onto black', () => {
  const map = validateMapping({ version: 1, width: 9, height: 9, points: [[0, 0], [4, 4], null, [8, 8]] });
  const picture = { width: 2, height: 2, data: Uint8Array.of(240, 0, 0, 255, 0, 240, 0, 255, 0, 0, 240, 128, 255, 255, 255, 0) };
  assert.deepEqual([...sampleFrame(picture, map)], [240, 0, 0, 0, 60, 60, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.throws(() => validateMapping({ ...map, points: [[9, 0]] }), /mappingInvalid/);
});

test('finds an individual LED and rejects two equally bright spots', () => {
  const width = 90, height = 60;
  const dark = new Uint8Array(width * height * 4).fill(20);
  const lit = dark.slice();
  function light(x, y) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) lit[((y + dy) * width + x + dx) * 4 + 1] = 230;
    }
  }
  light(21, 17);
  assert.deepEqual(locatePoint(dark, lit, width, height, 20), [21, 17]);
  light(50, 37);
  assert.equal(locatePoint(dark, lit, width, height, 20), null);
  assert.equal(locatePoint(dark, dark, width, height, 20), null);
});

test('the color picker converts HSV and RGB consistently', () => {
  for (const hex of ['#FFFFFF', '#52F49D', '#F6CD5A', '#000000', '#0000FF', '#FF007F']) {
    assert.equal(hsvToHex(...hexToHsv(hex)), hex);
  }
  assert.deepEqual(hexToHsv('#808080', 35), [35, 0, 128 / 255]);
});

test('crop clamps corner movements and turns normalized coordinates into a pixel rectangle', () => {
  const crop = resizeCrop({ left: 0, top: 0, right: 1, bottom: 1 }, 'nw', .25, .1);
  assert.deepEqual(cropPixels(resizeCrop(crop, 'se', .85, .8), 800, 600), { x: 200, y: 60, width: 480, height: 420 });
  assert.deepEqual(combineCameraFrames([Uint8Array.of(10, 250), Uint8Array.of(14, 3)]), Uint8ClampedArray.of(12, 127));
  assert.deepEqual(combineCameraFrames([Uint8Array.of(10), Uint8Array.of(200), Uint8Array.of(13)]), Uint8ClampedArray.of(13));
});

test('mapping spaces missing LEDs between measured points and extends both ends', () => {
  const measured = [null, null, [8, 16], null, null, null, [12, 24], [14, 24], null, null];
  assert.deepEqual(fillMissingPoints(measured, 25, 30),
    [[0, 0], [4, 8], [8, 16], [9, 18], [10, 20], [11, 22], [12, 24], [14, 24], [16, 24], [18, 24]]);
  assert.equal(measured.filter(Boolean).length, 3);
  assert.deepEqual(fillMissingPoints([[1, 1], null, [2, 4]], 5, 6), [[1, 1], [1.5, 2.5], [2, 4]]);
});

test('mapping keeps end estimates in the crop and requires two measured points', () => {
  const points = fillMissingPoints([null, null, [4, 4], [6, 8], null, null], 11, 13);
  assert.deepEqual(points, [[2, 0], [3, 2], [4, 4], [6, 8], [7, 10], [8, 12]]);
  assert.deepEqual(validateMapping({ version: 1, width: 11, height: 13, points }).points, points);
  assert.deepEqual(fillMissingPoints([null, [1, 2], null], 5, 6), [null, [1, 2], null]);
  assert.deepEqual(fillMissingPoints([null, null], 5, 6), [null, null]);
});

test('both Gray-code modes identify neighboring IDs and leave ambiguous reflections unmapped', () => {
  const width = 64, height = 50;
  const points = [[10, 12], [15, 12], [31, 31], [46, 22], [46, 34]];
  const ids = [1, 2, 3, 4, 4];
  const image = (colors = () => null) => {
    const data = new Uint8ClampedArray(width * height * 4).fill(20);
    points.forEach(([x, y], i) => {
      const color = colors(ids[i]);
      if (!color) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) data.set(color, ((y + dy) * width + x + dx) * 4);
    });
    return data;
  };
  const white = [220, 210, 230], red = [210, 40, 35], green = [55, 215, 30];
  for (const colored of [false, true]) {
    const decoder = new FastDecoder(image(), image(() => white), width, height, 4, 20);
    for (let bit = 0; bit < 3; bit++) {
      const on = id => ((id ^ (id >> 1)) >> bit) & 1;
      const state = image(id => on(id) ? colored ? red : white : colored ? green : null);
      decoder.bit(bit, state, colored ? image(id => on(id) ? green : red) : null);
    }
    assert.deepEqual(decoder.points(), [...points.slice(0, 3), null]);
  }
});

test('animation export retains source images and encodes timings in RGS1 playback order', () => {
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const timings = [{ image, hold: 3000, fade: 500, pause: 125 }, { image, hold: 2000, fade: 250, pause: 0 }];
  assert.deepEqual(validateAnimation(animationDocument(timings, true)).frames, timings);
  const bytes = packShow([Uint8Array.of(1, 2, 3, 0), Uint8Array.of(4, 5, 6, 0)], 1, timings, true);
  const view = new DataView(bytes.buffer);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), 'RGS1');
  assert.deepEqual(Array.from({ length: 12 }, (_, i) => view.getUint32(36 + i * 4, true)), [1, 0, 3000, 250, 2, 125, 500, 0, 1, 1, 2000, 500]);
  assert.equal(view.getUint32(28, true), 1);
  assert.equal(filename(new Date(2026, 11, 20, 1, 56, 0), 'RGBFrame', 'png'), '2026.12.20_01.56.00_RGBFrame.png');
});

test('BLE uploads fit the negotiated packet size and preserve the original byte stream', async () => {
  const link = new NanoLink();
  link.device = { gatt: { connected: true } };
  link.info = { packet: 20, pixels: 25, max: 4096 };
  const packets = [];
  link.control = { writeValueWithResponse: async data => packets.push(data.slice()) };
  const source = Uint8Array.from({ length: 70 }, (_, i) => i);
  await link.upload(source);
  assert(packets.every(packet => packet.length <= 20));
  assert.deepEqual([...packets[0].slice(0, 5)], [5, 70, 0, 0, 0]);
  assert.deepEqual(packets.slice(1).map(packet => packet[0]), [9, 9, 9]);
  assert.deepEqual([...packets[0].slice(5), ...packets.slice(1).flatMap(packet => [...packet.slice(1)])], [...source]);
  packets.length = 0;
  const previous = new Uint8Array(100);
  const changed = previous.slice();
  changed.set([255, 0, 0, 0], 24);
  await link.frame(changed, previous);
  assert.deepEqual(packets.map(packet => [...packet]), [[13, 6, 0, 255, 0, 0, 0]]);
  packets.length = 0;
  const order = Array.from({ length: 25 }, (_, i) => 500 - i);
  await link.scene(2, 60, [42, 48, 36], order);
  await link.updateScene(2, 75, [42, 48, 36]);
  assert(packets.every(packet => packet.length <= 20));
  assert.deepEqual([...packets[0].slice(0, 8)], [14, 2, 60, 42, 48, 36, 25, 0]);
  assert.deepEqual([...packets[0].slice(8), ...packets.slice(1, -1).flatMap(packet => [...packet.slice(1)])],
    order.flatMap(index => [index & 255, index >> 8]));
  assert.deepEqual([...packets.at(-1)], [15, 2, 75, 42, 48, 36]);
});

test('BLE correction isolates one red LED and queues green, blackout and power restoration before the next selection', async () => {
  const link = new NanoLink();
  link.device = { gatt: { connected: true } };
  link.info = { powered: false };
  const packets = [];
  link.control = { writeValueWithResponse: async data => packets.push([...data]) };
  const select = link.indicatePixel(257);
  const confirm = link.finishIndicator(257);
  const selectAgain = link.indicatePixel(3);
  const cancel = link.finishIndicator();
  await Promise.all([select, confirm, selectAgain, cancel]);
  assert.deepEqual(packets, [
    [10], [3, 1, 1, 192, 0, 0, 0, 1], [3, 1, 1, 0, 192, 0, 0, 1], [11], [2, 0],
    [10], [3, 3, 0, 192, 0, 0, 0, 1], [11], [2, 0],
  ]);
  assert.equal(link.info.powered, false);
});

test('BLE discovery also accepts the advertised name and carries button changes to the app', async t => {
  const chooser = [];
  const status = new EventTarget();
  const bytes = Uint8Array.of(2, 100, 0, 1, 20, 3, 0, 0, 16, 0, 1, 0, 0, 0, 82, 71, 66, 0);
  status.properties = { notify: true };
  status.startNotifications = async () => status;
  status.readValue = async () => new DataView(bytes.buffer);
  const device = new EventTarget();
  device.id = 'remembered-device';
  device.gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    disconnect() { this.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); },
    async getPrimaryService(uuid) {
      assert.equal(uuid, BLE_SERVICE);
      return { getCharacteristic: async id => ['2', '5'].includes(id[7]) ? status : { writeValueWithResponse: async () => {} } };
    },
  };
  const original = Object.getOwnPropertyDescriptor(navigator, 'bluetooth');
  Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: {
    async requestDevice(options) { chooser.push(options); return device; },
    async getDevices() { return [device]; },
  } });
  t.after(() => { if (original) Object.defineProperty(navigator, 'bluetooth', original); else delete navigator.bluetooth; });

  let notified = false;
  const link = new NanoLink(null, () => { notified = true; });
  await link.open();
  assert.deepEqual(chooser[0].filters[0], { services: [BLE_SERVICE] });
  assert(chooser[0].filters.some(filter => filter.namePrefix === 'RGB-Nano'));
  assert.equal(link.info.powered, true);
  bytes[3] = 0;
  status.value = new DataView(bytes.buffer);
  status.dispatchEvent(new Event('characteristicvaluechanged'));
  assert.equal(link.info.powered, false);
  assert.equal(notified, true);
  link.close();
  const last = new NanoLink();
  await assert.rejects(last.openLast('missing-device'), /lastNanoChooser/);
  assert.equal((await last.openLast(device.id)).pixels, 100);
  assert.equal(chooser.length, 1);
  last.close();
  await new NanoLink().open(true);
  assert.deepEqual(chooser[1], { acceptAllDevices: true, optionalServices: [BLE_SERVICE] });
});
