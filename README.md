# ProjectRGB für M5NanoC6

ESP-IDF-Firmware für 100 adressierbare WS2811-Lämpchen an **G1 / GPIO1**. Die Android-Webapp steuert den NanoC6 über Bluetooth Low Energy (BLE). Bilder und Animationen können im Flash des NanoC6 gespeichert werden.

## Webapp auf dem Android-Handy

1. Veröffentliche [`docs/`](docs/) in GitHub Pages über **Settings → Pages → Deploy from a branch** und wähle den Branch und **`/docs`**. [GitHub-Pages-Dokumentation](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
2. Flash die aktuelle ESP-IDF-Firmware. Bei einem älteren lokalen `sdkconfig` aktiviere im `menuconfig` Bluetooth mit NimBLE. Eine frische Konfiguration übernimmt die Werte aus `sdkconfig.defaults`. Der NanoC6 erscheint als **RGB-NanoC6** oder mit dem Kurznamen **RGB-Nano**.
3. Öffne die HTTPS-Adresse in **Google Chrome auf Android**. Halte die Taste am NanoC6 **zwei Sekunden** gedrückt, bis die RGB-LED blau blinkt. Wähle das Gerät in der Webapp unter **Einstellungen → Per Bluetooth verbinden** und bestätige gegebenenfalls die Android-Kopplung. [Chrome zu Web Bluetooth](https://developer.chrome.com/docs/capabilities/bluetooth)
4. Nach der ersten Verbindung merkt sich die Webapp die Chrome-Geräte-ID für diese Website. Über **Zuletzt verwendeten NanoC6 verbinden** kannst du ein bereits gekoppeltes Gerät direkt wieder verbinden. Falls Chrome die gespeicherte Freigabe nicht liefert oder der NanoC6 nicht erreichbar ist, bleibt der Gerätedialog verfügbar. Für die erneute Auswahl das Suchfenster per Taste öffnen. [MDN zu gespeicherten Bluetooth-Freigaben](https://developer.mozilla.org/en-US/docs/Web/API/Bluetooth/getDevices)

### Taste und Status-LED

- **Kurz drücken** schaltet die Kette ein oder aus. Beim Ausschalten stoppt eine laufende Show oder dynamische Szene. Beim erneuten Einschalten beginnt sie von vorn. Ein stehendes oder live gemaltes Bild erscheint wieder. Der Schalter in der Webapp nutzt dasselbe Verhalten.
- **Zwei Sekunden halten** öffnet oder verlängert das Koppelfenster auf zwei Minuten. Außerhalb des Fensters nimmt der NanoC6 Wiederverbindungen von bereits gekoppelten Geräten an. Er speichert standardmäßig bis zu drei Kopplungen und hält jeweils eine aktive Verbindung. Eine bestehende Verbindung bleibt beim Ablauf des Suchfensters aktiv. GPIO9 dient beim Einstecken mit gedrückter Taste auch als Download-Taste. [NanoC6-Dokumentation](https://docs.m5stack.com/en/core/NanoC6)
- **G7** leuchtet dauerhaft, solange das Board mit gestarteter Firmware läuft. Der Schalter der Lichterkette wirkt unabhängig davon. [M5Stack zur G7-LED](https://docs.m5stack.com/en/arduino/m5nanoc6/led)
- **Blau blinkend** zeigt das Suchfenster an. **Blau dauerhaft** steht für eine BLE-Verbindung. **Grün** erscheint nach dem ersten erfolgreich angenommenen, verschlüsselten Webapp-Befehl. **Weiß** bestätigt das Einschalten der Kette für eine Sekunde. **Rot** meldet einen BLE-Fehler, etwa eine fehlgeschlagene Verschlüsselung oder einen abgelehnten Befehl.

### Wenn Chrome den NanoC6 nicht findet

1. Öffne den Gerätedialog in der HTTPS-Webapp, während die RGB-LED blau blinkt. Wähle **RGB-NanoC6** oder **RGB-Nano**. In der aktualisierten App gibt es zusätzlich **Alle Bluetooth-Geräte anzeigen**.
2. Prüfe auf dem Samsung unter **Einstellungen → Apps → Chrome → Berechtigungen** die Freigabe **Geräte in der Nähe**. [Samsung zu App-Berechtigungen](https://www.samsung.com/ca/support/mobile-devices/manage-apps-on-your-samsung-galaxy/)
3. Wenn der NanoC6 im Chrome-Dialog fehlt, starte während des blauen Blinkens **Scan** in **nRF Connect for Mobile**. Ein Fund dort bestätigt den Funkempfang unabhängig von Chrome. Schließe eine eventuelle Testverbindung in nRF Connect wieder, bevor du Chrome verbindest. [nRF Connect for Mobile](https://www.nordicsemi.com/Products/Development-tools/nRF-Connect-for-mobile)

### Kamera und Ausschnitt

Starte die Kamera und ziehe die vier Ecken um den Teil des Bilds, in dem die LEDs erkannt werden sollen. Auswertung, gespeicherte Koordinaten und `led-punkte.png` beziehen sich auf diesen Ausschnitt. Bei abgeschlossenem Mapping stoppt die Kamera und die Ausschnittsvorschau erscheint möglichst groß im bestehenden Bildbereich. Beim erneuten Start erscheint der Rahmen wieder. `mapping.json` und `led-punkte.png` bleiben im Browser gespeichert und können heruntergeladen werden.

| Modus | Ablauf für 100 LEDs |
| --- | --- |
| **Vermessen** | Jede LED wird einzeln mit einer Dunkelaufnahme verglichen. |
| **FastMapping · An/Aus** | Sieben Gray-Code-Muster plus dunkel und weiß, insgesamt neun Zustände. |
| **FastMapping · Rot/Grün** | Sieben Rot/Grün-Muster jeweils mit invertierten Farben plus dunkel und weiß, insgesamt 16 Zustände. |
| **FastMapping · Rot/Grün automatisch** | Der NanoC6 taktet dieselben 16 Zustände nach einem Startbefehl. BLE-Meldungen markieren die Zustandswechsel für die Kamera. |

Die Messoptionen bieten **2 Videobilder** pro Zustand mit Mittelwert und **3 Videobilder** mit Median. Die App fordert bis zu 60 fps an und zeigt nach der Messung die Anzahl gefundener LEDs und die verstrichene Zeit. Beim automatisch getakteten Modus wird die sichtbare Bildrate für die Zustandsdauer gemessen. Wechselnde Belichtung, Überlappungen oder Reflexionen können die Erkennung erschweren. Der sequenzielle Modus eignet sich als Vergleich. Beim Abspielen bleiben fehlende LEDs dunkel. [MDN zum Video-Callback](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)

### Bilder und Animationen

- **Bild laden** ordnet die Bildfarben anhand des aktiven Mappings den LEDs zu. **Auf NanoC6 laden** speichert ein Einzelbild im Flash. **Zur Animation hinzufügen** übernimmt das Bild als weiteren Frame.
- **Bild malen** aktualisiert die LEDs über BLE. Die App verschickt jeweils den neuesten sichtbaren Stand. Speichern erzeugt eine PNG ohne die Zeichenhilfe und mit lokalem Zeitstempel im Namen, zum Beispiel `2026.12.20_01.56.00_RGBFrame.png`. **Zur Animation hinzufügen** übernimmt das gemalte Bild.
- **Animation** zeigt die Frames in der Abspielreihenfolge. Pro Frame gibt es Anzeigezeit (3 s), ausgehenden Übergang (0 s) und Pause danach (0 s). Am Griff lassen sich Frames verschieben. Wischen nach links oder **×** löscht einen Frame. **Animation wiederholen** ist beim ersten Öffnen aktiv. Bei einer Dunkelpause liegt die volle Pause zwischen Aus- und Einblenden. Bei einer Wiederholung gilt die Übergangszeit des letzten Frames auch am Schleifenübergang und beim Einblenden des ersten Frames nach dem Start.
- **Speichern** im Animationseditor lädt ein versioniertes `RGBAnimation.json` mit PNGs und Zeiteinstellungen herunter. **Laden** öffnet die Datei wieder zur Bearbeitung. Beim Übertragen werden die Bilder anhand des aktuellen Mappings neu abgetastet und als RGS1 im Flash gespeichert. Die Show läuft eigenständig auf dem NanoC6 und startet auch nach einem Neustart.
- **Ein/Aus** schaltet die LED-Ausgabe. **Dauerspeicher** lässt sich in den Einstellungen beim Browser anfordern. Downloads sind zusätzliche Kopien. [MDN zu persistentem Speicher](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist)

### Szenen

Tippe auf den oberen Teil einer Szenenkachel, um den Effekt zu starten. Die Regler darunter ändern die Parameter der laufenden Szene oder bereiten die nächste Aktivierung dieser Kachel vor. Der Helligkeitsregler setzt die Obergrenze für die gesamte Szene. Bei den Colormaps stellt er die Helligkeit des Farbverlaufs ein.

Mit **↕** und **↔** laufen die Effekte entlang der Höhen- oder Breitenreihenfolge des LED-Mappings. LEDs ohne Position bleiben dabei dunkel. Die dritte Option folgt den LED-Nummern und funktioniert auch ohne Mapping. Der Schalter kehrt die gewählte Reihenfolge um. Die 54 Scilab-Colormaps lassen sich unten durchblättern und separat senden. [Scilab-Colormaps](https://help.scilab.org/predefined_colormaps)

Die neun dynamischen Effekte laufen nach dem Start eigenständig auf dem NanoC6. Effekte und Colormaps liegen im RAM. Nach einem Neustart lädt der NanoC6 wieder die zuletzt im Flash gespeicherte Show.

This product includes color specifications and designs developed by Cynthia Brewer (http://colorbrewer.org/). [ColorBrewer-Lizenzhinweis](LICENSES/ColorBrewer-LICENSE.txt), [Apache-2.0-Lizenztext](LICENSES/Apache-2.0.txt)

Turbo stammt von Anton Mikhailov (Copyright 2019 Google LLC) und steht unter Apache 2.0. Die Farbwerte sind hier als 8-Bit-RGB-Hexwerte gespeichert. [Turbo-Quelle](https://gist.github.com/mikhailov-work/ee72ba4191942acecc03fe6da94fc73f), [Apache-2.0-Lizenztext](LICENSES/Apache-2.0.txt)

Coolwarm basiert auf Farbwerten von Kenneth Moreland. Moreland verweist für seine Palette „Smooth Cool Warm“ auf die BSD-Lizenz von ParaView. [Morelands Lizenzhinweis](https://www.kennethmoreland.com/color-advice/#smooth-cool-warm), [ParaView-Lizenztext](LICENSES/ParaView-BSD-3-Clause.txt)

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

`compile` erzeugt eine `.rgbs`-Datei auf dem PC. Mit `--usb` überträgt und startet es die Show im selben Aufruf. Eine bereits fertige Datei überträgst du mit `upload`. Die Firmware startet die zuletzt vollständig gespeicherte Show auch beim Einschalten. Bei einem abgebrochenen oder ungültigen Upload bleibt die vorige Show gespeichert. In einen Flash-Slot passen 1.306.624 Bytes, bei 100 LEDs bis zu 3266 Frames ohne Skript.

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

## Bisheriges Python-Werkzeug über USB

Dieses Werkzeug bleibt für den bisherigen USB-Ablauf verfügbar. Die neuen Kamera- und Animationsfunktionen liegen in der Webapp.

Die Webcam so ausrichten, dass der gesamte Baum mit allen sichtbaren LEDs im Bild liegt. Kamera und Kette während der Messung fixieren und das Umgebungslicht konstant halten. Das Werkzeug schaltet jede LED einzeln, bildet die Differenz zur Dunkelaufnahme und speichert ihren Schwerpunkt als 2D-Punkt. Eine Vorschau kann die erkannten LED-Nummern auf dem Kamerabild anzeigen.

```powershell
uv run python -m projectrgb calibrate --usb COM11 --camera 0 -o mapping.json --preview led-punkte.png
uv run python -m projectrgb from-images mapping.json motiv.png -o baum.rgbs --usb COM11
uv run python -m projectrgb from-images mapping.json a.png b.png c.png --hold-ms 800 --fade-ms 250 -o animation.rgbs --usb COM11
uv run python -m projectrgb from-images mapping.json animation.gif --source-timing -o animation.rgbs --usb COM11
```

Das Motiv wird auf das Kamerabild skaliert und an jeder LED-Position bilinear abgetastet. `--region X Y BREITE HÖHE` legt den Ausschnitt in Kamerapixeln fest, auf den das Motiv skaliert wird. LEDs außerhalb bleiben dunkel. PNG-Transparenz wird über Schwarz zusammengesetzt. Mehrere Bilder werden in der angegebenen Reihenfolge übernommen. GIF und APNG liefern ihre Einzelbilder, mit `--source-timing` auch deren Anzeigezeiten. `--script datei.toml` verwendet eine TOML-Datei mit den `[[script]]`-Schritten für die so erzeugten Frames. `--once` schaltet die äußere Schleife ab.

Bei fehlenden oder mehrdeutigen Positionen speichert `calibrate` die erkannten Punkte und meldet die übrigen. `from-images --allow-missing` lässt diese LEDs dunkel. Bei wechselnder Kamerabelichtung kann eine feste Belichtung im Kameratreiber helfen. `--settle-ms`, `--samples`, `--min-signal` und `--color` lassen sich an die Aufnahmebedingungen anpassen. Die Koordinaten bleiben in `mapping.json` auf dem PC. Die `.rgbs`-Datei enthält Farbwerte in Kettenreihenfolge und die Anzeigesteuerung.

## Schnittstelle für eigene PC-Programme

```python
from projectrgb.device import connect
from projectrgb.show import color

with connect(usb="COM11") as device:
    device.pixel(42, color("204080"), solo=True)
    # Nach der Rückkehr ist der LED-Frame gesendet und das Latch-Intervall vorbei.
```

USB verwendet das native CDC-Gerät mit einem Zeilen- und Binärdialog. Auf `INFO`, `PLAY`, `OFF` und `PIXEL <index> <RRGGBBWW> <solo 0/1>` folgt `OK` bzw. `ERR`. Auf `LIVE <bytes>` und `UPLOAD <bytes>` sendet das Gerät `READY <n>`. Der Client sendet genau `n` rohe Bytes und wartet erneut auf `READY`, `OK` oder `ERR`. `LIVE` erwartet 4 Bytes pro LED in RGBW-Reihenfolge. [ESP-IDF USB Serial/JTAG](https://docs.espressif.com/projects/esp-idf/en/stable/esp32c6/api-guides/usb-serial-jtag-console.html)

RGS1 besteht aus einem Header (`<4sHH7I`), optionalen Skriptanweisungen (`<4I` pro Schritt) und vollständigen RGBW-Frames. Headerfelder sind Magic `RGS1`, Version 1, LED-Anzahl, Frame-Anzahl, Zahl der Anweisungen, `hold_ms`, `fade_ms`, `pause_ms`, `loop` (0/1) und die CRC32. Die CRC berechnet sich über die 32 Headerbytes vor der CRC und sämtliche Nutzdaten. Binärformat und Opcodes sind in [main/show.h](main/show.h), [main/show.c](main/show.c) und [projectrgb/show.py](projectrgb/show.py) definiert.
