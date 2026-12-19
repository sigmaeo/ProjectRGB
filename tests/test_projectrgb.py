from collections import deque
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np
from PIL import Image

from projectrgb.calibration import locate
from projectrgb.device import Device
from projectrgb.imaging import ImageSampler, Mapping, images_to_show
from projectrgb.show import END_REPEAT, FRAME, HEADER, INHERIT, OP, PAUSE, REPEAT, Timing, compile_toml, inspect_show


ROOT = Path(__file__).resolve().parents[1]


class ShowTest(unittest.TestCase):
    def test_examples_encode_timing_and_repeat(self):
        plain = compile_toml(ROOT / "examples/alle-frames.toml")
        self.assertEqual(inspect_show(plain), (100, 3))
        self.assertEqual(HEADER.unpack_from(plain)[4:9], (0, 1500, 600, 1000, 1))

        scripted = compile_toml(ROOT / "examples/ablauf.toml")
        self.assertEqual(inspect_show(scripted), (100, 10))
        count = HEADER.unpack_from(scripted)[4]
        ops = list(OP.iter_unpack(scripted[HEADER.size:HEADER.size + count * OP.size]))
        self.assertEqual(ops, [
            (REPEAT, 10, 0, 0), (FRAME, 0, 3000, INHERIT), (FRAME, 1, 2000, 1000),
            (FRAME, 2, 1000, 1000), (END_REPEAT, 0, 0, 0), (FRAME, 9, 10000, 1000), (PAUSE, 10000, 1000, 0),
        ])
        with self.assertRaisesRegex(ValueError, "Prüfsumme"):
            inspect_show(scripted[:-1] + bytes([scripted[-1] ^ 1]))

    def test_upload_sends_only_requested_block(self):
        data = compile_toml(ROOT / "examples/alle-frames.toml")
        responses = deque([b"OK protocol=1 pixels=100 max=1306624\n", b"READY 1024\n", b"READY 212\n", b"OK\n"])
        writes = []
        device = Device(writes.append, lambda _: responses.popleft())
        self.assertEqual(device.upload(data), 3)
        self.assertEqual(writes, [b"INFO\n", b"UPLOAD 1236\n", data[:1024], data[1024:]])


class ImagingTest(unittest.TestCase):
    def test_detect_single_source_and_reject_ambiguous_measurement(self):
        dark = np.full((80, 120, 3), 24, dtype=np.uint8)
        lit = dark.copy()
        lit[32:37, 51:56, 1] = 220
        x, y = locate(dark, lit, 18)
        self.assertAlmostEqual(x, 53)
        self.assertAlmostEqual(y, 34)
        lit[52:57, 91:96, 1] = 220
        self.assertIsNone(locate(dark, lit, 18))
        self.assertIsNone(locate(dark, dark, 18))

    def test_region_interpolation_transparency_and_white_channel(self):
        mapping = Mapping(11, 11, ((1, 1), (5, 5), (9, 9), (0, 0), None))
        sampler = ImageSampler(mapping, (1, 1, 9, 9), allow_missing=True, white_extract=True)
        image = Image.new("RGBA", (2, 2))
        image.putdata([(200, 150, 100, 255), (0, 100, 0, 255), (100, 0, 0, 255), (255, 255, 255, 0)])
        self.assertEqual(sampler.frame(image), bytes([100, 50, 0, 100, 50, 37, 0, 25]) + bytes(12))

    def test_apng_cover_and_per_frame_durations(self):
        with TemporaryDirectory() as workdir:
            path = Path(workdir) / "test.png"
            cover = Image.new("RGB", (6, 6), "white")
            red = Image.new("RGB", (6, 6), "red")
            blue = Image.new("RGB", (6, 6), "blue")
            cover.save(path, save_all=True, default_image=True, append_images=[red, blue], duration=[80, 140])
            sampler = ImageSampler(Mapping(6, 6, ((2, 2),)), None, allow_missing=False, white_extract=False)
            data = images_to_show(sampler, [path], Timing(pause_ms=50, fade_ms=10), source_timing=True)

        self.assertEqual(inspect_show(data), (1, 2))
        self.assertEqual(list(OP.iter_unpack(data[HEADER.size:-8])), [
            (FRAME, 0, 80, INHERIT), (PAUSE, 50, 10, 0), (FRAME, 1, 140, INHERIT), (PAUSE, 50, 10, 0),
        ])
        self.assertEqual(data[-8:], bytes.fromhex("ff0000000000ff00"))
