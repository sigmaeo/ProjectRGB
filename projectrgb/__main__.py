"""Command line for authoring, transferring and calibrating ProjectRGB shows."""

import argparse
from getpass import getpass
import math
from pathlib import Path
import re
import secrets
import sys

from .device import TCP_PORT, DeviceError, connect
from .show import HEADER, OP, Timing, color, compile_toml, inspect_show, integer


def connection_options(parser, *, required: bool = True) -> None:
    transport = parser.add_mutually_exclusive_group(required=required)
    transport.add_argument("--usb", metavar="COM7", help="USB-Serial-Port des NanoC6")
    transport.add_argument("--host", metavar="IP", help="WLAN-IP des NanoC6")
    parser.add_argument("--tcp-port", type=int, default=TCP_PORT, help=f"TCP-Port (Standard {TCP_PORT})")
    parser.add_argument("--token", help="WLAN-Token, alternativ PROJECTRGB_TOKEN")


def device_link(args):
    return connect(usb=args.usb, host=args.host, token=args.token,
                   port=integer(args.tcp_port, 1, 65535, "TCP-Port"))


def save_show(args, data: bytes) -> None:
    pixels, frames = inspect_show(data)
    args.output.write_bytes(data)
    print(f"{args.output} gespeichert · {frames} Frames, {pixels} LEDs, {len(data)} Bytes")
    if args.usb or args.host:
        with device_link(args) as device:
            device.upload(data)
        print("Übertragen und gestartet")


def build_images(args) -> None:
    from .imaging import ImageSampler, Mapping, images_to_show

    mapping = Mapping.load(args.mapping)
    sampler = ImageSampler(mapping, args.region, allow_missing=args.allow_missing, white_extract=args.white_extract)
    timing = Timing(args.hold_ms, args.fade_ms, args.pause_ms, not args.once)
    save_show(args, images_to_show(sampler, args.images, timing, source_timing=args.source_timing, script=args.script))


def measure(args) -> int:
    import cv2

    from .calibration import Camera, calibrate

    if not math.isfinite(args.settle_ms) or not 0 <= args.settle_ms <= 3000:
        raise ValueError("--settle-ms muss zwischen 0 und 3000 liegen")
    samples = integer(args.samples, 1, 8, "--samples")
    signal = integer(args.min_signal, 1, 255, "--min-signal")
    backends = {"auto": cv2.CAP_ANY, "dshow": cv2.CAP_DSHOW, "msmf": cv2.CAP_MSMF}
    flash = color(args.color)
    if not any(flash):
        raise ValueError("Die Messfarbe muss leuchten")
    with Camera(args.camera, backends[args.backend], args.width, args.height, args.exposure) as camera:
        with device_link(args) as device:
            if not any(flash[:3]) and "W" not in device.info().get("order", ""):
                raise ValueError("Die Messfarbe braucht RGB-Anteile für eine RGB-Kette")
            mapping = calibrate(device, camera, flash, settle=args.settle_ms / 1000, samples=samples,
                                min_signal=signal, preview=args.preview)
    mapping.save(args.output)
    found = sum(point is not None for point in mapping.points)
    print(f"{found}/{len(mapping.points)} LED-Positionen in {args.output} gespeichert")
    return 0 if found == len(mapping.points) else 2


def wifi(args) -> None:
    with connect(usb=args.usb) as device:
        if args.action == "wifi-off":
            device.command("WIFI_OFF")
        else:
            ssid = args.ssid.encode("utf-8")
            if not 1 <= len(ssid) <= 32 or b"\x00" in ssid:
                raise ValueError("Die SSID braucht 1 bis 32 Bytes in UTF-8")
            password = b"" if args.open else getpass("WLAN-Passwort: ").encode("utf-8")
            if not args.open and (b"\x00" in password or not 8 <= len(password) <= 64 or
                                  (len(password) == 64 and not re.fullmatch(rb"[0-9a-fA-F]{64}", password))):
                raise ValueError("Das WLAN-Passwort braucht 8 bis 63 Bytes oder einen PSK mit 64 Hexzeichen")
            token = secrets.token_urlsafe(24)
            device.command(f"WIFI {ssid.hex()} {password.hex() or '-'} {token}")
            print(f"WLAN-Token: {token}")
    print("Gespeichert. NanoC6 neu starten und danach die IP per info über USB abfragen.")


def run_device(args) -> None:
    with device_link(args) as device:
        if args.action == "info":
            print(" ".join(f"{key}={value}" for key, value in device.info().items()))
        elif args.action == "upload":
            count = device.upload(args.file.read_bytes())
            print(f"{count} Frames übertragen und gestartet")
        elif args.action == "pixel":
            device.pixel(integer(args.index, 0, 511, "LED-Index"), color(args.color), solo=args.solo)
        elif args.action == "fill":
            device.live(color(args.color) * int(device.info()["pixels"]))
        elif args.action == "live":
            data = args.file.read_bytes()
            pixels, frames = inspect_show(data)
            device_pixels = int(device.info()["pixels"])
            if pixels != device_pixels:
                raise ValueError(f"Datei hat {pixels} LEDs, ESP erwartet {device_pixels}")
            index = integer(args.frame, 1, frames, "Frame") - 1
            offset = HEADER.size + HEADER.unpack_from(data)[4] * OP.size + index * pixels * 4
            device.live(data[offset:offset + pixels * 4])
        else:
            device.command(args.action.upper())


