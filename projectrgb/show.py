"""Compile human-editable TOML to the little-endian RGS1 file on the ESP."""

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
import re
import struct
import tomllib
import zlib

MAX_BYTES = 0x140000 - 0x1000
MAX_MS = 86_400_000
MAX_OPS = 65_535
MAX_DEPTH = 8
INHERIT = 0xFFFFFFFF
FRAME, PAUSE, REPEAT, END_REPEAT = 1, 2, 3, 4
HEADER = struct.Struct("<4sHH7I")
OP = struct.Struct("<4I")
Instruction = tuple[int, int, int, int]


def integer(value, minimum: int, maximum: int, name: str) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{name} muss eine Ganzzahl von {minimum} bis {maximum} sein")
    return value


def boolean(value, name: str) -> bool:
    if type(value) is not bool:
        raise ValueError(f"{name} muss true oder false sein")
    return value


def table(value, keys: set[str], name: str) -> dict:
    if not isinstance(value, dict):
        raise ValueError(f"{name} muss eine TOML-Tabelle sein")
    if extra := value.keys() - keys:
        raise ValueError(f"Unbekannte Felder in {name}: {', '.join(sorted(extra))}")
    return value


@dataclass(frozen=True)
class Timing:
    hold_ms: int = 1000
    fade_ms: int = 0
    pause_ms: int = 0
    loop: bool = True

    @classmethod
    def from_table(cls, spec) -> "Timing":
        return cls(**table(spec, {"hold_ms", "fade_ms", "pause_ms", "loop"}, "playback"))

    def __post_init__(self):
        integer(self.hold_ms, 1, MAX_MS, "hold_ms")
        integer(self.fade_ms, 0, MAX_MS, "fade_ms")
        integer(self.pause_ms, 0, MAX_MS, "pause_ms")
        boolean(self.loop, "loop")


def color(value: str) -> bytes:
    if not isinstance(value, str) or not re.fullmatch(r"#?(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})", value):
        raise ValueError(f"Ungültige Farbe {value!r} (erwartet RRGGBB oder RRGGBBWW)")
    return bytes.fromhex(value.removeprefix("#")).ljust(4, b"\x00")


def encode_frame(spec, pixels: int) -> bytes:
    frame = table(spec, {"fill", "colors", "pixels"}, "frames")
    if "colors" in frame:
        if "fill" in frame:
            raise ValueError("Ein Frame kann entweder colors oder fill enthalten")
        values = frame["colors"]
        if not isinstance(values, list) or len(values) != pixels:
            raise ValueError(f"colors muss genau {pixels} Farben enthalten")
        result = bytearray(b"".join(map(color, values)))
    else:
        result = bytearray(color(frame.get("fill", "000000")) * pixels)
    overrides = frame.get("pixels", {})
    if not isinstance(overrides, dict):
        raise ValueError("frames.pixels muss eine Tabelle mit LED-Indizes sein")
    for key, value in overrides.items():
        if not re.fullmatch(r"0|[1-9][0-9]{0,2}", key):
            raise ValueError(f"Ungültiger LED-Index {key!r}")
        index = 4 * integer(int(key), 0, pixels - 1, "LED-Index")
        result[index:index + 4] = color(value)
    return bytes(result)


