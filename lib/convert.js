'use strict';

const { DataType } = require('node-opcua-client');
const { int64ToNumber } = require('./flatten');

/** Zahlentypen, die als ioBroker-"number" abgebildet werden */
const NUMBER_TYPES = new Set([
    DataType.SByte, DataType.Byte, DataType.Int16, DataType.UInt16, DataType.Int32, DataType.UInt32,
    DataType.Int64, DataType.UInt64, DataType.Float, DataType.Double, DataType.StatusCode,
]);

/**
 * Welche ioBroker-Art (boolean/number/string/mixed) gehört zu einem OPC-UA-Datentyp?
 *
 * @param {number} dataType Wert aus DataType (node-opcua)
 * @returns {'boolean'|'number'|'string'|'mixed'} Art
 */
function kindOfDataType(dataType) {
    if (dataType === DataType.Boolean) {
        return 'boolean';
    }
    if (NUMBER_TYPES.has(dataType)) {
        return 'number';
    }
    if (dataType === undefined || dataType === DataType.Null || dataType === DataType.ExtensionObject || dataType === DataType.Variant) {
        return 'mixed';
    }
    return 'string';
}

/**
 * Wandelt einen einzelnen OPC-UA-Wert (Skalar) in einen ioBroker-Wert um.
 *
 * @param {number} dataType DataType des Variants
 * @param {any} v Wert
 * @returns {boolean|number|string|null} ioBroker-Wert
 */
function scalarToIob(dataType, v) {
    if (v === undefined || v === null) {
        return null;
    }
    switch (dataType) {
        case DataType.Boolean:
            return !!v;
        case DataType.Int64:
            return Array.isArray(v) ? int64ToNumber(v, true) : Number(v);
        case DataType.UInt64:
            return Array.isArray(v) ? int64ToNumber(v, false) : Number(v);
        case DataType.StatusCode:
            return typeof v.value === 'number' ? v.value : Number(v);
        case DataType.DateTime:
            return v instanceof Date ? (Number.isNaN(v.getTime()) ? null : v.toISOString()) : String(v);
        case DataType.ByteString:
            return Buffer.isBuffer(v) ? v.toString('hex') : String(v);
        case DataType.LocalizedText:
            return v.text === undefined ? null : v.text;
        default:
    }
    if (typeof v === 'number') {
        return Number.isNaN(v) ? null : v;
    }
    if (typeof v === 'bigint') {
        return Number(v);
    }
    if (typeof v === 'boolean' || typeof v === 'string') {
        return v;
    }
    return String(v);
}

/**
 * Baut den OPC-UA-Wert (für Variant.value) aus einem ioBroker-Wert.
 *
 * @param {number} dataType Ziel-Datentyp
 * @param {any} val ioBroker-Wert
 * @returns {any} Wert für node-opcua
 */
function iobToScalar(dataType, val) {
    switch (dataType) {
        case DataType.Boolean:
            return val === true || val === 1 || val === '1' || String(val).toLowerCase() === 'true';
        case DataType.SByte:
        case DataType.Byte:
        case DataType.Int16:
        case DataType.UInt16:
        case DataType.Int32:
        case DataType.UInt32:
            return Math.round(Number(val));
        case DataType.Float:
        case DataType.Double:
            return Number(val);
        case DataType.Int64: {
            const n = Math.round(Number(val));
            return [Math.floor(n / 4294967296), n >>> 0];
        }
        case DataType.UInt64: {
            const n = Math.round(Number(val));
            return [Math.floor(n / 4294967296) >>> 0, n >>> 0];
        }
        case DataType.DateTime:
            return new Date(val);
        case DataType.String:
            return String(val);
        default:
            throw new Error(`Datentyp ${DataType[dataType] || dataType} kann nicht geschrieben werden`);
    }
}

/**
 * Qualität (ioBroker "q") aus dem OPC-UA-Statuscode.
 *
 * @param {{isGood: Function, isBad: Function}} status Statuscode
 * @returns {number} ioBroker-Qualität
 */
function qualityOf(status) {
    if (!status || status.isGood()) {
        return 0;
    }
    return status.isBad() ? 0x84 : 0x40;
}

module.exports = { kindOfDataType, scalarToIob, iobToScalar, qualityOf, NUMBER_TYPES };
