'use strict';

const { resolveSelections, leafValue } = require('./resolver');
const { iobToScalar, qualityOf } = require('./convert');
const { segmentsFromName } = require('./ids');

/** Qualität, wenn die Verbindung zum Server fehlt */
const Q_DISCONNECTED = 0x42;
/** Qualität für Datenpunkte, die es in der S7 nicht mehr gibt */
const Q_MISSING = 0x44;

const DEFAULT_GROUP = { name: 'standard', publishingInterval: 1000, samplingInterval: 500, queueSize: 1 };

/**
 * Verbindet die OPC-UA-Seite mit ioBroker: Auswahl auflösen, Datenpunkte anlegen (nie löschen),
 * abonnieren und Schreibbefehle weiterleiten.
 */
class Engine {
    /**
     * @param {object} adapter ioBroker-Adapter (namespace, config, log, *ObjectAsync, setStateAsync)
     * @param {object} client OpcClient
     */
    constructor(adapter, client) {
        this.adapter = adapter;
        this.client = client;
        /** Blätter nach ID (relativ zu "vars.") */
        this.byId = new Map();
        /** zuletzt geschriebener Wert je ID */
        this.last = new Map();
        this.running = null;
        this.again = false;
    }

    /** Gruppeneinstellungen zu einem Namen, sonst die erste Gruppe bzw. der Standard */
    group(name) {
        const groups = Array.isArray(this.adapter.config.groups) && this.adapter.config.groups.length
            ? this.adapter.config.groups
            : [DEFAULT_GROUP];
        return groups.find(g => g.name === name) || groups[0];
    }

    /** Die konfigurierte Auswahl */
    selections() {
        const toList = v => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
        // Skripte oder Werkzeuge können Listen als Objekt {"0": …} speichern, deshalb beides annehmen
        return toList(this.adapter.config.selection).map(e => ({ ...e, path: toList(e.path) }));
    }

    /**
     * Gleicht Auswahl, ioBroker-Objekte und Abonnements ab. Läuft nie doppelt; kommt während
     * eines Abgleichs eine weitere Anforderung, wird danach noch einmal abgeglichen.
     */
    async sync() {
        if (this.running) {
            this.again = true;
            return this.running;
        }
        this.running = (async () => {
            do {
                this.again = false;
                await this._sync();
            } while (this.again);
        })();
        try {
            await this.running;
        } finally {
            this.running = null;
        }
    }

    async _sync() {
        const { adapter, client } = this;
        const groups = this.group();
        const { leaves, folders } = await resolveSelections({ client, selections: this.selections(), defaultGroup: groups.name });
        const existing = await adapter.getAdapterObjectsAsync();
        const prefix = `${adapter.namespace}.vars.`;

        const limit = Math.max(Number(adapter.config.maxPoints) || 500, Number(adapter.config.approvedPoints) || 0);
        let active = leaves;
        let pending = 0;
        if (leaves.length > limit) {
            // Bestehende laufen weiter, neue erst nach Bestätigung
            active = leaves.filter(l => existing[prefix + l.id]);
            pending = leaves.length;
            adapter.log.warn(`Die Auswahl ergibt ${leaves.length} Datenpunkte (Grenze ${limit}). Neue Datenpunkte werden erst nach Bestätigung auf der Seite "OPC UA Struct" angelegt.`);
        }

        await adapter.setObjectNotExistsAsync('vars', { type: 'folder', common: { name: 'vars' }, native: {} });
        for (const folder of folders) {
            if (!pending || active.some(l => l.id.startsWith(`${folder.id}.`))) {
                await this._ensureFolder(folder, existing[`${prefix}${folder.id}`]);
            }
        }
        for (const leaf of active) {
            await this._ensureState(leaf, existing[prefix + leaf.id]);
        }
        await this._markGone(existing, prefix, new Set(leaves.map(l => l.id)));

        this.byId = new Map(active.map(l => [l.id, l]));
        this.last.clear();
        await adapter.setStateAsync('info.dataPoints', { val: active.length, ack: true });
        await adapter.setStateAsync('info.pendingPoints', { val: pending, ack: true });
        await this._subscribe(active);
        adapter.log.info(`Abgleich fertig: ${active.length} Datenpunkte${pending ? ` (${pending - active.length} warten auf Bestätigung)` : ''}`);
    }

