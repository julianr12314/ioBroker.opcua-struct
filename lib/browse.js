'use strict';

/**
 * Daten für den Baum der Auswahl-Seite: Kinder eines Knotens mit Kommentar und aktuellem Wert.
 * Alles in gebündelten Anfragen und ohne Abonnements, damit die S7 kaum belastet wird.
 */

const { DataType, VariantArrayType, NodeClass } = require('node-opcua-client');
const { scalarToIob } = require('./convert');
const { flatten } = require('./flatten');

const HAS_PROPERTY = 'ns=0;i=46';
/** Höchste Länge eines angezeigten Werts */
const MAX_TEXT = 60;

/** Kinder ohne Eigenschaften (wie EURange), denn die werden keine Datenpunkte */
function realChildren(refs) {
    return (refs || []).filter(r => !r.referenceTypeId || r.referenceTypeId.toString() !== HAS_PROPERTY);
}

function shorten(text) {
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function single(dataType, v) {
    const value = scalarToIob(dataType, v);
    if (typeof value === 'number' && !Number.isInteger(value)) {
        // Real/LReal ohne Rundungsreste anzeigen (49.98 statt 49.97999954223633)
        return Number(value.toPrecision(dataType === DataType.Float ? 7 : 12));
    }
    return value;
}

/**
 * Wert zur Anzeige im Baum.
 *
 * @param {object} dataValue gelesener DataValue
 * @returns {string} Text, leer wenn kein brauchbarer Wert da ist
 */
function formatValue(dataValue) {
    const variant = dataValue && dataValue.value;
    if (!variant || variant.dataType === DataType.Null || variant.value === null || variant.value === undefined) {
        return '';
    }
    if (dataValue.statusCode && dataValue.statusCode.isBad()) {
        return '';
    }
    if (variant.dataType === DataType.ExtensionObject) {
        return shorten(flatten(variant.value).map(i => `${i.path.join('.')}=${i.value}`).join(', '));
    }
    if (variant.arrayType !== VariantArrayType.Scalar) {
        return shorten(`[${Array.from(variant.value).map(v => single(variant.dataType, v)).join(', ')}]`);
    }
    const value = single(variant.dataType, variant.value);
    return value === null ? '' : shorten(String(value));
}

/**
 * Kinder eines Knotens für den Baum.
 *
 * @param {object} client OpcClient
 * @param {string} nodeId Knoten
 * @returns {Promise<object[]>} { nodeId, name, variable, hasChildren, comment, value }
 */
async function listChildren(client, nodeId) {
    const refs = realChildren((await client.browseMany([nodeId])).get(nodeId));
    const ids = refs.map(r => r.nodeId.toString());
    if (!ids.length) {
        return [];
    }
    const below = await client.browseMany(ids);
    const comments = await client.readComments(ids);
    const list = refs.map((r, i) => ({
        nodeId: ids[i],
        name: (r.displayName && r.displayName.text) || (r.browseName && r.browseName.name) || ids[i],
        variable: r.nodeClass === NodeClass.Variable,
        hasChildren: realChildren(below.get(ids[i])).length > 0,
        comment: comments.get(ids[i]) || '',
        value: '',
    }));
    const values = await readValues(client, list.filter(c => c.variable && !c.hasChildren).map(c => c.nodeId));
    for (const c of list) {
        c.value = values[c.nodeId] || '';
    }
    return list;
}

/**
 * Aktuelle Werte mehrerer Variablen.
 *
 * @param {object} client OpcClient
 * @param {string[]} nodeIds Variablen
 * @returns {Promise<Record<string, string>>} Anzeigetext je Knoten
 */
async function readValues(client, nodeIds) {
    const out = {};
    if (nodeIds.length) {
        const values = await client.readValues(nodeIds);
        for (const [id, dataValue] of values) {
            out[id] = formatValue(dataValue);
        }
    }
    return out;
}

module.exports = { listChildren, readValues, formatValue };
