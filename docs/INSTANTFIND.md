# Instantfind für Dokumente und Projektdateien

`meaning:"…"` verbindet die Bedeutung einer Beschreibung mit Worttreffern im
bereits vorbereiteten vollständigen Textcache. Die vorhandene
Dateinamen-/Pfadsuche, wörtliche `content:`-Suche und CLAP-Audiosuche bleiben erhalten.
Der neue Weg ist optional und funktioniert im Suchfeld der App, über CLI und API.

## Lokale Vorbereitung

Es werden keine Bibliotheken oder Modellgewichte automatisch heruntergeladen.
Die erste Einrichtung benötigt einen lokalen ONNX-Gemma-Q4-Export und eine
Python-Umgebung mit `numpy` und `onnxruntime`. Die Einrichtung erstellt aus dem
gepinnten Tokenizer eine private SQLite-Tabelle für Vokabular und BPE-Regeln.
Zusätzlich trennt sie die große Token-Tabelle vom Modellgraphen. Bei der Inferenz
werden nur benötigte quantisierte Token-Zeilen mit direkten Dateizugriffen gelesen.
Der Worker hält maximal 64 Passage-Vektoren, 1.024 BPE-Merge-Einträge und einen
128-KiB-SQLite-Seitencache; Modell und Dokumentvektoren bleiben kompatibel.
Bereits eingerichtete alte Modelle funktionieren weiter; erneutes `setup` aktiviert
die sparsame Variante. Die Modellgewichte und vorhandenen Dokumentvektoren bleiben
kompatibel. Es wird nichts trainiert.

```sh
fe instantfind setup --model /ABSOLUTER/PFAD/ZUM/MODELL --python /ABSOLUTER/PFAD/ZU/python
fe content index --index MEIN-PROJEKT --max-files 500 --seconds 60
fe instantfind index --index MEIN-PROJEKT --max-files 500 --seconds 60
fe instantfind status --index MEIN-PROJEKT
```

`MEIN-PROJEKT` ist ein vorhandener, bewusst gewählter Index. Die Einrichtung prüft
den gepinnten Export per SHA-256 und kopiert ihn in den privaten App-Support-Ordner.
Die Modellgewichte unterliegen der Gemma-Lizenz und sind nicht im App-Bundle enthalten.

Die Textvorbereitung verwendet den bestehenden begrenzten Extraktor. Unterstützt
werden Text-/Projektdateien, PDFs und unter macOS Office/RTF. Mit `fe content index --ocr` werden auch gescannte PDFs und Bilder lokal erkannt; danach den Bedeutungsindex ausdrücklich aktualisieren.
Ein Budgetende liefert `pending:true`; derselbe Befehl setzt den Aufbau fort.
Ein vollständiger alter Vektorindex bleibt bis zum fertigen Austausch erhalten.
Die semantischen Abschnitte bleiben begrenzt; die zusätzliche Wortsuche erfasst
auch spätere Teile des bis zu 2 MiB großen extrahierten Textes.

## Suchen

```sh
fe search 'meaning:"Wie nehme ich eine fehlerhafte Auslieferung zurück?" ext:md' --index MEIN-PROJEKT --json
fe search 'meaning:"recover edits made without a network connection"' --index MEIN-PROJEKT --json
```

Im App-Suchfeld dieselbe `meaning:`-Syntax eingeben und den vorbereiteten Index
auswählen. Dateityp, Pfad, Datum, Größe, Favoriten und Auslassungen bleiben harte
Filter. Eine explizite Sortierung wird beachtet. `content:` und Audiobedingungen
können nicht mit `meaning:` kombiniert werden.

Der Suchlauf liest keine Dokumentinhalte nach. Er vergleicht vorberechnete Vektoren, liest höchstens 200 lexikalische Kandidaten
aus dem Textcache. Daraus bewertet es höchstens zwölf passende späte Passagen
mit jeweils 32 Tokens neu und prüft die Dateimetadaten vor sowie nach der Inferenz.
Dateinamen behalten ihren exakten Vorrang. Angezeigte Ähnlichkeiten bleiben die
Cosinuswerte der vorberechneten Abschnitte. Die Reihenfolge verwendet das Maximum
aus diesem Wert und 70 % Passage plus 30 % Abschnitt. Worttreffer entscheiden
nur bei exakt gleichen Rangwerten. Veränderte, entfernte und
gefilterte Dateien werden nicht ausgegeben. Nach Änderungen den Text- und danach
den Bedeutungsindex explizit aktualisieren. `--fresh` löst keine versteckte Extraktion aus.