    async _ensureFolder(folder, obj) {
        const id = `vars.${folder.id}`;
        const patch = commentPatch(obj, folder.comment);
        if (!obj) {
            await this.adapter.setObjectNotExistsAsync(id, {
                type: folder.type,
                common: { name: folder.name, ...patch.common },
                native: { ...patch.native },
            });
        } else if (patch.native) {
            await this.adapter.extendObjectAsync(id, patch);
        }
    }

    async _ensureState(leaf, obj) {
        const id = `vars.${leaf.id}`;
        const native = {
            nodeId: leaf.nodeId,
            mode: leaf.mode,
            index: leaf.index === undefined ? null : leaf.index,
            path: leaf.path || null,
            dataType: leaf.dataType,
            missing: false,
            deselected: false,
        };
        const common = {
            type: leaf.kind,
            read: true,
            write: leaf.writable,
            role: roleOf(leaf),
        };
        const comment = commentPatch(obj, leaf.comment);
        if (!obj) {
            await this.adapter.setObjectNotExistsAsync(id, {
                type: 'state',
                common: { name: leaf.name, ...common, ...comment.common },
                native: { ...native, ...comment.native },
            });
            return;
        }
        const changed = !!comment.native || obj.common.type !== common.type || obj.common.write !== common.write
            || Object.keys(native).some(k => JSON.stringify(obj.native && obj.native[k]) !== JSON.stringify(native[k]));
        if (changed) {
            // Name, Raum, Funktion und eigene Einstellungen des Nutzers bleiben unberührt
            await this.adapter.extendObjectAsync(id, { common: { ...common, ...comment.common }, native: { ...native, ...comment.native } });
        }
    }

    /** Datenpunkte, die nicht (mehr) aufgelöst werden, nur kennzeichnen. Gelöscht wird nichts. */
    async _markGone(existing, prefix, found) {
        const roots = this.selections().map(s => (s.path || []).flatMap(segmentsFromName).join('.')).filter(Boolean);
        for (const [fullId, obj] of Object.entries(existing)) {
            if (!fullId.startsWith(prefix) || obj.type !== 'state') {
                continue;
            }
            const rel = fullId.slice(prefix.length);
            if (found.has(rel)) {
                continue;
            }
            const selected = roots.some(r => rel === r || rel.startsWith(`${r}.`));
            const flag = selected ? 'missing' : 'deselected';
            if (obj.native && obj.native[flag]) {
                continue;
            }
            if (selected) {
                this.adapter.log.warn(`In der S7 nicht mehr vorhanden: vars.${rel}`);
            }
            await this.adapter.extendObjectAsync(`vars.${rel}`, { native: { missing: selected, deselected: !selected } });
            const state = await this.adapter.getStateAsync(`vars.${rel}`);
            if (state) {
                await this.adapter.setStateAsync(`vars.${rel}`, { val: state.val, ack: true, q: Q_MISSING });
            }
        }
    }

    async _subscribe(leaves) {
        await this.client.clearSubscriptions();
        /** @type {Map<string, Map<string, object[]>>} Gruppe -> Knoten -> Blätter */
        const targets = new Map();
        for (const leaf of leaves) {
            const g = this.group(leaf.group).name;
            if (!targets.has(g)) {
                targets.set(g, new Map());
            }
            const nodes = targets.get(g);
            if (!nodes.has(leaf.nodeId)) {
                nodes.set(leaf.nodeId, []);
            }
            nodes.get(leaf.nodeId).push(leaf);
        }
        for (const [name, nodes] of targets) {
            await this.client.monitor(this.group(name), [...nodes.keys()], (nodeId, dataValue) => {
                this._onData(nodes.get(nodeId), dataValue).catch(e => this.adapter.log.warn(`Wert von ${nodeId}: ${e.message}`));
            });
        }
    }

    async _onData(leaves, dataValue) {
        const source = this.adapter.config.timestampSource || 'source';
        const date = source === 'source' ? dataValue.sourceTimestamp : source === 'server' ? dataValue.serverTimestamp : null;
        const ts = date && date.getFullYear() > 2000 ? date.getTime() : undefined;
        const q = qualityOf(dataValue.statusCode);
        const cache = new Map();
        const writes = [];
        for (const leaf of leaves) {
            const { has, val } = leafValue(leaf, dataValue.value, cache);
            const before = this.last.get(leaf.id);
            if (!has && q === 0) {
                continue;
            }
            const value = has ? val : before ? before.val : null;
            // Aus Paketen und Arrays nur das schreiben, was sich geändert hat
            if (leaf.mode !== 'direct' && before && before.val === value && before.q === q) {
                continue;
            }
            this.last.set(leaf.id, { val: value, q });
            writes.push(this.adapter.setStateAsync(`vars.${leaf.id}`, { val: value, ack: true, q, ...(ts ? { ts } : {}) }));
        }
        await Promise.all(writes);
    }

