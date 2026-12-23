'use strict';

/**
 * Hilfsfunktionen für ioBroker-IDs. Die IDs bleiben stabil: gleicher Pfad -> gleiche ID.
 * Aufbau: <namespace>.vars.<Anzeigenamen entlang des Pfades ab Root>
 */

/** Zeichen, die in ioBroker-IDs nicht erlaubt sind, und der Punkt (Trenner) */
const FORBIDDEN = /[\][*,;'"&`<>?\s.\\/]/g;

/**
 * Macht aus einem Namen ein gültiges ID-Segment.
 *
 * @param {string} name Anzeigename aus dem OPC-UA-Baum
 * @returns {string} gültiges Segment ohne Punkt
 */
function cleanSegment(name) {
    const s = String(name === undefined || name === null ? '' : name)
        .replace(FORBIDDEN, '_')
        .replace(/^_+$/, '_');
    return s === '' ? '_' : s;
}

/**
 * Zerlegt einen Namen in ID-Segmente. Ein Name wie `Werte[3]` wird zu `Werte` und `3`,
 * damit Array-Elemente unter dem Array liegen (`Werte.3`), egal ob der Server die Elemente
 * einzeln liefert oder nur als Paket.
 *
 * @param {string} name Anzeigename
 * @returns {string[]} Segmente
 */
function segmentsFromName(name) {
    const text = String(name === undefined || name === null ? '' : name);
    const m = /^(.*?)((?:\[\d+\])+)$/.exec(text);
    if (!m || m[1] === '') {
        return [cleanSegment(text)];
    }
    const result = [cleanSegment(m[1])];
    const re = /\[(\d+)\]/g;
    let n;
    while ((n = re.exec(m[2])) !== null) {
        result.push(n[1]);
    }
    return result;
}

/**
 * Hängt ein Segment an, ohne dass zwei verschiedene Knoten dieselbe ID bekommen.
 *
 * @param {Set<string>} used schon vergebene IDs (relativ zu vars.)
 * @param {string} id gewünschte ID
 * @returns {string} freie ID (bei Doppelung mit _2, _3 ... ergänzt)
 */
function uniqueId(used, id) {
    let candidate = id;
    let n = 2;
    while (used.has(candidate)) {
        candidate = `${id}_${n++}`;
    }
    used.add(candidate);
    return candidate;
}

module.exports = { cleanSegment, segmentsFromName, uniqueId };
