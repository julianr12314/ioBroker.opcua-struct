# Changelog

## 0.4.1 (2026-12-23)

- Behoben: Setzt die SPS einen geschriebenen Wert sofort zurück (Taster, Quittieren), blieb er in ioBroker stehen. Der Adapter liest ihn jetzt nach Abtast- plus Sendeintervall zurück und trägt den echten Stand ein.

## 0.4.0 (2026-12-23) – Schritt 2

- Suche im Baum
- Je Auswahl: Elemente nach Namen ausschließen (z. B. `Reserve`, `*_alt`), zusätzlich alles als JSON (`…_json`)
- Je Datenpunkt (Zahnrad unter Objekte): Gruppe, Mindeständerung, Umrechnungsfaktor, Nachkommastellen
- Adapter: Mindeständerung für alle Zahlen
- Änderungen am DB: automatisch (wie bisher), nur per Knopf oder aus
- Weggefallene Elemente: kennzeichnen (wie bisher), löschen oder ignorieren
- Anmeldung mit Benutzer-Zertifikat (PEM)
- Nach dem Update ergänzt der Adapter fehlende Angaben in der Instanz selbst (ein zusätzlicher Neustart)

## 0.3.0 (2026-12-23)

- Auswahl-Baum besser lesbar: Werte größer und farbig (true grün, false grau, Zahlen blau)
- Neue Spalte mit dem Datentyp (Bool, Int, Real, Struct, Array …)
- Abwechselnd getönte Zeilen, Zeile unter der Maus hervorgehoben, Structs und Arrays fett
- Schmalere Tabelle (Größe unten rechts mit der Maus veränderbar), Kopfzeile bleibt beim Scrollen stehen
- Kommentar-Spalte erscheint nur noch, wenn eigene Variablen Kommentare haben

## 0.2.0 (2026-12-23)

- Auswahl-Seite: aktueller Wert rechts im Baum, wird alle 3 Sekunden aufgefrischt (nur sichtbare Zeilen, ohne Abos)
- Auswahl-Seite: Kommentar der Variable (OPC-UA-Attribut „Description“) zwischen Name und Wert
- Der Kommentar wird als Beschreibung (`common.desc`) in Datenpunkt bzw. Kanal übernommen; eigene Beschreibungen werden nicht überschrieben
- Kein Pfeil mehr an Knoten, unter denen nichts kommt

## 0.1.0 (2026-12-23) – erste Testversion (Schritt 1)

- Structs, UDTs und Arrays bis zum einzelnen Element in Datenpunkte auflösen
- Erkennt selbst, ob der Server Elemente einzeln oder nur als Paket liefert
- Elemente einzeln schreiben (Pakete sind nur lesbar)
- Gruppen mit eigenem Sende- und Abtastintervall
- Verbindung: anonym oder Benutzer/Passwort, optional Signieren/Verschlüsseln, automatisches Neuverbinden
- Auswahl-Seite im Admin mit Vorschau; Nachfrage ab einer einstellbaren Zahl Datenpunkte
- Nichts wird gelöscht; verschwundene Elemente werden nur markiert