## Grenzen und Betrieb

- Vorerst maximal 10.000 ausgewählte Dokumente je Bedeutungsindex, standardmäßig 500.
- Pro Dokument höchstens sechs überlappende Abschnitte aus den ersten 6.000 Zeichen.
  Jeder vorberechnete Modelltext ist auf 256 Tokens begrenzt. Die zusätzliche
  Passageprüfung erfasst spätere Textteile nur bei passenden Wörtern; rein
  sinngleiche Formulierungen ohne Wortüberschneidung können weiterhin fehlen.
- Ergebnisse sind angenäherte Relevanztreffer. `complete:false`, Abdeckung und
  Grenzen bleiben sichtbar; kein Vollständigkeitsbeweis für das Dateisystem.
- Das Modell läuft lokal mit zwei CPU-Threads. Der Suchprozess hält es während
  seiner Lebensdauer wiederverwendbar; es gibt keinen zusätzlichen Systemdienst.
- Nach einer erfolgreichen Bedeutungsanfrage bleibt der bestehende Suchprozess
  einschließlich Modell bis zum Ende des Dienstes erhalten. Reine Dateisuchen
  behalten ihre zehnminütige Leerlaufgrenze. Nach App-Neustart, Absturz oder Abbruch
  eines laufenden Suchprozesses muss das Modell erneut geladen werden.
- Für große Gesamtindizes ist dies keine Anweisung, jeden Pfad einzubetten.
  Bereiche gezielt auswählen; Millionenvektoren benötigen einen anderen Indexplan.

`fe instantfind clear --index MEIN-PROJEKT` entfernt nur den Bedeutungsindex und
seinen Aufbau-Checkpoint. Dateien, Pfadindex und Textcache bleiben erhalten.

## Neue Vergleichsaufgaben

Der Benchmark verwendet 30 synthetische, realistisch benannte Dokumente und
Projektdateien. Je Dokument gibt es eine neue deutsche und englische Frage.
Fragen, Erwartungsdateien und Korpus wurden vor dem ersten Modelllauf eingefroren.
Keine Testfrage wurde ins Training oder in die eingebetteten Dokumente übernommen.

```sh
bun scripts/bench-instantfind.ts prepare
bun scripts/bench-instantfind.ts baseline
bun scripts/bench-instantfind.ts meaning
```

Die Datei-/Pfadsuche und wörtliche Inhaltssuche werden mit unveränderten Fragen
gemessen. Zusätzlich gibt es eine stärkere Kontroll-Baseline: klassische
FTS-Wortsuche mit OR-Verknüpfung und vorab festgelegten Stoppwörtern. Diese letzte
Variante ist eine Benchmark-Kontrolle, kein heimlich geänderter alter Suchmodus.
Zehn zusätzliche Dateinamen-Abfragen prüfen, dass exakte Suche erhalten bleibt.

Vollständige Messdaten liegen für diesen Lauf unter
`/Users/master/BASE/data/fe-instantfind-20261113/`. Sie belegen diesen kleinen Korpus,
keine universelle Trefferquote. Die warme Suchzeit und Modellstartzeit werden
getrennt angegeben. Der Gesamt-RAM-Wert ist die konservative Summe der jeweils
größten beobachteten Bun- und Python-Prozesswerte; diese Spitzen müssen nicht
gleichzeitig auftreten. Eine Pause von zehn Sekunden prüft nur kurze Inaktivität.


## Vergleich mit echten Projektdateien

