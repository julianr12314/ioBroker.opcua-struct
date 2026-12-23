'use strict';

/**
 * Zerlegt einen dekodierten OPC-UA-Wert (Struct / ExtensionObject, verschachtelt, mit Arrays)
 * in einzelne Blätter. Reine Logik ohne Adapter, damit sie leicht testbar ist.
 *
 * Ergebnis: Liste von { path: string[], value, kind } mit kind = 'boolean' | 'number' | 'string' | 'mixed'
 */

const NUMERIC = new Set(['Byte', 'SByte', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Float', 'Double', 'Int64', 'UInt64', 'Counter', 'Duration', 'UtcTime']);

/** Maximale Verschachtelungstiefe, schützt vor Zyklen */
const MAX_DEPTH = 24;

/**
 * Wandelt eine 64-Bit-Zahl, die node-opcua als [hoch, tief] liefert, in eine Zahl um.
 *
 * @param {number[]} pair [hoch, tief]
 * @param {boolean} signed vorzeichenbehaftet
 * @returns {number} Zahl (bei sehr großen Werten mit Rundung)
 */
function int64ToNumber(pair, signed) {
    const hi = pair[0];
    const lo = pair[1] >>> 0;
    if (signed) {
        return (hi | 0) * 4294967296 + lo;
    }
    return (hi >>> 0) * 4294967296 + lo;
}

/**
 * Gehört das Objekt zu den "einfachen" OPC-UA-Typen, die als ein Wert gelten?
 *
 * @param {any} v Wert
 * @returns {boolean} true, wenn kein Struct
 */
function isLeafObject(v) {
    if (v instanceof Date || Buffer.isBuffer(v) || ArrayBuffer.isView(v)) {
        return true;
    }
    const name = v.constructor && v.constructor.name;
    return ['LocalizedText', 'QualifiedName', 'NodeId', 'ExpandedNodeId', 'StatusCode', 'ConstantStatusCode', 'Variant'].includes(name);
}

/**
 * Wandelt einen einfachen Wert in boolean/number/string um.
 *
 * @param {any} v Wert
 * @param {string} [fieldType] Typname laut Schema, falls bekannt (z. B. "Int64")
 * @returns {{value: any, kind: string}} umgewandelter Wert und Art
 */
function toLeaf(v, fieldType) {
    if (v === null || v === undefined) {
        return { value: null, kind: leafKindOfType(fieldType) };
    }
    if (Array.isArray(v) && (fieldType === 'Int64' || fieldType === 'UInt64') && v.length === 2) {
        return { value: int64ToNumber(v, fieldType === 'Int64'), kind: 'number' };
    }
    switch (typeof v) {
        case 'boolean':
            return { value: v, kind: 'boolean' };
        case 'number':
            return { value: Number.isNaN(v) ? null : v, kind: 'number' };
        case 'bigint':
            return { value: Number(v), kind: 'number' };
        case 'string':
            return { value: v, kind: 'string' };
        default:
    }
    if (v instanceof Date) {
        return { value: Number.isNaN(v.getTime()) ? null : v.toISOString(), kind: 'string' };
    }
    if (Buffer.isBuffer(v) || ArrayBuffer.isView(v)) {
        const buf = Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
        return { value: buf.toString('hex'), kind: 'string' };
    }
    const name = v.constructor && v.constructor.name;
    if (name === 'LocalizedText') {
        return { value: v.text === undefined ? null : v.text, kind: 'string' };
    }
    if (name === 'StatusCode' || name === 'ConstantStatusCode') {
        return { value: typeof v.value === 'number' ? v.value : String(v), kind: 'number' };
    }
    return { value: String(v), kind: 'string' };
}

/**
 * Leitet die Art eines Blattes aus dem Typnamen laut Schema ab.
 *
 * @param {string} [fieldType] Typname
 * @returns {string} boolean / number / string / mixed
 */
function leafKindOfType(fieldType) {
    if (fieldType === 'Boolean') {
        return 'boolean';
    }
    if (fieldType && NUMERIC.has(fieldType)) {
        return 'number';
    }
    if (fieldType === 'String') {
        return 'string';
    }
    return 'mixed';
}

/**
 * Felder eines Structs in Reihenfolge, mit Typnamen aus dem Schema, falls vorhanden.
 *
 * @param {object} obj dekodiertes Struct
 * @returns {{name: string, fieldType?: string}[]} Felder
 */
function structFields(obj) {
    const schema = obj.schema || (obj.constructor && obj.constructor.schema);
    if (schema && Array.isArray(schema.fields) && schema.fields.length) {
        // originalName = Schreibweise wie im Server (node-opcua macht den ersten Buchstaben klein)
        return schema.fields.map(f => ({ name: f.name, label: f.originalName || f.name, fieldType: f.fieldType }));
    }
    return Object.keys(obj)
        .filter(k => typeof obj[k] !== 'function' && !k.startsWith('_'))
        .map(k => ({ name: k, label: k }));
}

/**
 * Zerlegt einen Wert in Blätter.
 *
 * @param {any} value dekodierter Wert (Struct, Array oder einfacher Wert)
 * @param {string[]} [basePath] Pfad, unter dem die Blätter liegen
 * @param {string} [fieldType] Typname laut Schema, falls bekannt
 * @returns {{path: string[], value: any, kind: string}[]} Blätter
 */
function flatten(value, basePath = [], fieldType) {
    const out = [];
    walk(value, basePath, fieldType, 0, out);
    return out;
}

function walk(value, path, fieldType, depth, out) {
    if (depth > MAX_DEPTH) {
        return;
    }
    const isInt64 = fieldType === 'Int64' || fieldType === 'UInt64';
    if (Array.isArray(value) && !(isInt64 && value.length === 2 && typeof value[0] === 'number')) {
        value.forEach((item, i) => walk(item, path.concat(String(i)), fieldType, depth + 1, out));
        return;
    }
    if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value)) {
        // typisierte Arrays (z. B. Float32Array, Int16Array): jedes Element ein Blatt
        Array.from(value).forEach((item, i) => out.push({ path: path.concat(String(i)), ...toLeaf(item, fieldType) }));
        return;
    }
    if (value && typeof value === 'object' && !isLeafObject(value)) {
        for (const f of structFields(value)) {
            walk(value[f.name], path.concat(f.label), f.fieldType, depth + 1, out);
        }
        return;
    }
    out.push({ path, ...toLeaf(value, fieldType) });
}

module.exports = { flatten, toLeaf, int64ToNumber, leafKindOfType };
