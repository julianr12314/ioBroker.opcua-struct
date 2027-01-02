# Changelog

## 0.7.0 (2027-01-02)

- Neu: Nach jedem Schreiben liest der Adapter den ganzen Platz sofort nach (100 ms) und kurz danach noch einmal (1 s, frühestens nach Abtasten und Senden der Gruppe). Beide Zeiten sind einstellbar.
- Neu: Dasselbe, wenn sich ein überwachter Wert in der S7 ändert, zum Beispiel durch den Wandtaster. Helligkeit und Farbtemperatur kommen so gleich mit.
- Neu: Stufe „mittel“, Standard alle 2 s, für Helligkeit, Farbtemperatur und Status. Zuordnung und Zeit sind einstellbar (Reiter „Lesen“), auch je Auswahl und je Datenpunkt.
- Geändert: Der bisherige 10-s-Takt heißt jetzt „langsam“. Werte, die die S7 wegen voller Grenze nicht überwacht, werden im mittleren Takt gelesen.

## 0.6.0 (2027-01-02)

- Neu: Dauernd überwacht wird nur noch Kritisches. Startwert: Störung und Warnung, Ein/Aus der Lichter, Rollo-Stellung, Kontakte (Tür und Fenster) und Schloss. Die Liste ist einstellbar (Instanz-Einstellungen, Reiter „Lesen“).
- Neu: Einzeln angehakte Werte werden immer überwacht, so wie bisher (z. B. Rauchmelder, Toggle, Quittieren).
- Neu: Alle übrigen Anzeigen und Messwerte liest der Adapter in Blöcken, Standard alle 10 s. Das zählt in der S7 nicht zu den überwachten Elementen.
- Neu: Einstellungen (`Einst`, `Kenn`) liest er beim Start, nach jedem Schreiben in den Platz und auf Knopfdruck, auf Wunsch auch im eigenen Takt.
- Neu: Von nicht benutzten Plätzen (`Einst.Benutzt` = false) liest er nur dieses Bit. Wird der Platz eingeschaltet, kommt der Rest von selbst dazu.
- Neu: Knopf „Alles jetzt lesen“ auf der Auswahl-Seite und als Datenpunkt `info.readAll`, auch für nicht benutzte Plätze.
- Neu: Leseart je Auswahl und je Datenpunkt (Zahnrad) fest wählbar: dauernd, im Takt, bei Bedarf.
- Neu: `info.monitored` zeigt, wie viele Elemente überwacht werden; die Vorschau zeigt die Aufteilung.
- Behoben: Lehnte die S7 weitere überwachte Elemente ab, blieben Werte ohne Meldung leer. Jetzt steht eine Warnung im Log und die Werte werden stattdessen im Takt gelesen.
- Behoben: Datenpunkte, die noch nie einen Wert bekamen, werden nach der Haltezeit als ungültig gekennzeichnet.

## 0.5.0 (2026-12-30)

- Neu: Der letzte gültige Wert bleibt stehen, wenn die Verbindung abbricht oder die S7 einen Wert kurz nicht liefert. Es wird nie ein leerer Wert oder eine 0 eingetragen.
- Neu: „Letzten Wert halten (s)“ (Reiter Erweitert, Standard 120). Dauert die Störung länger, bleibt der Wert stehen, wird aber als ungültig gekennzeichnet (`q`), `info.invalid` wird true und es gibt eine einzige Warnung im Log.
- Behoben: Schlug das Einlesen nach dem Wiederverbinden fehl, kamen bis zur nächsten Trennung keine Werte mehr. Der Adapter wiederholt es jetzt nach 5 s bis 1 min.
- Behoben: Variablen, die beim Einlesen kurz nicht lesbar waren, wurden aufgegeben. Sie werden jetzt erneut geprüft.
- Behoben: Bricht der Server nur das Abonnement ab, wird es neu angelegt.
- Behoben: Leere Eingaben (null oder leeres Feld) wurden als 0 in die S7 geschrieben. Sie werden jetzt mit einer Warnung abgelehnt.
- Behoben: „Neu verbinden nach“ mit 1 s verhinderte die Verbindung.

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
