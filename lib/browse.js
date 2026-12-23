'use strict';

/**
 * Daten für den Baum der Auswahl-Seite: Kinder eines Knotens mit Kommentar und aktuellem Wert.
 * Alles in gebündelten Anfragen und ohne Abonnements, damit die S7 kaum belastet wird.
 */

const { DataType, VariantArrayType, NodeClass } = require('node-opcua-client');
const { scalarToIob } = require('./convert');
const { flatten } = require('./flatten');
const { builtinOfTypeId } = require('./resolver');

const HAS_PROPERTY = 'ns=0;i=46';
/** Höchste Länge eines angezeigten Werts */
const MAX_TEXT = 60;

/** OPC-UA-Datentypen mit den Namen, die man aus TIA kennt */
const TIA_TYPES = {
    Boolean: 'Bool', SByte: 'SInt', Byte: 'Byte', Int16: 'Int', UInt16: 'UInt', Int32: 'DInt', UInt32: 'UDInt',
    Int64: 'LInt', UInt64: 'ULInt', Float: 'Real', Double: 'LReal', String: 'String', DateTime: 'DateTime',
    ByteString: 'Bytes', ExtensionObject: 'Struct', LocalizedText: 'Text',
};

/**
 * Anzeige-Typ einer Variablen.
 *
 * @param {object} info Attribute aus readVariableInfo
 * @param {string[]} childNames Namen der Unterpunkte (leer, wenn keine)
 * @returns {string} z. B. "Bool", "Struct", "Array"; leer, wenn unbekannt
 */
function typeName(info, childNames) {
    const variant = info && info.value && info.value.value;
    const isArray = (info && info.valueRank >= 1) || (variant && variant.arrayType === VariantArrayType.Array);
    if (childNames.length) {
        return isArray || childNames.every(n => /^\d+$|\[\d+\]$/.test(n)) ? 'Array' : 'Struct';
    }
    if (isArray) {
        return 'Array';
    }
    const dataType = variant && variant.dataType !== DataType.Null ? variant.dataType : builtinOfTypeId(info && info.dataTypeId);
    return TIA_TYPES[DataType[dataType]] || '';
}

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
 * @returns {Promise<object[]>} { nodeId, name, variable, hasChildren, type, comment, value }
 */
async function listChildren(client, nodeId) {
    const refs = realChildren((await client.browseMany([nodeId])).get(nodeId));
    const ids = refs.map(r => r.nodeId.toString());
    if (!ids.length) {
        return [];
    }
    const below = await client.browseMany(ids);
    const comments = await client.readComments(ids);
    const variables = refs.filter(r => r.nodeClass === NodeClass.Variable).map(r => r.nodeId.toString());
    const infos = variables.length ? await client.readVariableInfo(variables) : new Map();
    return refs.map((r, i) => {
        const children = realChildren(below.get(ids[i]));
        const variable = r.nodeClass === NodeClass.Variable;
        const info = infos.get(ids[i]);
        return {
            nodeId: ids[i],
            name: (r.displayName && r.displayName.text) || (r.browseName && r.browseName.name) || ids[i],
            variable,
            hasChildren: children.length > 0,
            type: variable ? typeName(info, children.map(c => (c.displayName && c.displayName.text) || c.browseName.name || '')) : '',
            comment: comments.get(ids[i]) || '',
            value: variable && !children.length && info ? formatValue(info.value) : '',
        };
    });
}

/** Grenzen der Suche, damit sie die S7 nicht überlastet */
const SEARCH_MAX_NODES = 30000;
const SEARCH_MAX_HITS = 200;
const SEARCH_CACHE_MS = 60000;
/** Der Server-eigene Diagnosezweig (ns=0;i=2253) wird nicht durchsucht */
const SKIP = new Set(['ns=0;i=2253']);

/** Liest den ganzen Baum unter "Objects" (nur Namen), Ebene für Ebene gebündelt */
async function readTree(client) {
    const all = [];
    const visited = new Set(['ns=0;i=85']);
    let frontier = [{ nodeId: 'ns=0;i=85', path: ['Objects'] }];
    while (frontier.length && all.length < SEARCH_MAX_NODES) {
        const refs = await client.browseMany(frontier.map(n => n.nodeId));
        const next = [];
        for (const node of frontier) {
            for (const r of realChildren(refs.get(node.nodeId))) {
                const nodeId = r.nodeId.toString();
                if (visited.has(nodeId) || SKIP.has(nodeId) || all.length >= SEARCH_MAX_NODES) {
                    continue;
                }
                visited.add(nodeId);
                const name = (r.displayName && r.displayName.text) || (r.browseName && r.browseName.name) || nodeId;
                const entry = { nodeId, name, path: node.path.concat(name), variable: r.nodeClass === NodeClass.Variable, hasChildren: false };
                all.push(entry);
                next.push(entry);
                if (node.entry) {
                    node.entry.hasChildren = true;
                }
            }
        }
        frontier = next.map(entry => ({ nodeId: entry.nodeId, path: entry.path, entry }));
    }
    return { all, complete: all.length < SEARCH_MAX_NODES };
}

/**
 * Sucht im Baum des Servers nach Namen. Mehrere Wörter müssen alle im Pfad vorkommen.
 *
 * @param {object} client OpcClient
 * @param {string} text Suchtext
 * @param {{time?: number, tree?: object}} cache Zwischenspeicher für aufeinanderfolgende Suchen
 * @returns {Promise<{hits: object[], more: boolean}>} Treffer wie bei listChildren, mit "path"
 */
async function searchTree(client, text, cache) {
    const words = String(text || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) {
        return { hits: [], more: false };
    }
    if (!cache.tree || Date.now() - cache.time > SEARCH_CACHE_MS) {
        cache.tree = await readTree(client);
        cache.time = Date.now();
    }
    const matches = cache.tree.all.filter(e => {
        const path = e.path.join('/').toLowerCase();
        const name = e.name.toLowerCase();
        // mindestens ein Wort trifft den Namen selbst, sonst würde alles unter einem Treffer mit erscheinen
        return words.every(w => path.includes(w)) && words.some(w => name.includes(w));
    });
    const hits = matches.slice(0, SEARCH_MAX_HITS);
    const variables = hits.filter(h => h.variable).map(h => h.nodeId);
    const infos = variables.length ? await client.readVariableInfo(variables) : new Map();
    const comments = hits.length ? await client.readComments(hits.map(h => h.nodeId)) : new Map();
    return {
        more: matches.length > hits.length || !cache.tree.complete,
        hits: hits.map(h => {
            const info = infos.get(h.nodeId);
            return {
                ...h,
                type: h.variable ? (h.hasChildren ? (info && info.valueRank >= 1 ? 'Array' : 'Struct') : typeName(info, [])) : '',
                comment: comments.get(h.nodeId) || '',
                value: h.variable && !h.hasChildren && info ? formatValue(info.value) : '',
            };
        }),
    };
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

module.exports = { listChildren, readValues, formatValue, searchTree };
