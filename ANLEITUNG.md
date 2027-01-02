# Anleitung 0.7.0

## Update
1. Admin → Adapter → „Aus eigener URL installieren“ → `https://github.com/julianr12314/ioBroker.opcua-struct`
2. Instanz `opcua-struct.0` neu starten, falls sie nicht von selbst neu startet. Sie startet einmal zusätzlich, um die neuen Einstellungen zu ergänzen.
3. Browser mit Strg+F5 neu laden.

## Testen (neu in 0.7.0)
1. Im Log steht „Abgleich fertig: … überwacht, … mittel, … langsam, … bei Bedarf, … nicht benutzt“.
2. Ein Licht in TIA oder am Wandtaster schalten: `Anz.Ein` und die Helligkeit (`Anz.Ist.Proz`) ändern sich in ioBroker innerhalb von etwa einer Sekunde.
3. Ist das Schreiben für den DB angehakt: einen Befehl aus ioBroker schreiben, der Platz wird sofort nachgelesen.

## Testen (aus 0.6.0)
1. Im Log steht nach dem Start „Abgleich fertig: … überwacht, … im Takt, … bei Bedarf, … nicht benutzt“. `info.monitored` ist jetzt klein.
2. Seite **OPC UA Struct**: „Alles jetzt lesen“ drücken. Danach stehen auch die Werte der nicht benutzten Plätze da.
3. In TIA `Einst.Benutzt` am Zimmer und an einem Licht auf true setzen: nach höchstens etwa 10 s je Ebene liest der Adapter den Platz mit.
4. In TIA eine Einstellung dieses Lichts ändern: ioBroker zeigt sie erst nach „Alles jetzt lesen“ (oder mit eigenem Takt für Einstellungen).
5. Ein Licht schalten: `Anz.Ein` ändert sich sofort.

## Lesearten einstellen
- Instanz-Einstellungen, Reiter **Lesen**: was kritisch ist, was Einstellungen sind, Kennung „Platz benutzt“, die Takte und die Zeiten fürs Nachlesen.
- Muster sind Teile des Pfads, `*` steht für beliebige Zeichen in einem Teil: `Licht.*.Anz.Ein` trifft jedes Licht.
- Ausnahmen: je Auswahl (Spalte „Lesen“) oder je Datenpunkt (Zahnrad, „Lesen“).

## Testen (Grundfunktionen)
- **Kurze Trennung:** Netzwerkkabel der S7 für etwa 1 Minute ziehen (oder in TIA laden). Unter Objekte bleiben alle Werte stehen, `info.connection` wird false, `info.invalid` bleibt false. Nach dem Verbinden kommen wieder neue Werte.
- **Lange Trennung:** länger als 2 Minuten. Die Werte bleiben stehen, `info.invalid` wird true und im Log steht eine einzige Warnung. Nach dem Verbinden geht `info.invalid` wieder auf false.

0. Unter Objekte bei „Quittieren“ eine 1 schreiben: Sie steht kurz da und springt nach etwa 1,5 Sekunden (bei den Standardintervallen) auf 0, wenn die SPS das Bit zurückgesetzt hat.
1. Seite **OPC UA Struct**: oben rechts vom „Neu laden“ ins Suchfeld einen Namen tippen und Enter drücken. Feld leeren = wieder der Baum.
2. Bei einem ausgewählten Struct „Elemente ausschließen“ (z. B. `Reserve`) und „als JSON“ setzen, speichern. Unter Objekte fehlen die ausgeschlossenen, `…_json` ist da.
3. Unter Objekte bei einem Zahlen-Datenpunkt auf das Zahnrad: `opcua-struct.0` aktivieren, Faktor `0,1` und 1 Nachkommastelle setzen, speichern. Der Wert ändert sich sofort.
4. Einen unkritischen Wert schreiben und in TIA prüfen (auch mit Faktor).
5. Nur falls du ihn brauchst: Instanz-Einstellungen → Anmeldung „Zertifikat“.

## Wo was eingestellt wird
- Instanz-Einstellungen: Verbindung, Gruppen, Mindeständerung, Zeitstempel, Haltezeit für den letzten Wert, DB-Änderungen, weggefallene Elemente, Grenze.
- Seite „OPC UA Struct“: Auswahl, Gruppe, Schreiben, Ausschließen, JSON.
- Zahnrad am Datenpunkt: Gruppe, Mindeständerung, Faktor, Nachkommastellen.

## Update-Hinweis
Verbindung, Gruppen, Auswahl, Datenpunkte, Werte und eigene Einstellungen bleiben erhalten. Angehakte DBs und Structs werden nach dem Update nach den neuen Regeln gelesen, einzeln angehakte Werte weiter dauernd überwacht. Bei nicht benutzten Plätzen bleibt der zuletzt gelesene Wert stehen.
„Weggefallene Elemente: löschen“ löscht auch Raum, Funktion und History-Einstellungen dieser Datenpunkte.

## Installation (neu)
Wie beim Update, danach eine Instanz anlegen und die Server-Adresse eintragen.
