# ProjectRGB für M5NanoC6

ESP-IDF-Firmware für 100 adressierbare WS2811-Lämpchen an **G1 / GPIO1**. Das PC-Werkzeug lädt Einzelbilder oder Animationen über USB oder WLAN, steuert einzelne LEDs live und ordnet Kamerapositionen den Farben aus Bilddateien zu.

## Webapp auf dem Android-Handy

Die statische Webapp liegt in [`docs/`](docs/). Sie bietet Kamera-Mapping, Bild-Upload, Live-Malen und einen Ein/Aus-Schalter für die Ausgabe. Die Sprache ist in den Einstellungen zwischen Deutsch und Englisch umschaltbar.

1. Übertrage das Projekt in dein GitHub-Repository. Wähle dort unter **Settings → Pages → Build and deployment** die Option **Deploy from a branch**, deinen Branch und den Ordner **`/docs`**. Öffne anschließend die HTTPS-Adresse aus den Pages-Einstellungen auf Android. [GitHub-Pages-Dokumentation](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
2. Flash die aktuelle Firmware auf den NanoC6. Bei einem vorhandenen `sdkconfig` aktiviere unter **Component config → HTTP Server → WebSocket server support** `CONFIG_HTTPD_WS_SUPPORT`. Der erste Build lädt Espressifs mDNS-Komponente aus der Component Registry.
3. Falls das Geräte-WLAN noch eingerichtet werden muss, nutze `uv run python -m projectrgb wifi --usb COM11 --ssid "Mein WLAN"`. Starte den NanoC6 neu und nimm den ausgegebenen WLAN-Token für die Webapp. Bei bestehender WLAN-Einrichtung kannst du den bisherigen Token verwenden. `uv run python -m projectrgb info --usb COM11` zeigt die Geräte-IP.
4. Öffne die App in **Chrome ab Version 147 auf Android**. Handy und NanoC6 müssen sich im selben erreichbaren WLAN befinden. Trage unter **Einstellungen** die IP und den Token ein oder verwende **Suchen** und anschließend **Speichern & verbinden**. Erlaube Chrome den Zugriff aufs lokale Netzwerk, wenn die Abfrage erscheint. Die Suche prüft `projectrgb-nanoc6.local` sowie die eingegebene und gespeicherte Adresse. Wenn das WLAN die mDNS-Namensauflösung unterbindet, verwende die Geräte-IP. [Chromes Regeln für lokale WebSockets](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)

### Vermessen, laden und malen

- **LED-Mapping.** Kamera starten, die ganze Kette im Bild halten und **Vermessen** antippen. Die App schaltet die LEDs einzeln an und erkennt sie anhand der Differenz zur Dunkelaufnahme. Sie speichert `mapping.json` und die nummerierte Vorschau `led-punkte.png` im Browser und bietet beide Dateien zusätzlich zum Download an. Ein bestehendes Mapping und seine Vorschau aus dem Python-Werkzeug kannst du getrennt importieren. Importiere zuerst das Mapping, dann das Hintergrundbild.
- **Bild laden.** Wähle ein PNG oder anderes vom Browser lesbares Bild. Die App tastet die Farben anhand des Mappings ab und speichert das Ergebnis als Einzelbild im Flash des NanoC6. Der NanoC6 zeigt es direkt an und lädt es beim nächsten Start wieder. Bei unvollständigem Mapping bleiben fehlende LEDs dunkel.
- **Bild malen.** Pinselstärke, Farbtabelle und Hintergrundsichtbarkeit öffnen sich von unten. Der Farbpicker merkt sich bis zu acht tatsächlich verwendete Farben. Rückgängig, Wiederholen, Löschen und Speichern bleiben in der Werkzeugleiste. Die App überträgt beim Malen jeweils das aktuelle Ergebnis per WebSocket in den RAM des NanoC6. Speichern lädt eine normale PNG mit schwarzem Hintergrund herunter. Die Zeichenhilfe wird dabei ausgeblendet. Die PNG lässt sich später mit jedem passenden Mapping wieder laden.
- **Ein/Aus.** Der grüne Schalter aktiviert die Ausgabe. Beim Ausschalten werden die LEDs dunkel. Beim Einschalten wird der aktuelle Frame wieder sichtbar. **Löschen** im Malmodus schwärzt zusätzlich das Bild.
- **Dauerspeicher.** Unter **Einstellungen** kann die App persistenten Browser-Speicher anfragen. Der Browser entscheidet über die Freigabe. Downloads bleiben als Kopien verfügbar. Browser-Speicher gilt pro Website. Verwende Export und Import, wenn du zwischen der GitHub-Pages-Adresse und der Geräteadresse wechselst. [MDN zu persistentem Speicher](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist)

### Direkt vom NanoC6 öffnen

Mit aktivem WLAN liefert der NanoC6 dieselbe App unter seiner HTTP-Adresse aus. Dort funktionieren Verbindung, Ein/Aus, Mapping-Import, Bild-Upload und Malmodus. Die Kamera im Handy braucht einen sicheren Ursprung. Verwende für die Vermessung deshalb die HTTPS-Seite auf GitHub Pages. Für Kamera-Mapping auf der Geräteadresse wäre zusätzlich HTTPS mit einem vom Handy vertrauten Zertifikat nötig. [MDN zu Kamerazugriff](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)

Der HTTP-Server stellt die App auf Port 80 bereit. `/api/device` dient der Erkennung. Über `/ws` authentifiziert sich der Client mit `AUTH <token>` und kann `INFO`, `OFF`, `PLAY`, `POWER 0|1` sowie `PIXEL <index> <RRGGBBWW> <solo 0|1>` senden. Eine Binärnachricht enthält das Typbyte `1` für Live-Ausgabe oder `2` für ein dauerhaftes Einzelbild, gefolgt von genau vier RGBW-Bytes je LED. Der Token wird für den lokalen WebSocket im Klartext übertragen. Verwende ein vertrauenswürdiges WLAN. Die bisherige TCP-Schnittstelle für das Python-Werkzeug bleibt auf Port 7777 verfügbar.

## In Betrieb nehmen

G1 führt über den vorhandenen Pegelwandler zum `DIN` der ersten LED. NanoC6, Pegelwandler und Lichterkette brauchen eine gemeinsame Masse. Der NanoC6 bekommt seine Verbindung zum PC per USB-Datenkabel. [NanoC6-Dokumentation](https://docs.m5stack.com/en/core/NanoC6)

In der ESP-IDF-6.1.1-PowerShell im Projektordner ausführen. Für die lokale Installation kann das EIM-Profil unter `C:\Espressif\tools\Microsoft.v6.1.1.PowerShell_profile.ps1` geladen werden.

```powershell
idf.py build
idf.py -p COM11 flash
```

In einer normalen PowerShell die Python-Umgebung einrichten. `uv` verwendet die Projekt-`.venv` mit Python 3.12. `ports` zeigt die COM-Ports für den Fall, dass Windows eine andere Nummer vergibt. Während der PC-Steuerung muss der COM-Port für das Python-Programm frei sein.

```powershell
uv sync --locked
uv run python -m projectrgb ports
uv run python -m projectrgb info --usb COM11
uv run python -m projectrgb pixel --usb COM11 0 400000 --solo
uv run python -m projectrgb compile examples/alle-frames.toml -o demo.rgbs --usb COM11
```

`compile` erzeugt eine `.rgbs`-Datei auf dem PC. Mit `--usb` oder `--host` überträgt und startet es die Show im selben Aufruf. Eine bereits fertige Datei überträgst du mit `upload`. Die Firmware startet die zuletzt vollständig gespeicherte Show auch beim Einschalten. Bei einem abgebrochenen oder ungültigen Upload bleibt die vorige Show gespeichert. In einen Flash-Slot passen 1.306.624 Bytes, bei 100 LEDs bis zu 3266 Frames ohne Skript.

```powershell
uv run python -m projectrgb upload --usb COM11 demo.rgbs
uv run python -m projectrgb live --usb COM11 demo.rgbs --frame 2
uv run python -m projectrgb fill --usb COM11 002000
uv run python -m projectrgb off --usb COM11
uv run python -m projectrgb play --usb COM11
```

`live`, `fill`, `pixel` und `off` unterbrechen die Wiedergabe. `pixel` ändert die gewählte LED, `--solo` schaltet zusätzlich alle anderen aus. Die Live-Befehle wirken im RAM und quittieren die Ausgabe nach dem Latch-Intervall. `play` startet die gespeicherte Show von vorn.

### Datenrate und RGBW

Die Firmware gibt die LED-Bits über SPI und DMA mit 800 kbit/s aus. Auf der Datenleitung dauert ein Update für 100 RGB-Lämpchen rechnerisch 3,32 ms einschließlich Reset-Zeit, bei 100 RGBW-Pixeln 4,32 ms. Das entspricht Obergrenzen von rund 301 bzw. 231 Updates pro Sekunde vor Software- und Übertragungszeiten. Die Wiedergabe berechnet Zwischenfarben nominal alle 5 ms, soweit die Ausgabedauer es erlaubt. [ESP-IDF SPI-Treiber](https://docs.espressif.com/projects/esp-idf/en/stable/esp32c6/api-reference/peripherals/spi_master.html)

In `idf.py menuconfig` unter **ProjectRGB LED chain** stehen GPIO, Pixelzahl, Kanalreihenfolge und Latch-Zeit. Standard ist `RGB` bei 800 kbit/s. Zeigt ein Rot-Test die falsche Farbe, prüfe die Kanalreihenfolge der Kette, zum Beispiel `GRB`. Für ältere 400-kbit/s-WS2811 steht ein langsamer Modus bereit. Für WS2814 bleibt die Datenrate bei 800 kbit/s. Wähle eine vierstellige Kanalreihenfolge passend zur konkreten Kette, zum Beispiel `RGBW`. Bei Streifen mit Segmenten zählt jedes gemeinsam adressierte Segment als ein Pixel. [WS2811-Datenblatt](https://cdn-shop.adafruit.com/product-files/1378/WS2811.pdf), [WS2814-Datenblatt](https://www.superlightingled.com/PDF/SPEC/WS2814-RGBW-Datasheet.pdf)

Die Dateifarben sind `RRGGBB` oder `RRGGBBWW`, jeweils 8 Bit pro Kanal. RGB entspricht direkt den Bildfarben und den Ausgabekanälen. HSV ist praktisch zum Einstellen eines Farbtons. RGBW erlaubt beim Überblenden eine eindeutige Interpolation pro Kanal und einen unabhängig steuerbaren Weißkanal. Sechs Stellen setzen W auf null. Eine RGB-Kette nutzt die ersten drei Kanäle. Für RGBW-Bilder kann `--white-extract` den neutralen RGB-Anteil auf W legen. Die dabei sichtbare Weißfarbe hängt von der Kette ab.

## Animationen und Skripte

TOML ist das Standardformat für die bearbeitbare Vorlage. WLED bietet mit JSON-Presets, Playlists und Pixelbefehlen ähnliche Bausteine. Hier kombiniert die Vorlage vollständige Frames mit verschachtelten Wiederholungen und einem kompakten Dateiformat für die Wiedergabe aus dem Flash. [WLED JSON API](https://github.com/wled/WLED-Docs/blob/main/docs/interfaces/json-api.md)

Mit `[playback]` allein laufen alle `[[frames]]` in Dateireihenfolge. `hold_ms` ist die volle Zeit auf der Zielfarbe. `fade_ms` kommt separat hinzu. `pause_ms = 0` blendet direkt zum nächsten Frame. Bei einer positiven Pause läuft erst das Ausblenden, dann die volle Dunkelzeit und danach das Einblenden. Bei `loop = true` gilt das auch beim Rücksprung zum ersten Frame. Ein einzelner Frame ohne Pause bleibt sichtbar. Eine einmalige Wiedergabe endet auf dem letzten Frame oder dunkel, falls auf diesen eine Pause folgt.

```toml
pixels = 100

[playback]
hold_ms = 2000
fade_ms = 500
pause_ms = 0
loop = true

[[frames]]
fill = "280000"
pixels = { "0" = "800000", "99" = "000080" }

[[frames]]
fill = "002800"
```

`fill` füllt einen Frame. `colors = ["…", "…"]` gibt alternativ die Farbwerte aller LEDs in Kettenreihenfolge an. `pixels` kann einzelne Werte überschreiben. LED-Indizes zählen ab 0 vom Dateneingang, Frame-Nummern in Skripten und in `live --frame` ab 1.

Mit `[[script]]` gibst du die Reihenfolge vor. Ein Schritt verwendet `show`, `pause_ms` oder `repeat` mit `[[script.steps]]`. `fade_ms` bei `show` ist die Überblendzeit **vor** der Anzeige des Frames. Bei `pause_ms > 0` dimmt `fade_ms` aus und gilt beim nächsten `show` auch fürs Einblenden, sofern dort kein eigener Wert steht. Ein `show` ohne `fade_ms` springt sonst direkt zur neuen Farbe. Ein Schritt mit `pause_ms = 0` läuft ohne Schwarzbild weiter. `repeat` kann bis zu acht Ebenen verschachtelt werden. `loop` wiederholt den gesamten Ablauf. `hold_ms` aus `[playback]` ist der Standard für `show`, `fade_ms` daraus der Standard für `pause_ms` im Skript. Für das Beispiel mit zehn Wiederholungen und Frame 10 gibt es eine fertige Vorlage in [examples/ablauf.toml](examples/ablauf.toml).

```powershell
uv run python -m projectrgb compile examples/ablauf.toml -o ablauf.rgbs --usb COM11
```

## Webcam und Bildzuordnung

Die Webcam so ausrichten, dass der gesamte Baum mit allen sichtbaren LEDs im Bild liegt. Kamera und Kette während der Messung fixieren und das Umgebungslicht konstant halten. Das Werkzeug schaltet jede LED einzeln, bildet die Differenz zur Dunkelaufnahme und speichert ihren Schwerpunkt als 2D-Punkt. Eine Vorschau kann die erkannten LED-Nummern auf dem Kamerabild anzeigen.

```powershell
uv run python -m projectrgb calibrate --usb COM11 --camera 0 -o mapping.json --preview led-punkte.png
uv run python -m projectrgb from-images mapping.json motiv.png -o baum.rgbs --usb COM11
uv run python -m projectrgb from-images mapping.json a.png b.png c.png --hold-ms 800 --fade-ms 250 -o animation.rgbs --usb COM11
uv run python -m projectrgb from-images mapping.json animation.gif --source-timing -o animation.rgbs --usb COM11
```

Das Motiv wird auf das Kamerabild skaliert und an jeder LED-Position bilinear abgetastet. `--region X Y BREITE HÖHE` legt den Ausschnitt in Kamerapixeln fest, auf den das Motiv skaliert wird. LEDs außerhalb bleiben dunkel. PNG-Transparenz wird über Schwarz zusammengesetzt. Mehrere Bilder werden in der angegebenen Reihenfolge übernommen. GIF und APNG liefern ihre Einzelbilder, mit `--source-timing` auch deren Anzeigezeiten. `--script datei.toml` verwendet eine TOML-Datei mit den `[[script]]`-Schritten für die so erzeugten Frames. `--once` schaltet die äußere Schleife ab.

Bei fehlenden oder mehrdeutigen Positionen speichert `calibrate` die erkannten Punkte und meldet die übrigen. `from-images --allow-missing` lässt diese LEDs dunkel. Bei wechselnder Kamerabelichtung kann eine feste Belichtung im Kameratreiber helfen. `--settle-ms`, `--samples`, `--min-signal` und `--color` lassen sich an die Aufnahmebedingungen anpassen. Die Koordinaten bleiben in `mapping.json` auf dem PC. Die `.rgbs`-Datei enthält Farbwerte in Kettenreihenfolge und die Anzeigesteuerung.

## WLAN

WLAN wird per USB eingerichtet. Das Passwort wird abgefragt, der zufällig erzeugte Geräte-Token wird ausgegeben. Starte den NanoC6 nach dem Einrichten neu. Er bezieht seine IP per DHCP. `info` zeigt die Adresse an, sobald die Verbindung steht.

```powershell
uv run python -m projectrgb wifi --usb COM11 --ssid "Mein WLAN"
# Nach dem Neustart
uv run python -m projectrgb info --usb COM11
$env:PROJECTRGB_TOKEN = 'HIER_DEN_AUSGEGEBENEN_TOKEN_EINTRAGEN'
uv run python -m projectrgb upload --host 192.168.1.50 animation.rgbs
uv run python -m projectrgb pixel --host 192.168.1.50 42 204080 --solo
```

Der Dienst verwendet TCP-Port 7777 im lokalen Netz. Der Token schützt den Zugriff auf die Steuerbefehle und wird im Klartext über TCP gesendet. Nutze den Dienst in einem vertrauenswürdigen LAN. `wifi-off --usb COM11` deaktiviert WLAN nach dem nächsten Neustart. USB ist beim ersten Start sofort nutzbar.

## Schnittstelle für eigene PC-Programme

```python
from projectrgb.device import connect
from projectrgb.show import color

with connect(usb="COM11") as device:
    device.pixel(42, color("204080"), solo=True)
    # Nach der Rückkehr ist der LED-Frame gesendet und das Latch-Intervall vorbei.
```

USB verwendet das native CDC-Gerät. WLAN verwendet denselben Zeilen- und Binärdialog über TCP mit `AUTH <token>` als erstem Befehl. Auf `INFO`, `PLAY`, `OFF` und `PIXEL <index> <RRGGBBWW> <solo 0/1>` folgt `OK` bzw. `ERR`. Auf `LIVE <bytes>` und `UPLOAD <bytes>` sendet das Gerät `READY <n>`. Der Client sendet genau `n` rohe Bytes und wartet erneut auf `READY`, `OK` oder `ERR`. `LIVE` erwartet 4 Bytes pro LED in RGBW-Reihenfolge. [ESP-IDF USB Serial/JTAG](https://docs.espressif.com/projects/esp-idf/en/stable/esp32c6/api-guides/usb-serial-jtag-console.html)

RGS1 besteht aus einem Header (`<4sHH7I`), optionalen Skriptanweisungen (`<4I` pro Schritt) und vollständigen RGBW-Frames. Headerfelder sind Magic `RGS1`, Version 1, LED-Anzahl, Frame-Anzahl, Zahl der Anweisungen, `hold_ms`, `fade_ms`, `pause_ms`, `loop` (0/1) und die CRC32. Die CRC berechnet sich über die 32 Headerbytes vor der CRC und sämtliche Nutzdaten. Binärformat und Opcodes sind in [main/show.h](main/show.h), [main/show.c](main/show.c) und [projectrgb/show.py](projectrgb/show.py) definiert.
