'use strict';

const { DataType, VariantArrayType, NodeClass } = require('node-opcua-client');
const { segmentsFromName, cleanSegment, uniqueId } = require('./ids');
const { flatten } = require('./flatten');
const { makeExcluder } = require('./settings');
const { kindOfDataType, scalarToIob } = require('./convert');

/** Höchste Tiefe beim Durchlaufen des Baums, schützt vor Schleifen */
const MAX_DEPTH = 32;
/** ReferenceType "HasProperty" (Eigenschaften wie EURange sind keine Datenpunkte) */
const HAS_PROPERTY = 'ns=0;i=46';
/** Bit "CurrentWrite" in UserAccessLevel */
const WRITE_BIT = 2;

/**
 * Löst die gewählten Knoten bis zum letzten Element auf: Ordner, Struct-Mitglieder (auch verschachtelt),
 * Array-Elemente. Erkennt dabei pro Variable selbst, ob der Server die Elemente einzeln anbietet
 * (Kinder-Knoten) oder nur als Paket (ein Wert mit mehreren Feldern oder Array-Werten).
 *
 * Blatt-Arten:
 *  - direct:  eine eigene Variable
 *  - element: ein Element eines Array-Werts (Schreiben per Index-Bereich)
 *  - bundle:  ein Feld eines Struct-Werts, den der Server nur als Ganzes liefert (nur lesbar)
 *
 * @param {object} opt Optionen
 * @param {object} opt.client OpcClient (browseMany, readNodeClasses, readVariableInfo)
 * @param {{nodeId: string, path: string[], group?: string, write?: boolean}[]} opt.selections Auswahl
 * @param {string} [opt.defaultGroup] Gruppe, wenn die Auswahl keine nennt
 * @returns {Promise<{leaves: object[], folders: object[], unreadable: object[]}>} Blätter, Elternknoten und nicht lesbare Auswahl
 */
async function resolveSelections(opt) {
    const { client, selections } = opt;
    const defaultGroup = opt.defaultGroup || 'standard';
    const used = new Set();
    const visited = new Set();
    const leaves = [];
    const folders = [];
    /** Auswahl, deren Knoten der Server gerade nicht kennt oder nicht liefert */
    const unreadable = [];
    const folderIds = new Set();

    const addFolder = (id, name, type, comment) => {
        if (!folderIds.has(id)) {
            folderIds.add(id);
            folders.push({ id, name, type, comment: comment || '' });
        } else if (comment) {
            // schon als Elternordner angelegt: Kommentar und Art nachtragen
            Object.assign(folders.find(f => f.id === id), { type, comment });
        }
    };
    /** Elternordner für jeden Pfad bis zur Wurzel anlegen (damit die Objektbäume lückenlos sind) */
    const addParents = idPath => {
        for (let i = 1; i < idPath.length; i++) {
            addFolder(idPath.slice(0, i).join('.'), idPath[i - 1], 'folder');
        }
    };

    // tiefere Auswahl zuerst: ihre Gruppe gewinnt gegen eine Auswahl weiter oben
    const roots = [...selections].filter(s => s && s.nodeId).sort((a, b) => (b.path || []).length - (a.path || []).length);
    const classes = await client.readNodeClasses(roots.map(r => r.nodeId));

    for (const root of roots) {
        if (visited.has(root.nodeId)) {
            continue;
        }
        const idPath = (root.path && root.path.length ? root.path : [root.nodeId]).flatMap(segmentsFromName);
        if (!classes.get(root.nodeId)) {
            unreadable.push({ nodeId: root.nodeId, rootId: idPath.join('.') });
            continue;
        }
        addParents(idPath);
        let frontier = [{
            nodeId: root.nodeId,
            idPath,
            name: (root.path || [root.nodeId]).slice(-1)[0],
            nodeClass: classes.get(root.nodeId),
            group: root.group || defaultGroup,
            write: root.write !== false,
            depth: 0,
            rootId: idPath.join('.'),
            rootLength: idPath.length,
            excluded: makeExcluder(root.exclude),
        }];
        frontier.forEach(n => visited.add(n.nodeId));

        while (frontier.length) {
            const refs = await client.browseMany(frontier.map(n => n.nodeId));
            const vars = frontier.filter(n => n.nodeClass === NodeClass.Variable);
            const info = vars.length ? await client.readVariableInfo(vars.map(n => n.nodeId)) : new Map();
            const next = [];
            for (const node of frontier) {
                const kids = (refs.get(node.nodeId) || [])
                    .filter(r => r.referenceTypeId && r.referenceTypeId.toString() !== HAS_PROPERTY)
                    .filter(r => !visited.has(r.nodeId.toString()));
                if (node.nodeClass !== NodeClass.Variable) {
                    addFolder(node.idPath.join('.'), node.name, 'folder');
                } else if (kids.length === 0) {
                    leafFromVariable(node, info.get(node.nodeId));
                    continue;
                } else {
                    // Variable mit Kinder-Knoten: der Server liefert die Elemente einzeln (z. B. Struct der S7-1500)
                    const own = info.get(node.nodeId);
                    addFolder(node.idPath.join('.'), node.name, 'channel', own && own.comment);
                }
                if (node.depth >= MAX_DEPTH) {
                    continue;
                }
                const mine = new Set();
                for (const ref of kids) {
                    const nodeId = ref.nodeId.toString();
                    visited.add(nodeId);
                    const display = (ref.displayName && ref.displayName.text) || (ref.browseName && ref.browseName.name) || nodeId;
                    if (node.excluded(display)) {
                        continue;
                    }
                    next.push({
                        nodeId,
                        idPath: node.idPath.concat(segmentsFromName(display)),
                        name: display,
                        nodeClass: ref.nodeClass,
                        group: node.group,
                        write: node.write,
                        depth: node.depth + 1,
                        rootId: node.rootId,
                        rootLength: node.rootLength,
                        excluded: node.excluded,
                    });
                    mine.add(nodeId);
                }
            }
            frontier = next;
        }
    }

    function makeLeaf(node, idSegments, extra) {
        // Ausschlussmuster gelten auch für Felder aus Paketen
        if (idSegments.some(segment => node.excluded(segment))) {
            return;
        }
        const segments = node.idPath.concat(idSegments);
        const id = uniqueId(used, segments.join('.'));
        addParents(id.split('.'));
        leaves.push({ id, group: node.group, rootId: node.rootId, jsonPath: segments.slice(node.rootLength), ...extra });
    }

    function leafFromVariable(node, a) {
        if (!a) {
            return;
        }
        const variant = a.value && a.value.value;
        const writableNode = node.write && (a.userAccess & WRITE_BIT) !== 0;
        let dataType = variant && variant.dataType !== DataType.Null ? variant.dataType : builtinOfTypeId(a.dataTypeId);
        const name = node.name;
        const arrayType = variant ? variant.arrayType : VariantArrayType.Scalar;

        if (variant && dataType === DataType.ExtensionObject) {
            // Struct nur als Paket: Felder einzeln lesbar machen, Schreiben nicht möglich
            addFolder(node.idPath.join('.'), name, 'channel', a.comment);
            for (const item of flatten(variant.value)) {
                makeLeaf(node, item.path.map(cleanSegment), {
                    mode: 'bundle', nodeId: node.nodeId, path: item.path, kind: item.kind, dataType: DataType.Null,
                    writable: false, name: item.path.join('.'),
                });
            }
            return;
        }
        if (variant && arrayType === VariantArrayType.Array) {
            const items = Array.from(variant.value);
            addFolder(node.idPath.join('.'), name, 'channel', a.comment);
            items.forEach((_, i) => makeLeaf(node, [String(i)], {
                mode: 'element', nodeId: node.nodeId, index: i, kind: kindOfDataType(dataType), dataType,
                writable: writableNode, name: `${name}[${i}]`, comment: a.comment,
            }));
            return;
        }
        makeLeaf(node, [], {
            mode: 'direct', nodeId: node.nodeId,
            kind: arrayType === VariantArrayType.Matrix ? 'string' : kindOfDataType(dataType),
            dataType, writable: writableNode && arrayType !== VariantArrayType.Matrix, name,
            matrix: arrayType === VariantArrayType.Matrix,
            unknown: !variant && dataType === DataType.Null,
            comment: a.comment,
        });
    }

    return { leaves, folders, unreadable };
}