Der zweite Test verwendet 42 unveränderte Dateien aus den vorhandenen Repositories
Find Everything und Superskills. 48 neue Fragen, je 24 deutsch/englisch, samt
Zieldateien und Quellen-Hashes wurden vor dem Test eingefroren. Keine künstlichen
Dokumenttexte, kein Training und keine Änderung der Suchparameter anhand dieser
Fragen. Vollständige Top-20-Listen waren zwischen altem und kompaktem Tokenizer
identisch: 35/48 auf Platz 1, 43/48 unter den ersten 3, 48/48 unter den ersten 20.
Die lexikalische FTS-OR-Kontrolle erreichte 13/48, 22/48 und 31/48.

Das Backend sank im gemessenen Lauf von 560,7 auf 177,6 MiB als Summe der
Prozessspitzen. Der kompakte Tokenizer hält nur begrenzte Caches und liest BPE-Regeln
aus SQLite, statt das vollständige Vokabular als große Laufzeitstruktur vorzuhalten.
Beim Aufbau werden Dokumente nacheinander durch das Modell geführt. Ein
zusätzlicher Test mit vier langen Texten senkte die Python-RAM-Spitze von
464,1 auf 214,6 MiB; diese Aufbaumessung ist getrennt vom Such-RAM zu betrachten.
Die Ergebnisse dieses begrenzten entwicklernahen Korpus sind kein Nachweis für
beliebige persönliche Dokumente. Messdaten und Leerlaufprüfung liegen unter
`/Users/master/BASE/data/fe-instantfind-real-20261113/`.


## Größerer Echtbestand: Passageprüfung

504 unveränderte lokale Dateien (144 PDF, 26 Office, 334 Text/Projekt), davon
497 erfolgreich extrahiert. Auf 40 neuen, vorher eingefrorenen DE/EN-Aufgaben
stieg Top 1 von 21 auf 28, Top 3 von 26 auf 36; Top 20 blieb 40/40.
Die Aufgaben bilden 20 zweisprachige Zielgruppen und sind keine Zufallsstichprobe.
Keine Testfrage wurde trainiert oder in Dokumente aufgenommen.

Die Summe der Backend-Prozessspitzen sank von 205,25 auf 192,16 MiB. Der Median
stieg von 97,79 auf 1.127,00 ms: zusätzliche Passage-Inferenz kostet Zeit. Ein
echter neuer Prozess bleibt ein Kaltstart (hier 0,79 gegenüber 2,96 Sekunden);
das Behalten des bestehenden App-Suchprozesses verhindert nur den Neustart
nach Leerlauf. Diese Werte enthalten nicht den gesamten Swift-App-Speicher.

Zwei frühere Kandidaten wurden wegen unzureichender Qualität verworfen.
Rohdaten, eingefrorene Aufgaben, Quellen-Hashes und Grenzen stehen unter
`/Users/master/BASE/data/fe-instantfind-quality-20261113/REPORT.md`.

Die Änderungen liegen im Branch `feat/instantfind`, zusammengeführt mit 0.3.41.
Der Messbericht unterscheidet den ursprünglichen Blindtest von der anschließenden
Integrationskontrolle.


## Schnellere Passageprüfung bei gleichem Ranking

Eine weitere Optimierung liest Token-Gewichte direkt per `pread`, statt sie für
jede Passage neu in den Speicher einzublenden. Ein auf 64 Einträge begrenzter
Cache hält exakt wiederverwendbare Passage-Vektoren (192 KiB plus Textschlüssel).
Quellstand, Dateifilter und Änderungsprüfungen werden weiterhin je Suche geprüft.
Die BPE-Caches sind kleiner; ein Cache-Miss verändert nur die Zahl der Lesezugriffe.

Nach einem ersten 40-Fragen-Test wurden ausschließlich Speichergrenzen angepasst.
Ein zusätzlicher, separat eingefrorener Blindtest mit 24 neuen DE/EN-Fragen auf
PDF-, Office- und Projektdateien lieferte identische vollständige Top-20-Listen:
21/24 Ersttreffer, 23/24 Top-3 und 24/24 Top-20. Median 423 → 295 ms, konservativ
summierter Backend-Spitzen-RAM 187 → 179 MiB. Die ersten 40 Fragen behalten ebenfalls
ihre vollständigen Ergebnislisten. Dies ist ein Laufzeitgewinn, kein weiterer
Trefferquotengewinn. Paare teilen ein Zieldokument; keine Zufallsstichprobe.

