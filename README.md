# ioBroker.opcua-struct

OPC-UA-Client für ioBroker, der Structs, UDTs und Arrays **bis zum einzelnen Element** in eigene Datenpunkte auflöst.
Gedacht für eine S7 (S7-1500), läuft **neben** dem vorhandenen Adapter `opcua` und ersetzt ihn nicht.

*English: an OPC UA client that resolves structs, UDTs and arrays down to single data points. It runs next to the original `opcua` adapter.*

## Was er macht (Stand 0.7.0, Testversion)

- Auf der Seite **OPC UA Struct** (Menü links im Admin) hakst du Ordner, DBs, Structs oder Variablen an. Angehaktes wird immer komplett aufgelöst.
- Liefert der Server die Elemente einzeln (S7-1500), wird jedes Element einzeln gelesen und einzeln geschrieben.
- Liefert er nur das ganze Struct als Paket, werden die Felder zerlegt. Diese Datenpunkte sind **nur lesbar**.
- Arrays, die als ein Wert kommen, werden je Element angelegt und über den Index-Bereich geschrieben.
- IDs: `opcua-struct.0.vars.<Pfad wie im Baum>`, z. B. `…vars.Objects.CPU.DataBlocksGlobal.DB_Test.Motor.Drehzahl`, Array-Elemente als `…Werte.0`.
- Nur Kritisches wird dauernd überwacht (einstellbare Muster, dazu alles einzeln Angehakte). Der Rest wird in zwei Stufen (2 s und 10 s) in Blöcken gelesen, Einstellungen bei Bedarf, nicht benutzte Plätze gar nicht.
- Nach dem Schreiben oder Schalten wird der ganze Platz sofort nachgelesen.
- Gruppen mit eigenem Intervall je Auswahl-Eintrag (gelten für überwachte Werte).
- Im Baum stehen Kommentar und aktueller Wert. Liefert die S7 einen Kommentar, wird er zur Beschreibung des Datenpunkts.
- Bei Abbruch bleibt der letzte gültige Wert stehen. Nach 120 s (einstellbar) wird er als ungültig gekennzeichnet und `info.invalid` wird true.
- Suche im Baum; je Auswahl Ausschlussmuster und ein zusätzlicher JSON-Datenpunkt.
- Je Datenpunkt (Zahnrad) Gruppe, Mindeständerung, Faktor und Nachkommastellen; Anmeldung anonym, mit Passwort oder Zertifikat.
- Von sich aus wird nichts gelöscht (Löschen weggefallener Elemente ist einstellbar). Verschwundene Elemente werden nur markiert (`native.missing`), abgewählte mit `native.deselected`.

## Installation

Admin → Adapter → „Aus eigener URL installieren“ (GitHub-Symbol) → `https://github.com/julianr12314/ioBroker.opcua-struct`

Eine kurze Anleitung steht in [ANLEITUNG.md](ANLEITUNG.md), Änderungen in [CHANGELOG.md](CHANGELOG.md).

## Lizenz

MIT. Aufbau und Verhalten orientieren sich am Adapter [ioBroker.opcua](https://github.com/ioBroker/ioBroker.opcua) (Copyright Denis Haev, MIT), siehe [LICENSE](LICENSE).

## Changelog

Siehe [CHANGELOG.md](CHANGELOG.md).