def script_ops(steps, frame_count: int, timing: Timing) -> list[Instruction]:
    ops: list[Instruction] = []

    def compile_steps(block, depth: int) -> bool:
        if not isinstance(block, list) or not block:
            raise ValueError("Ein Skriptblock braucht mindestens einen Schritt")
        has_duration = False
        for step in block:
            if not isinstance(step, dict):
                raise ValueError("Ein Skriptschritt muss eine Tabelle sein")
            if "show" in step:
                table(step, {"show", "hold_ms", "fade_ms"}, "show")
                index = integer(step["show"], 1, frame_count, "show") - 1
                hold = integer(step.get("hold_ms", timing.hold_ms), 1, MAX_MS, "hold_ms")
                fade = integer(step["fade_ms"], 0, MAX_MS, "fade_ms") if "fade_ms" in step else INHERIT
                ops.append((FRAME, index, hold, fade))
                has_duration = True
            elif "pause_ms" in step:
                table(step, {"pause_ms", "fade_ms"}, "pause")
                duration = integer(step["pause_ms"], 0, MAX_MS, "pause_ms")
                fade = integer(step.get("fade_ms", timing.fade_ms), 0, MAX_MS, "fade_ms")
                ops.append((PAUSE, duration, fade, 0))
                has_duration |= duration > 0
            elif "repeat" in step:
                table(step, {"repeat", "steps"}, "repeat")
                if depth == MAX_DEPTH:
                    raise ValueError(f"Wiederholungen sind bis zu {MAX_DEPTH}-fach verschachtelbar")
                count = integer(step["repeat"], 1, 65535, "repeat")
                ops.append((REPEAT, count, 0, 0))
                if not compile_steps(step.get("steps"), depth + 1):
                    raise ValueError("Eine Wiederholung braucht einen Frame oder eine positive Pause")
                ops.append((END_REPEAT, 0, 0, 0))
                has_duration = True
            else:
                raise ValueError("Erwartet show, pause_ms oder repeat im Skriptschritt")
            if len(ops) > MAX_OPS:
                raise ValueError(f"Das Skript darf höchstens {MAX_OPS} Anweisungen enthalten")
        return has_duration

    if not compile_steps(steps, 0):
        raise ValueError("Das Skript braucht einen Frame oder eine positive Pause")
    return ops


def pack_show(frames: Sequence[bytes], pixels: int, timing: Timing,
              ops: Sequence[Instruction] = ()) -> bytes:
    integer(pixels, 1, 512, "pixels")
    if not frames or any(len(frame) != 4 * pixels for frame in frames):
        raise ValueError(f"Die Show braucht vollständige Frames mit je {pixels} RGBW-Farben")
    if len(ops) > MAX_OPS or HEADER.size + len(ops) * OP.size + len(frames) * 4 * pixels > MAX_BYTES:
        raise ValueError(f"Show überschreitet die Flash-Grenze von {MAX_BYTES} Bytes")
    header = HEADER.pack(b"RGS1", 1, pixels, len(frames), len(ops), timing.hold_ms, timing.fade_ms,
                         timing.pause_ms, int(timing.loop), 0)
    payload = b"".join(OP.pack(*op) for op in ops) + b"".join(frames)
    crc = zlib.crc32(payload, zlib.crc32(header[:-4]))
    return header[:-4] + struct.pack("<I", crc) + payload


def inspect_show(data: bytes) -> tuple[int, int]:
    if not HEADER.size <= len(data) <= MAX_BYTES:
        raise ValueError("Ungültige RGS1-Dateigröße")
    magic, version, pixels, frames, ops, hold, fade, pause, loop, crc = HEADER.unpack_from(data)
    if magic != b"RGS1" or version != 1:
        raise ValueError("Erwartet eine RGS1-Datei (TOML zuerst mit compile umwandeln)")
    integer(pixels, 1, 512, "pixels")
    integer(hold, 1, MAX_MS, "hold_ms")
    integer(fade, 0, MAX_MS, "fade_ms")
    integer(pause, 0, MAX_MS, "pause_ms")
    if not frames or ops > MAX_OPS or loop > 1 or len(data) != HEADER.size + ops * OP.size + frames * 4 * pixels:
        raise ValueError("Inkonsistenter RGS1-Header")
    if crc != zlib.crc32(data[HEADER.size:], zlib.crc32(data[:HEADER.size - 4])):
        raise ValueError("RGS1-Prüfsumme stimmt nicht")
    return pixels, frames


def compile_toml(path: Path) -> bytes:
    with path.open("rb") as source:
        spec = table(tomllib.load(source), {"pixels", "playback", "frames", "script"}, "Show")
    pixels = integer(spec.get("pixels", 100), 1, 512, "pixels")
    timing = Timing.from_table(spec.get("playback", {}))
    frames = spec.get("frames")
    if not isinstance(frames, list) or not frames:
        raise ValueError("Mindestens ein [[frames]]-Block wird benötigt")
    if HEADER.size + len(frames) * 4 * pixels > MAX_BYTES:
        raise ValueError("Zu viele Frames für den Flash")
    ops = script_ops(spec["script"], len(frames), timing) if "script" in spec else ()
    return pack_show([encode_frame(frame, pixels) for frame in frames], pixels, timing, ops)
