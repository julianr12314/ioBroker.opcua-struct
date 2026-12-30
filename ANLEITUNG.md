# Anleitung 0.5.0

## Update
1. Admin → Adapter → „Aus eigener URL installieren“ → `https://github.com/julianr12314/ioBroker.opcua-struct`
2. Instanz `opcua-struct.0` neu starten, falls sie nicht von selbst neu startet. Sie startet einmal zusätzlich, um die neuen Einstellungen zu ergänzen.
3. Browser mit Strg+F5 neu laden.

## Testen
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
Verbindung, Gruppen, Auswahl, Datenpunkte und eigene Einstellungen bleiben erhalten. Die Haltezeit steht nach dem Update auf 120 s.
„Weggefallene Elemente: löschen“ löscht auch Raum, Funktion und History-Einstellungen dieser Datenpunkte.

## Installation (neu)
Wie beim Update, danach eine Instanz anlegen und die Server-Adresse eintragen.
