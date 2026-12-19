"""The same request/response protocol over USB CDC and a TCP socket."""

from contextlib import contextmanager
import os
import re
import socket

from .show import inspect_show

TCP_PORT = 7777


class DeviceError(RuntimeError):
    pass


class Device:
    def __init__(self, write, read_line):
        self._write = write
        self._read_line = read_line

    def _response(self) -> str:
        while raw := self._read_line(256):
            if not raw.endswith(b"\n"):
                raise DeviceError("Unvollständige Antwort vom ESP")
            response = raw.decode("ascii", errors="replace").strip()
            if response.startswith("ERR "):
                err = response[4:]
                message = {
                    "ESP_ERR_NOT_FOUND": "Keine Show gespeichert",
                    "ESP_ERR_INVALID_ARG": "ESP hat die Argumente oder die Show abgelehnt",
                    "ESP_ERR_INVALID_SIZE": "Dateigröße oder LED-Anzahl passt nicht",
                    "ESP_ERR_INVALID_CRC": "Datei-Prüfsumme auf dem ESP stimmt nicht",
                    "upload_busy": "Ein anderer Client lädt gerade eine Show hoch",
                    "authentication": "WLAN-Token stimmt nicht",
                }.get(err, err)
                raise DeviceError(message)
            if response == "OK" or response.startswith(("OK ", "READY ")):
                return response
            # The USB ROM may emit startup messages before the firmware takes over the port.
        raise DeviceError("Keine Antwort vom ESP. COM-Port bzw. IP und Firmware prüfen")

    def command(self, command: str) -> str:
        self._write(command.encode("ascii") + b"\n")
        reply = self._response()
        if reply == "OK":
            return ""
        if not reply.startswith("OK "):
            raise DeviceError(f"Unerwartete Antwort auf {command.split()[0]}")
        return reply[3:]

    def info(self) -> dict[str, str]:
        try:
            info = dict(part.split("=", 1) for part in self.command("INFO").split())
            if info.get("protocol") != "1" or not 1 <= int(info["pixels"]) <= 512:
                raise ValueError
        except (ValueError, KeyError) as err:
            raise DeviceError("Inkompatible INFO-Antwort") from err
        return info

    def _send_binary(self, action: str, data: bytes) -> None:
        self._write(f"{action} {len(data)}\n".encode("ascii"))
        sent = 0
        while True:
            reply = self._response()
            if reply == "OK" and sent == len(data):
                return
            if not reply.startswith("READY ") or not reply[6:].isdecimal():
                raise DeviceError(f"Unerwartete Antwort bei {action}")
            size = int(reply[6:])
            if not 0 < size <= len(data) - sent or size > 4096:
                raise DeviceError(f"Ungültige Blockgröße bei {action}")
            self._write(data[sent:sent + size])
            sent += size

    def upload(self, data: bytes) -> int:
        pixels, frames = inspect_show(data)
        info = self.info()
        if pixels != int(info["pixels"]):
            raise DeviceError(f"Die Datei hat {pixels} LEDs, der ESP erwartet {info['pixels']}")
        if len(data) > int(info["max"]):
            raise DeviceError("Die Datei ist größer als der verfügbare Flash")
        self._send_binary("UPLOAD", data)
        return frames

    def pixel(self, index: int, rgba: bytes, *, solo: bool = False) -> None:
        self.command(f"PIXEL {index} {rgba.hex()} {int(solo)}")

    def live(self, frame: bytes) -> None:
        self._send_binary("LIVE", frame)

    def off(self) -> None:
        self.command("OFF")


@contextmanager
def connect(*, usb: str | None = None, host: str | None = None, token: str | None = None,
            port: int = TCP_PORT):
    if bool(usb) == bool(host):
        raise ValueError("Genau eine Verbindung angeben (--usb COM7 oder --host 192.168.1.50)")
    if usb:
        import serial

        link = serial.Serial(port=None, baudrate=115200, timeout=8, write_timeout=8)
        # Opening USB CDC must leave the bootloader control lines inactive.
        link.dtr = False
        link.rts = False
        link.port = usb
        with link:
            link.reset_input_buffer()

            def write(data: bytes) -> None:
                if link.write(data) != len(data):
                    raise DeviceError("Unvollständiger USB-Schreibvorgang")

            write(b"\n")
            yield Device(write, link.readline)
        return

    token = token or os.environ.get("PROJECTRGB_TOKEN", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{32}", token):
        raise ValueError("WLAN-Token mit PROJECTRGB_TOKEN oder --token angeben")
    with socket.create_connection((host, port), timeout=12) as link:
        link.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        with link.makefile("rb") as reader:
            device = Device(link.sendall, reader.readline)
            device.command(f"AUTH {token}")
            yield device
