# Anleitung 0.2.0

## Update
1. Admin → Adapter → „Aus eigener URL installieren“ → `https://github.com/julianr12314/ioBroker.opcua-struct`
2. Instanz `opcua-struct.0` neu starten, falls sie nicht von selbst neu startet.
3. Im Browser mit Strg+F5 neu laden.

## Testen
1. Menü links → **OPC UA Struct**, Baum aufklappen: ganz rechts stehen die Werte und ändern sich alle paar Sekunden.
2. Zeilen ohne Unterpunkte haben keinen Pfeil.
3. Eine Variable mit Kommentar in TIA ansehen: steht der Kommentar zwischen Name und Wert?
4. Unter Objekte den Datenpunkt öffnen: der Kommentar steht als Beschreibung (`common.desc`) drin.

Bleibt die Kommentar-Spalte überall leer, schickt die S7 über OPC UA keinen Kommentar.

## Update-Hinweis
Verbindung, Gruppen, Auswahl und Datenpunkte bleiben erhalten. Eigene Beschreibungen werden nicht überschrieben.

## Installation (neu)
Wie beim Update, danach eine Instanz anlegen und die Server-Adresse eintragen.