Methoden, verworfene Varianten und Rohdaten:
`/Users/master/BASE/data/fe-instantfind-efficient-20261113/REPORT.md`.


## Aktueller lokaler Stand: 14. November 2026

Die Optimierung ist mit 0.3.48 zusammengeführt und lokal installiert. Der Index
`instantfind-projects` ist wieder bereit (36 Dokumente, 184 Abschnitte). Im App-Suchfeld
den Index wählen und beispielsweise `meaning:"Welche Implementierung liest Text aus Dokumenten?" ext:ts`
eingeben. Deutsche und englische Suche, Tastaturwahl und Dateivorschau wurden in
der sichtbaren App geprüft.

Der aktuelle Worker liest Gewichtszeilen direkt und hält höchstens 512 unveränderliche
Token-Zeilen vor. Tokenizer-Grenzen: 512 KiB SQLite, 4.096 BPE-Merges. Die bestehende
versionierte TS-Wiederverwendung für Query-/Passage-Vektoren bleibt erhalten; es gibt
keinen zweiten Python-Passage-Cache. Modell, Ranking und Dokumentvektoren bleiben kompatibel.

Der aktuelle 64-Fragen-Vergleich auf 489 lesbaren Echtdateien behält 59 Ersttreffer,
62 Top-3 und 64 Top-20. Median 446 → 393 ms, Backend-Spitzensumme 198 → 188 MiB.
Beim kleinen Projektset bleiben 13/16 Ersttreffer und 16/16 Top-20; die unverbundenen
Einzellauf-Mediane liegen beide bei etwa 104 ms. Ein zeitlich verschachtelter Test
mit Produktionsreadern lag bei 229 → 177 ms. Diese Messwege getrennt halten.

Der gesamte laufende App-Prozessbaum enthält außerdem globale Datei-/Medienwartung:
zuletzt rund 719 MiB RSS-Summe, zuvor unter Last 1,8 GiB. Das ist kein eindeutiger
physischer Speicherwert. Die 188 MiB sind ausschließlich der isolierte Dokument-Suchvergleich.
Details, Grenzen, unabhängige Review und Rückbau:
`/Users/master/BASE/data/fe-instantfind-app-20261114/REPORT.md`.

### Speicher der gesamten App

Der lokale Speicher-Slice begrenzt vorbereitete Dateisuch-Reader auf 8 MiB SQLite-
Seitencache und 16 MiB Mapping pro Verbindung. Der vorhandene native Event-Helfer
übernimmt die Prozesswache; ältere Helfer behalten die bisherige Rückfallroute.
Nach zwei Sekunden ohne Arbeit werden unbenutzte JS-/SQLite-Arbeitspuffer freigegeben.
Modell, Vektorcaches, Dateiwächter und Journal bleiben erhalten.

Kontrollierter Dienstvergleich: 409 → 386 MiB RSS-Summe, 188 → 174 MiB physischer
Footprint, alle 80 Ergebnislisten samt Folgeseiten gleich. Die gesamte App lag nach
Neustart und Vergleichsanfragen bei 395 MiB RSS (vorher 744 MiB im älteren Prozessbaum);
unter 2.048 Dateiereignissen maximal 434 MiB beobachtet. Der Neustart-/Cacheeffekt
ist vom kleineren kontrollierten Codegewinn zu unterscheiden. Kein harter RAM-Deckel.
Neue DE/EN-Fragen: unverändert 8/12 Top20; vier Ziele fehlen im gewählten Quellordner.
Leerlaufprüfung, Einschränkungen und vollständige Belege:
`/Users/master/BASE/data/fe-app-memory-20261114/REPORT.md`.

Der abschließende reale Leerlauftest dauerte 11 Minuten 48 Sekunden ohne Suchanfragen.
Die erste neue Frage brauchte 71 ms, Modell und Reader blieben erhalten. Danach lag
die gesamte App bei 461 MiB RSS-Summe bzw. 241 MiB physischem Footprint. Dies ist der
spätere Messwert; der 395-MiB-Wert direkt nach Neustart ist kein dauerhafter Deckel.
