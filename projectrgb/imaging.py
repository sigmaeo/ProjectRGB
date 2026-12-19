"""Map camera coordinates to RGBW frames. Geometry never crosses the device link."""

from collections.abc import Sequence
from dataclasses import dataclass
import json
import math
from pathlib import Path
import tomllib

import numpy as np
from PIL import Image, ImageSequence

from .show import FRAME, HEADER, INHERIT, MAX_BYTES, MAX_MS, OP, PAUSE, Timing, integer, pack_show, script_ops, table


@dataclass(frozen=True)
class Mapping:
    width: int
    height: int
    points: tuple[tuple[float, float] | None, ...]

    def save(self, path: Path) -> None:
        content = {"version": 1, "width": self.width, "height": self.height, "points": self.points}
        path.write_text(json.dumps(content, indent=2, allow_nan=False) + "\n", encoding="utf-8")

    @classmethod
    def load(cls, path: Path) -> "Mapping":
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("version") != 1:
            raise ValueError("Unbekanntes Format der LED-Koordinaten")
        width = integer(data.get("width"), 2, 32768, "Kamerabreite")
        height = integer(data.get("height"), 2, 32768, "Kamerahöhe")
        points = data.get("points")
        if not isinstance(points, list) or not 1 <= len(points) <= 512:
            raise ValueError("points muss 1 bis 512 Positionen enthalten")
        parsed = []
        for index, point in enumerate(points):
            if point is None:
                parsed.append(None)
            elif (isinstance(point, list) and len(point) == 2 and
                  all(type(coord) in (int, float) and math.isfinite(coord) for coord in point) and
                  0 <= point[0] <= width - 1 and 0 <= point[1] <= height - 1):
                parsed.append(tuple(point))
            else:
                raise ValueError(f"LED {index}: ungültige Kamerakoordinate")
        return cls(width, height, tuple(parsed))


class ImageSampler:
    def __init__(self, mapping: Mapping, region: tuple[int, int, int, int] | None,
                 *, allow_missing: bool, white_extract: bool):
        left, top, width, height = region or (0, 0, mapping.width, mapping.height)
        if left < 0 or top < 0 or width < 2 or height < 2 or left + width > mapping.width or top + height > mapping.height:
            raise ValueError("Der Bildausschnitt muss innerhalb des Kamerabilds liegen und mindestens 2×2 Pixel groß sein")
        missing = [index for index, point in enumerate(mapping.points) if point is None]
        if missing and not allow_missing:
            raise ValueError(f"Kamerakoordinaten fehlen für LEDs {', '.join(map(str, missing))}. "
                             "Neu vermessen oder --allow-missing verwenden")
        self.pixels = len(mapping.points)
        self.white_extract = white_extract
        indices = []
        positions = []
        for index, point in enumerate(mapping.points):
            if point is not None:
                x, y = point
                if left <= x <= left + width - 1 and top <= y <= top + height - 1:
                    indices.append(index)
                    positions.append(((x - left) / (width - 1), (y - top) / (height - 1)))
        if not indices:
            raise ValueError("Der Bildausschnitt enthält keine vermessene LED")
        self.indices = np.asarray(indices, dtype=np.intp)
        self.positions = np.asarray(positions)

    def frame(self, image: Image.Image) -> bytes:
        rgba = image.convert("RGBA")
        background = Image.new("RGBA", rgba.size, (0, 0, 0, 255))
        rgb = np.asarray(Image.alpha_composite(background, rgba).convert("RGB"))
        x, y = (self.positions * [image.width - 1, image.height - 1]).T
        x0, y0 = x.astype(np.intp), y.astype(np.intp)
        x1 = np.minimum(x0 + 1, image.width - 1)
        y1 = np.minimum(y0 + 1, image.height - 1)
        fx, fy = (x - x0)[:, None], (y - y0)[:, None]
        top = rgb[y0, x0] * (1 - fx) + rgb[y0, x1] * fx
        bottom = rgb[y1, x0] * (1 - fx) + rgb[y1, x1] * fx
        sampled = np.rint(top * (1 - fy) + bottom * fy).astype(np.uint8)
        frame = np.zeros((self.pixels, 4), dtype=np.uint8)
        if self.white_extract:
            white = sampled.min(axis=1)
            frame[self.indices, 3] = white
            sampled -= white[:, None]
        frame[self.indices, :3] = sampled
        return frame.tobytes()


def images_to_show(sampler: ImageSampler, inputs: Sequence[Path], timing: Timing, *,
                   source_timing: bool = False, script: Path | None = None) -> bytes:
    if source_timing and script is not None:
        raise ValueError("--source-timing und --script schließen sich aus")
    frames = []
    ops = []
    for path in inputs:
        with Image.open(path) as image:
            for index, frame in enumerate(ImageSequence.Iterator(image)):
                if index == 0 and image.format == "PNG" and image.info.get("default_image"):
                    continue  # APNG can have a separate cover image before the timed frames.
                if source_timing:
                    duration = frame.info.get("duration") or timing.hold_ms
                    hold = integer(round(duration), 1, MAX_MS, "Bilddauer")
                    # The pause carries its fade time to the next show step, including across loop boundaries.
                    fade = INHERIT if timing.pause_ms else timing.fade_ms
                    ops.append((FRAME, len(frames), hold, fade))
                    if timing.pause_ms:
                        ops.append((PAUSE, timing.pause_ms, timing.fade_ms, 0))
                if HEADER.size + (len(frames) + 1) * 4 * sampler.pixels + len(ops) * OP.size > MAX_BYTES:
                    raise ValueError("Die Bildfolge ist größer als der verfügbare Show-Flash")
                frames.append(sampler.frame(frame))
    if script is not None:
        with script.open("rb") as source:
            spec = table(tomllib.load(source), {"script"}, "Skriptdatei")
        ops = script_ops(spec.get("script"), len(frames), timing)
    return pack_show(frames, sampler.pixels, timing, ops)
