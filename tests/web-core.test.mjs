import assert from 'node:assert/strict';
import { test } from 'node:test';
import { address, hexToHsv, hsvToHex, locatePoint, sampleFrame, validateMapping } from '../docs/core.mjs';

test('local network addresses and device names are normalized', () => {
  assert.equal(address(' 192.168.10.8:80 '), '192.168.10.8:80');
  assert.equal(address('ProjectRGB-NanoC6.LOCAL'), 'projectrgb-nanoc6.local');
  for (const host of ['https://192.168.10.8', '8.8.8.8', '192.168.10.256', 'evil.example', '10.0.0.1:0']) {
    assert.throws(() => address(host), /addressError/);
  }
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
