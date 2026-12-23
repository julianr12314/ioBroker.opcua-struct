# Anleitung 0.1.0

## Installation / Update
1. Admin → Adapter → „Aus eigener URL installieren“ → `https://github.com/julianr12314/ioBroker.opcua-struct`
2. Instanz `opcua-struct.0` anlegen (der alte `opcua.0` bleibt unverändert).
3. In den Instanz-Einstellungen die Server-Adresse eintragen (wie in `opcua.0`), speichern.

## Testen
1. Instanz muss grün werden (`opcua-struct.0.info.connection` = true).
2. Menü links → **OPC UA Struct** öffnen (bei Bedarf über den Stift im Menü einblenden).
3. Ein Struct oder DB anhaken → „Vorschau“ → die Zahl prüfen → „Speichern“.
4. Unter Objekte → `opcua-struct.0.vars…` müssen alle Elemente einzeln mit Wert stehen.
5. Einen unkritischen Wert ändern (ack aus) und in TIA prüfen, dass nur dieses Element geändert wurde.
6. Ein Array prüfen: Sind die Elemente `….0`, `….1` da, lässt sich eines schreiben?

## Update-Hinweis
Erste Version, es gibt noch nichts zu übernehmen. Einstellungen und Datenpunkte bleiben bei späteren Updates erhalten.

## Noch nicht drin (Schritt 2)
Zertifikats-Anmeldung, „nur letzten Wert/Mindeständerung“, Umrechnungsfaktor, Ausschlussfilter, JSON zusätzlich, Suche im Baum, Einheiten/Grenzen aus der S7.