/**
 * Eingebauter Datentyp aus der Typ-Knoten-ID (nur ns=0; sonst unbekannt).
 *
 * @param {object|null} typeId NodeId des Datentyps
 * @returns {number} DataType
 */
function builtinOfTypeId(typeId) {
    if (typeId && typeId.namespace === 0 && typeof typeId.value === 'number' && typeId.value > 0 && typeId.value <= 25) {
        return typeId.value;
    }
    return DataType.Null;
}

/**
 * Wert eines Blattes aus dem gelesenen Variant bestimmen.
 *
 * @param {object} leaf Blatt
 * @param {object} variant Variant des Knotens
 * @param {Map<string, any>} [flatCache] Zwischenspeicher: flatten-Ergebnis je Knoten (für bundle)
 * @returns {{has: boolean, val: any}} ob ein Wert vorhanden ist und welcher
 */
function leafValue(leaf, variant, flatCache) {
    if (!variant || variant.dataType === DataType.Null) {
        return { has: false, val: null };
    }
    if (leaf.mode === 'bundle') {
        let map = flatCache && flatCache.get(leaf.nodeId);
        if (!map) {
            map = new Map(flatten(variant.value).map(i => [i.path.join('\u0001'), i.value]));
            flatCache && flatCache.set(leaf.nodeId, map);
        }
        const key = leaf.path.join('\u0001');
        return map.has(key) ? { has: true, val: map.get(key) } : { has: false, val: null };
    }
    if (leaf.mode === 'element') {
        const arr = variant.value;
        if (!arr || leaf.index >= arr.length) {
            return { has: false, val: null };
        }
        return { has: true, val: scalarToIob(variant.dataType, arr[leaf.index]) };
    }
    if (leaf.matrix) {
        return { has: true, val: JSON.stringify(Array.from(variant.value)) };
    }
    return { has: true, val: scalarToIob(variant.dataType, variant.value) };
}

module.exports = { resolveSelections, leafValue, builtinOfTypeId };
