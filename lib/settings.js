'use strict';

const { readMode } = require('./plan');

/**
 * Einstellungen je Auswahl und je Datenpunkt: Ausschlussmuster, Umrechnung, Mindeständerung.
 * Reine Logik ohne Adapter.
 */

/**
 * Baut aus "Reserve, *_alt" eine Prüffunktion für Namen. Ein Muster ohne * trifft, wenn es im Namen
 * vorkommt; mit * muss der ganze Name passen. Groß-/Kleinschreibung ist egal.
 *
 * @param {string} [text] Muster, durch Komma, Semikolon oder Zeilenumbruch getrennt
 * @returns {(name: string) => boolean} true = ausschließen
 */
function makeExcluder(text) {
    const patterns = String(text || '')
        .split(/[,;\n]/)
        .map(p => p.trim().toLowerCase())
        .filter(Boolean)
        .map(p => (p.includes('*')
            ? new RegExp(`^${p.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
            : p));
    if (!patterns.length) {
        return () => false;
    }
    return name => {
        const n = String(name).toLowerCase();
        return patterns.some(p => (typeof p === 'string' ? n.includes(p) : p.test(n)));
    };
}

/** Zahl aus einer Eingabe oder undefined, wenn leer/ungültig */
function optionalNumber(v) {
    if (v === undefined || v === null || v === '') {
        return undefined;
    }
    const n = Number(String(v).replace(',', '.'));
    return Number.isFinite(n) ? n : undefined;
}

/**
 * Eigene Einstellungen eines Datenpunkts (Zahnrad in den Objekten).
 *
 * @param {object|undefined} obj ioBroker-Objekt
 * @param {string} namespace z. B. opcua-struct.0
 * @returns {{group?: string, read?: string, minChange?: number, factor?: number, decimals?: number}} nur gesetzte Werte
 */
function readCustom(obj, namespace) {
    const c = obj && obj.common && obj.common.custom && obj.common.custom[namespace];
    const out = {};
    if (!c || c.enabled === false) {
        return out;
    }
    if (c.group) {
        out.group = String(c.group);
    }
    if (readMode(c.read)) {
        out.read = c.read;
    }
    const minChange = optionalNumber(c.minChange);
    if (minChange !== undefined && minChange >= 0) {
        out.minChange = minChange;
    }
    const factor = optionalNumber(c.factor);
    if (factor !== undefined && factor !== 0 && factor !== 1) {
        out.factor = factor;
    }
    const decimals = optionalNumber(c.decimals);
    if (decimals !== undefined && decimals >= 0 && decimals <= 10) {
        out.decimals = Math.round(decimals);
    }
    return out;
}

/**
 * Rechnet den Wert der S7 für ioBroker um (nur Zahlen).
 *
 * @param {any} raw Wert aus der S7
 * @param {{factor?: number, decimals?: number}} settings Einstellungen
 * @returns {any} umgerechneter Wert
 */
function toDisplay(raw, settings) {
    if (typeof raw !== 'number') {
        return raw;
    }
    let v = raw * (settings.factor === undefined ? 1 : settings.factor);
    if (settings.decimals !== undefined) {
        v = Number(v.toFixed(settings.decimals));
    } else if (settings.factor !== undefined) {
        // Rundungsreste der Multiplikation entfernen (z. B. 3 * 0.1)
        v = Number(v.toPrecision(12));
    }
    return v;
}

/**
 * Gegenrichtung beim Schreiben.
 *
 * @param {any} val Wert aus ioBroker
 * @param {{factor?: number}} settings Einstellungen
 * @returns {any} Wert für die S7
 */
function fromDisplay(val, settings) {
    if (settings.factor === undefined) {
        return val;
    }
    const n = Number(val);
    return Number.isFinite(n) ? n / settings.factor : val;
}

/**
 * Setzt die Werte der Blätter zu einem verschachtelten JSON-Objekt zusammen.
 *
 * @param {{path: string[], value: any}[]} entries Blätter
 * @returns {any} Objekt; Ebenen mit den Schlüsseln 0..n-1 werden zu Arrays
 */
function buildJson(entries) {
    const root = Object.create(null);
    for (const { path, value } of entries) {
        let node = root;
        path.forEach((key, i) => {
            if (i === path.length - 1) {
                node[key] = value;
            } else {
                if (typeof node[key] !== 'object' || node[key] === null) {
                    node[key] = Object.create(null);
                }
                node = node[key];
            }
        });
    }
    const convert = node => {
        if (node === null || typeof node !== 'object') {
            return node;
        }
        const keys = Object.keys(node);
        if (keys.length && keys.every(k => /^\d+$/.test(k))) {
            return keys.sort((a, b) => a - b).map(k => convert(node[k]));
        }
        return Object.fromEntries(keys.map(k => [k, convert(node[k])]));
    };
    return convert(root);
}

module.exports = { makeExcluder, readCustom, toDisplay, fromDisplay, buildJson, optionalNumber };