def cli() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="ProjectRGB · NanoC6-Lichterkette steuern, vermessen und bespielen")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("ports", help="Serielle Ports für USB anzeigen")

    compile_cmd = commands.add_parser("compile", help="Eine TOML-Show kompilieren")
    compile_cmd.add_argument("source", type=Path)
    compile_cmd.add_argument("-o", "--output", type=Path, required=True)
    connection_options(compile_cmd, required=False)

    for action, description in {
        "info": "Hardware, Show und IP anzeigen",
        "upload": "Eine RGS1-Datei speichern und abspielen",
        "live": "Einen Frame einer RGS1-Datei direkt anzeigen",
        "pixel": "Einzelne LED live setzen",
        "fill": "Alle LEDs mit einer Farbe füllen",
        "off": "Wiedergabe stoppen und LEDs ausschalten",
        "play": "Gespeicherte Show von vorne starten",
    }.items():
        command = commands.add_parser(action, help=description)
        connection_options(command)
        if action in {"upload", "live"}:
            command.add_argument("file", type=Path)
        if action == "live":
            command.add_argument("--frame", type=int, default=1, help="Frame-Nummer, beginnend bei 1")
        if action == "pixel":
            command.add_argument("index", type=int, help="LED-Index ab 0, vom Dateneingang aus")
            command.add_argument("--solo", action="store_true", help="Alle anderen LEDs ausschalten")
        if action in {"pixel", "fill"}:
            command.add_argument("color", metavar="RRGGBB[WW]")

    configure = commands.add_parser("wifi", help="WLAN-Zugang per USB speichern")
    configure.add_argument("--usb", required=True)
    configure.add_argument("--ssid", required=True)
    configure.add_argument("--open", action="store_true", help="WLAN ohne Passwort")
    disable = commands.add_parser("wifi-off", help="WLAN nach dem nächsten Neustart abschalten")
    disable.add_argument("--usb", required=True)

    calibrate_cmd = commands.add_parser("calibrate", help="Jede LED mittels Webcam vermessen")
    connection_options(calibrate_cmd)
    calibrate_cmd.add_argument("--camera", type=int, default=0, help="OpenCV-Kameraindex (Standard 0)")
    calibrate_cmd.add_argument("--backend", choices=("auto", "dshow", "msmf"), default="auto")
    calibrate_cmd.add_argument("--width", type=int)
    calibrate_cmd.add_argument("--height", type=int)
    calibrate_cmd.add_argument("--exposure", type=float, help="Manuelle Belichtung, Einheit vom Treiber abhängig")
    calibrate_cmd.add_argument("--settle-ms", type=float, default=120, help="Wartezeit nach LED-Umschaltung (Standard 120)")
    calibrate_cmd.add_argument("--samples", type=int, default=3, help="Kameraframes je Zustand für den Median (Standard 3)")
    calibrate_cmd.add_argument("--min-signal", type=int, default=18, help="Mindest-Helligkeitsdifferenz (Standard 18)")
    calibrate_cmd.add_argument("--color", default="C0C0C0", help="Messfarbe (Standard C0C0C0)")
    calibrate_cmd.add_argument("--preview", type=Path, help="Kamerabild mit LED-Nummern speichern (.png oder .jpg)")
    calibrate_cmd.add_argument("-o", "--output", type=Path, required=True)

    images = commands.add_parser("from-images", help="Bilder per Kameramapping auf die Kette abbilden")
    images.add_argument("mapping", type=Path)
    images.add_argument("images", nargs="+", type=Path)
    images.add_argument("-o", "--output", type=Path, required=True)
    connection_options(images, required=False)
    images.add_argument("--region", nargs=4, type=int, metavar=("X", "Y", "BREITE", "HÖHE"),
                        help="Bildausschnitt in Kamerapixeln, Standard ist das gesamte Kamerabild")
    images.add_argument("--hold-ms", type=int, default=1000)
    images.add_argument("--fade-ms", type=int, default=0)
    images.add_argument("--pause-ms", type=int, default=0)
    images.add_argument("--once", action="store_true")
    timing = images.add_mutually_exclusive_group()
    timing.add_argument("--source-timing", action="store_true", help="Framezeiten einer GIF/APNG-Datei übernehmen")
    timing.add_argument("--script", type=Path, help="TOML-Datei mit script-Schritten für die erzeugten Frames")
    images.add_argument("--white-extract", action="store_true", help="Den neutralen RGB-Anteil auf den W-Kanal legen")
    images.add_argument("--allow-missing", action="store_true", help="Nicht vermessene LEDs dunkel lassen")
    return parser


def main() -> int:
    args = cli().parse_args()
    try:
        if args.action == "ports":
            from serial.tools.list_ports import comports

            for port in comports():
                print(f"{port.device:<12} {port.description}")
        elif args.action == "compile":
            save_show(args, compile_toml(args.source))
        elif args.action == "from-images":
            build_images(args)
        elif args.action == "calibrate":
            return measure(args)
        elif args.action in {"wifi", "wifi-off"}:
            wifi(args)
        else:
            run_device(args)
    except (ValueError, RuntimeError, OSError) as exc:
        print(f"Fehler: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Abgebrochen", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