    /** Bei Verbindungsverlust alle Werte als veraltet kennzeichnen */
    async markDisconnected() {
        for (const [id, { val }] of this.last) {
            await this.adapter.setStateAsync(`vars.${id}`, { val, ack: true, q: Q_DISCONNECTED });
        }
        this.last.clear();
    }

    /**
     * Schreibbefehl aus ioBroker (ack=false) an die S7 weitergeben.
     *
     * @param {string} id volle State-ID
     * @param {{val: any}} state State
     */
    async write(id, state) {
        const prefix = `${this.adapter.namespace}.vars.`;
        if (!id.startsWith(prefix)) {
            return;
        }
        const rel = id.slice(prefix.length);
        const leaf = this.byId.get(rel);
        if (!leaf) {
            this.adapter.log.warn(`Schreiben nicht möglich, Datenpunkt ist nicht aktiv: ${rel}`);
            return;
        }
        if (!leaf.writable) {
            this.adapter.log.warn(`Schreiben nicht möglich, nur lesbar: ${rel}`);
            await this._restore(rel);
            return;
        }
        try {
            const value = iobToScalar(leaf.dataType, state.val);
            if (typeof value === 'number' && !Number.isFinite(value)) {
                throw new Error(`"${state.val}" ist keine Zahl`);
            }
            await this.client.write(leaf.nodeId, leaf.dataType, value, leaf.mode === 'element' ? leaf.index : undefined);
            if (this.adapter.config.setAckOnWrite !== false) {
                await this.adapter.setStateAsync(`vars.${rel}`, { val: state.val, ack: true });
            }
        } catch (e) {
            this.adapter.log.warn(`Schreiben von ${rel} fehlgeschlagen: ${e.message}`);
            await this._restore(rel);
        }
    }

    /** Nach abgelehntem Schreiben den letzten echten Wert wieder anzeigen */
    async _restore(rel) {
        const before = this.last.get(rel);
        if (before) {
            await this.adapter.setStateAsync(`vars.${rel}`, { val: before.val, ack: true, q: before.q });
        }
    }

    /**
     * Zählt, was eine Auswahl ergeben würde, ohne etwas anzulegen.
     *
     * @param {object[]} selections Auswahl
     * @returns {Promise<{count: number, readOnly: number, sample: string[]}>} Vorschau
     */
    async preview(selections) {
        const { leaves } = await resolveSelections({ client: this.client, selections: selections || [] });
        return {
            count: leaves.length,
            readOnly: leaves.filter(l => !l.writable).length,
            sample: leaves.slice(0, 30).map(l => l.id),
        };
    }
}

/**
 * Änderungen, um den Kommentar der S7 als Beschreibung (common.desc) zu übernehmen.
 * Eine vom Nutzer selbst geschriebene Beschreibung wird nie überschrieben.
 *
 * @param {object|undefined} obj vorhandenes Objekt
 * @param {string} [comment] Kommentar aus der S7
 * @returns {{common?: object, native?: object}} leer, wenn nichts zu ändern ist
 */
function commentPatch(obj, comment) {
    const text = comment || '';
    const before = (obj && obj.native && obj.native.comment) || '';
    if (text === before) {
        return {};
    }
    const desc = obj && obj.common && obj.common.desc;
    const ours = !desc || desc === before;
    return { native: { comment: text }, ...(ours ? { common: { desc: text } } : {}) };
}

/** ioBroker-Rolle passend zum Typ */
function roleOf(leaf) {
    if (leaf.kind === 'boolean') {
        return leaf.writable ? 'switch' : 'indicator';
    }
    if (leaf.kind === 'number') {
        return leaf.writable ? 'level' : 'value';
    }
    if (leaf.kind === 'string') {
        return 'text';
    }
    return 'state';
}

module.exports = { Engine, DEFAULT_GROUP };
