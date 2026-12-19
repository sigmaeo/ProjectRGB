"""Locate one lit LED at a time in a fixed USB camera view."""

from collections import deque
from contextlib import suppress
from pathlib import Path
from threading import Condition, Event, Thread
import time

import cv2
import numpy as np

from .device import Device, DeviceError
from .imaging import Mapping


class Camera:
    def __init__(self, index: int, backend: int, width: int | None, height: int | None, exposure: float | None):
        self.capture = cv2.VideoCapture(index, backend)
        if not self.capture.isOpened():
            self.capture.release()
            raise RuntimeError(f"Kamera {index} konnte nicht geöffnet werden")
        if width:
            self.capture.set(cv2.CAP_PROP_FRAME_WIDTH, width)
        if height:
            self.capture.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
        if exposure is not None:
            if not self.capture.set(cv2.CAP_PROP_AUTO_EXPOSURE, 0.25):
                # DirectShow drivers may use 0 for manual exposure.
                self.capture.set(cv2.CAP_PROP_AUTO_EXPOSURE, 0)
            if not self.capture.set(cv2.CAP_PROP_EXPOSURE, exposure):
                self.capture.release()
                raise RuntimeError("Dieser Kameratreiber akzeptiert --exposure nicht")
        self.condition = Condition()
        self.stop = Event()
        self.frames: deque[tuple[float, np.ndarray]] = deque(maxlen=8)
        self.failed = False
        self.thread = Thread(target=self._read, daemon=True)

    def __enter__(self) -> "Camera":
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop.set()
        self.thread.join(timeout=2)

    def _read(self) -> None:
        try:
            while not self.stop.is_set():
                valid, image = self.capture.read()
                if not valid or image is None:
                    break
                with self.condition:
                    self.frames.append((time.monotonic(), image))
                    self.condition.notify_all()
        finally:
            self.capture.release()
            with self.condition:
                self.failed = True
                self.condition.notify_all()

    def sample(self, settle: float, count: int) -> np.ndarray:
        # A continuous reader drains stale camera buffers while the LEDs settle.
        after = time.monotonic() + settle
        deadline = after + 4
        collected = []
        with self.condition:
            while len(collected) < count:
                for stamp, image in self.frames:
                    if stamp > after:
                        collected.append(image)
                        after = stamp
                        if len(collected) == count:
                            break
                if len(collected) == count:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0 or self.failed:
                    raise RuntimeError("Kamera liefert keine neuen Bilder")
                self.condition.wait(remaining)
        if count == 1:
            return collected[0]
        return np.median(np.stack(collected), axis=0).astype(np.uint8)


def locate(dark: np.ndarray, lit: np.ndarray, min_signal: int) -> tuple[float, float] | None:
    if dark.shape != lit.shape:
        raise RuntimeError("Die Kameraauflösung hat sich während der Messung geändert")
    brighter = np.maximum(lit.astype(np.int16) - dark, 0).max(axis=2).astype(np.uint8)
    signal = cv2.GaussianBlur(brighter, (5, 5), 0)
    peak = int(signal.max())
    if peak < min_signal:
        return None
    threshold = max(min_signal * 0.55, peak * 0.35)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(np.uint8(signal >= threshold))
    max_area = max(25, signal.size // 50)
    # Discard noise specks and large changes from camera exposure or ambient light.
    weights = np.bincount(labels.ravel(), weights=signal.ravel(), minlength=count)
    candidates = sorted((i for i in range(1, count) if 3 <= stats[i, cv2.CC_STAT_AREA] <= max_area),
                        key=lambda i: weights[i], reverse=True)
    if not candidates or (len(candidates) > 1 and weights[candidates[1]] >= 0.55 * weights[candidates[0]]):
        return None
    best = candidates[0]
    x, y, width, height, _ = stats[best]
    region = np.s_[y:y + height, x:x + width]
    yy, xx = np.nonzero(labels[region] == best)
    brightness = signal[y + yy, x + xx]
    if brightness.max() < min_signal:
        return None
    return float(x + np.average(xx, weights=brightness)), float(y + np.average(yy, weights=brightness))


def calibrate(device: Device, camera: Camera, flash: bytes, *, settle: float, samples: int,
              min_signal: int, preview: Path | None, progress=print) -> Mapping:
    pixels = int(device.info()["pixels"])
    points = []
    dark = None
    try:
        for index in range(pixels):
            device.off()
            dark = camera.sample(max(settle, 0.75) if not index else settle, samples)
            device.pixel(index, flash, solo=True)
            lit = camera.sample(settle, samples)
            point = locate(dark, lit, min_signal)
            points.append(point)
            if point is None:
                progress(f"LED {index}: kein eindeutiger Lichtpunkt")
            elif (index + 1) % 10 == 0 or index + 1 == pixels:
                progress(f"{index + 1}/{pixels} LEDs vermessen")
    finally:
        with suppress(DeviceError, OSError):
            device.off()

    height, width = dark.shape[:2]
    if preview:
        overlay = dark.copy()
        for index, point in enumerate(points):
            if point is not None:
                position = tuple(round(axis) for axis in point)
                cv2.circle(overlay, position, 4, (0, 255, 0), 1)
                cv2.putText(overlay, str(index), (position[0] + 4, position[1] - 4),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.35, (0, 255, 0), 1, cv2.LINE_AA)
        suffix = preview.suffix.lower()
        if suffix not in {".png", ".jpg", ".jpeg"}:
            raise ValueError("Die Kameravorschau braucht die Endung .png oder .jpg")
        ok, image = cv2.imencode(suffix, overlay)
        if not ok:
            raise RuntimeError("Kameravorschau konnte nicht kodiert werden")
        preview.write_bytes(image.tobytes())
    return Mapping(width, height, tuple(points))
