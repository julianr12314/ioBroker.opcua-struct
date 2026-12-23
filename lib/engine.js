'use strict';

const { resolveSelections, leafValue } = require('./resolver');
const { iobToScalar, qualityOf } = require('./convert');
const { segmentsFromName } = require('./ids');
const { readCustom, toDisplay, fromDisplay, buildJson, makeExcluder, optionalNumber } = require('./settings');

/** Qualität, wenn die Verbindung zum Server fehlt */
const Q_DISCONNECTED = 0x42;
/** Qualität für Datenpunkte, die es in der S7 nicht mehr gibt */
const Q_MISSING = 0x44;
/** ID-Endung des zusätzlichen JSON-Datenpunkts einer Auswahl */
const JSON_ID = '_json';

const DEFAULT_GROUP = { name: 'standard', publishingInterval: 1000, samplingInterval: 500, queueSize: 1 };

/**
 * Verbindet die OPC-UA-Seite mit ioBroker: Auswahl auflösen, Datenpunkte anlegen,
 * abonnieren und Schreibbefehle weiterleiten.
 */
class Engine {
    /**
     * @param {object} adapter ioBroker-Adapter (namespace, config, log, *ObjectAsync, *StateAsync)
     * @param {object} client OpcClient
     */
    constructor(adapter, client) {
        this.adapter = adapter;
        this.client = client;
        /** Blätter nach ID (relativ zu "vars.") */
        this.byId = new Map();
        /** zuletzt geschriebener Wert je ID: { val, raw, q } */
        this.last = new Map();
        /** Auswahl-Wurzeln mit zusätzlichem JSON: Wurzel-ID -> Blätter */
        this.json = new Map();
        this.jsonDirty = new Set();
        this.jsonTimer = null;
        /** geplantes Zurücklesen nach dem Schreiben: ID -> Zeitgeber */
        this.readbacks = new Map();
        this.running = null;
        this.again = false;
        this.force = false;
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

    /** Auswahl mit ihrer ID (relativ zu "vars."), die tiefste zuerst */
    roots() {
        return this.selections()
            .map(s => ({ ...s, rootId: s.path.flatMap(segmentsFromName).join('.') }))
            .filter(s => s.rootId)
            .sort((a, b) => b.rootId.length - a.rootId.length);
    }

    /** Kennung der Auswahl: ändert sie sich, muss die Struktur neu gelesen werden */
    signature() {
        return JSON.stringify(this.selections().map(s => [s.nodeId, s.path, s.write !== false, s.exclude || '', s.group || '']));
    }

    /**
     * Gleicht Auswahl, ioBroker-Objekte und Abonnements ab. Läuft nie doppelt; kommt während
     * eines Abgleichs eine weitere Anforderung, wird danach noch einmal abgeglichen.
     *
     * @param {boolean} [force] Struktur auch dann neu aus der S7 lesen, wenn das abgeschaltet ist
     */
    async sync(force) {
        this.force = this.force || !!force;
        if (this.running) {
            this.again = true;
            return this.running;
        }
        this.running = (async () => {
            do {
                this.again = false;
                const now = this.force;
                this.force = false;
                await this._sync(now);
            } while (this.again);
        })();
        try {
            await this.running;
        } finally {
            this.running = null;
        }
    }

    async _sync(force) {
        const { adapter, client } = this;
        const existing = await adapter.getAdapterObjectsAsync();
        const prefix = `${adapter.namespace}.vars.`;

        // "DB-Änderungen: nur per Knopf / aus": bei unveränderter Auswahl die gespeicherte Struktur nehmen
        const auto = (adapter.config.dbChanges || 'auto') === 'auto';
        const signature = this.signature();
        const known = await adapter.getStateAsync('info.structure');
        let stored = null;
        if (!auto && !force && known && known.val === signature) {
            stored = this._storedLeaves(existing, prefix);
        }
        if (stored && stored.length) {
            await this._activate(stored, existing, prefix, 0);
            return;
        }

        const { leaves, folders } = await resolveSelections({ client, selections: this.selections(), defaultGroup: this.group().name });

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
        await this._handleGone(existing, prefix, leaves);
        // solange Datenpunkte auf Bestätigung warten, muss beim nächsten Start neu gelesen werden
        await adapter.setStateAsync('info.structure', { val: pending ? '' : signature, ack: true });
        await this._activate(active, existing, prefix, pending);
    }

    /** Blätter aus den vorhandenen Objekten aufbauen (ohne den Baum der S7 neu zu lesen) */
    _storedLeaves(existing, prefix) {
        const roots = this.roots();
        const leaves = [];
        for (const [fullId, obj] of Object.entries(existing)) {
            const n = obj.native || {};
            if (!fullId.startsWith(prefix) || obj.type !== 'state' || !n.nodeId || n.missing || n.deselected) {
                continue;
            }
            const id = fullId.slice(prefix.length);
            const root = roots.find(r => id === r.rootId || id.startsWith(`${r.rootId}.`));
            if (!root) {
                continue;
            }
            leaves.push({
                id,
                nodeId: n.nodeId,
                mode: n.mode,
                index: n.index === null ? undefined : n.index,
                path: n.path || undefined,
                dataType: n.dataType,
                kind: obj.common.type,
                writable: obj.common.write === true,
                name: obj.common.name,
                comment: n.comment,
                group: root.group || this.group().name,
                rootId: root.rootId,
                jsonPath: id === root.rootId ? [] : id.slice(root.rootId.length + 1).split('.'),
            });
        }
        return leaves;
    }

    /** Einstellungen anwenden, JSON-Datenpunkte pflegen und abonnieren */
    async _activate(leaves, existing, prefix, pending) {
        const { adapter } = this;
        for (const leaf of leaves) {
            leaf.settings = readCustom(existing[prefix + leaf.id], adapter.namespace);
        }
        this.byId = new Map(leaves.map(l => [l.id, l]));
        this.last.clear();
        await this._setupJson(leaves, existing, prefix);
        await adapter.setStateAsync('info.dataPoints', { val: leaves.length, ack: true });
        await adapter.setStateAsync('info.pendingPoints', { val: pending, ack: true });
        await this._subscribe(leaves);
        adapter.log.info(`Abgleich fertig: ${leaves.length} Datenpunkte${pending ? ` (${pending - leaves.length} warten auf Bestätigung)` : ''}`);
    }

    /** Je Auswahl mit "JSON zusätzlich" einen Datenpunkt <Auswahl>._json führen */
    async _setupJson(leaves, existing, prefix) {
        this.json.clear();
        this.jsonDirty.clear();
        const wanted = new Set();
        for (const root of this.roots().filter(r => r.json)) {
            const members = leaves.filter(l => l.rootId === root.rootId && l.jsonPath.length);
            if (!members.length) {
                continue;
            }
            const id = `${root.rootId}.${JSON_ID}`;
            wanted.add(id);
            this.json.set(root.rootId, members);
            const native = { missing: false, deselected: false };
            if (!existing[prefix + id]) {
                await this.adapter.setObjectNotExistsAsync(`vars.${id}`, {
                    type: 'state',
                    common: { name: `${root.path[root.path.length - 1]} (JSON)`, type: 'string', role: 'json', read: true, write: false },
                    native,
                });
            } else if (existing[prefix + id].native && existing[prefix + id].native.deselected) {
                await this.adapter.extendObjectAsync(`vars.${id}`, { native });
            }
        }
        // abgeschaltete JSON-Datenpunkte nur kennzeichnen
        for (const [fullId, obj] of Object.entries(existing)) {
            const id = fullId.slice(prefix.length);
            if (fullId.startsWith(prefix) && obj.type === 'state' && id.endsWith(`.${JSON_ID}`) && !wanted.has(id)
                && !(obj.native && obj.native.deselected)) {
                await this.adapter.extendObjectAsync(`vars.${id}`, { native: { deselected: true } });
            }
        }
    }

    /** JSON-Datenpunkte gesammelt schreiben (viele Änderungen ergeben nur ein Schreiben) */
    _scheduleJson(rootId) {
        if (!this.json.has(rootId)) {
            return;
        }
        this.jsonDirty.add(rootId);
        if (this.jsonTimer) {
            return;
        }
        this.jsonTimer = setTimeout(() => {
            this.jsonTimer = null;
            for (const id of this.jsonDirty) {
                const entries = (this.json.get(id) || [])
                    .filter(l => this.last.has(l.id))
                    .map(l => ({ path: l.jsonPath, value: this.last.get(l.id).val }));
                Promise.resolve(this.adapter.setStateAsync(`vars.${id}.${JSON_ID}`, { val: JSON.stringify(buildJson(entries)), ack: true }))
                    .catch(e => this.adapter.log.warn(`JSON ${id}: ${e.message}`));
            }
            this.jsonDirty.clear();
        }, 200);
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

    /**
     * Datenpunkte, die nicht (mehr) aufgelöst werden. Abgewählte und ausgeschlossene werden immer nur
     * gekennzeichnet. Für in der S7 weggefallene gilt die Einstellung: kennzeichnen, löschen oder nichts tun.
     */
    async _handleGone(existing, prefix, leaves) {
        const found = new Set(leaves.map(l => l.id));
        const alive = new Set(leaves.map(l => l.rootId));
        const roots = this.roots();
        const mode = this.adapter.config.removedMode || 'mark';
        for (const [fullId, obj] of Object.entries(existing)) {
            if (!fullId.startsWith(prefix) || obj.type !== 'state') {
                continue;
            }
            const rel = fullId.slice(prefix.length);
            if (found.has(rel) || rel.endsWith(`.${JSON_ID}`)) {
                continue;
            }
            const root = roots.find(r => rel === r.rootId || rel.startsWith(`${r.rootId}.`));
            let gone = !!root;
            if (root && rel !== root.rootId) {
                const excluded = makeExcluder(root.exclude);
                gone = !rel.slice(root.rootId.length + 1).split('.').some(segment => excluded(segment));
            }
            if (gone && mode === 'ignore') {
                continue;
            }
            // nur löschen, wenn derselbe Zweig noch Elemente liefert (Schutz bei Störungen des Servers)
            if (gone && mode === 'delete' && alive.has(root.rootId)) {
                this.adapter.log.warn(`In der S7 nicht mehr vorhanden, gelöscht: vars.${rel}`);
                await this.adapter.delObjectAsync(`vars.${rel}`);
                continue;
            }
            const flag = gone ? 'missing' : 'deselected';
            if (obj.native && obj.native[flag]) {
                continue;
            }
            if (gone) {
                this.adapter.log.warn(`In der S7 nicht mehr vorhanden: vars.${rel}`);
            }
            await this.adapter.extendObjectAsync(`vars.${rel}`, { native: { missing: gone, deselected: !gone } });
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
            const g = this.group(leaf.settings.group || leaf.group).name;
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

    async _onData(leaves, dataValue, readback) {
        const source = this.adapter.config.timestampSource || 'source';
        const date = source === 'source' ? dataValue.sourceTimestamp : source === 'server' ? dataValue.serverTimestamp : null;
        // beim Zurücklesen gilt "jetzt": der Zeitstempel der S7 kann älter als der Schreibbefehl sein
        const ts = !readback && date && date.getFullYear() > 2000 ? date.getTime() : undefined;
        const q = qualityOf(dataValue.statusCode);
        const globalMin = optionalNumber(this.adapter.config.minChange) || 0;
        const cache = new Map();
        const writes = [];
        for (const leaf of leaves) {
            const { has, val } = leafValue(leaf, dataValue.value, cache);
            const before = this.last.get(leaf.id);
            if (!has && q === 0) {
                continue;
            }
            const raw = has ? val : before ? before.raw : null;
            const value = toDisplay(raw, leaf.settings);
            if (before && before.q === q) {
                // Aus Paketen und Arrays nur das schreiben, was sich geändert hat
                if (leaf.mode !== 'direct' && before.val === value) {
                    continue;
                }
                const min = leaf.settings.minChange === undefined ? globalMin : leaf.settings.minChange;
                // verglichen wird mit dem zuletzt geschriebenen Wert, damit langsames Wandern nicht verloren geht
                if (min > 0 && typeof value === 'number' && typeof before.val === 'number' && Math.abs(value - before.val) < min) {
                    before.raw = raw;
                    continue;
                }
            }
            this.last.set(leaf.id, { val: value, raw, q });
            this._scheduleJson(leaf.rootId);
            writes.push(this.adapter.setStateAsync(`vars.${leaf.id}`, { val: value, ack: true, q, ...(ts ? { ts } : {}) }));
        }
        await Promise.all(writes);
    }

    /** Geänderte Einstellungen eines Datenpunkts (Zahnrad) sofort übernehmen */
    async onObjectChange(id, obj) {
        const prefix = `${this.adapter.namespace}.vars.`;
        if (!id.startsWith(prefix)) {
            return;
        }
        const leaf = this.byId.get(id.slice(prefix.length));
        if (!leaf) {
            return;
        }
        const settings = readCustom(obj, this.adapter.namespace);
        if (JSON.stringify(settings) === JSON.stringify(leaf.settings)) {
            return;
        }
        const regroup = settings.group !== leaf.settings.group;
        leaf.settings = settings;
        if (regroup) {
            await this.sync();
            return;
        }
        const before = this.last.get(leaf.id);
        if (before) {
            before.val = toDisplay(before.raw, settings);
            this._scheduleJson(leaf.rootId);
            await this.adapter.setStateAsync(`vars.${leaf.id}`, { val: before.val, ack: true, q: before.q });
        }
    }

    /** Bei Verbindungsverlust alle Werte als veraltet kennzeichnen */
    async markDisconnected() {
        for (const [id, { val }] of this.last) {
            await this.adapter.setStateAsync(`vars.${id}`, { val, ack: true, q: Q_DISCONNECTED });
        }
        this.last.clear();
    }

    /**
     * Liest nach einem Schreibbefehl den echten Wert zurück. Nötig, wenn die SPS den Wert selbst
     * zurücksetzt (Taster, Quittieren), bevor die nächste Abtastung stattfindet: dann gibt es aus Sicht
     * des Servers keine Änderung, und ioBroker bliebe auf dem geschriebenen Wert stehen.
     * Gewartet wird Abtast- plus Sendeintervall; was länger ansteht, meldet das Abonnement selbst.
     */
    _scheduleReadback(leaf) {
        const group = this.group(leaf.settings.group || leaf.group);
        const wait = (Number(group.samplingInterval) || 500) + (Number(group.publishingInterval) || 1000);
        clearTimeout(this.readbacks.get(leaf.id));
        this.readbacks.set(leaf.id, setTimeout(() => {
            this.readbacks.delete(leaf.id);
            this._readback(leaf).catch(e => this.adapter.log.warn(`Zurücklesen von ${leaf.id}: ${e.message}`));
        }, wait));
    }

    async _readback(leaf) {
        if (this.byId.get(leaf.id) !== leaf || !this.client.connected) {
            return;
        }
        const dataValue = (await this.client.readValues([leaf.nodeId])).get(leaf.nodeId);
        // den gemerkten Wert vergessen, damit auch ein "unveränderter" Wert wieder eingetragen wird
        this.last.delete(leaf.id);
        await this._onData([leaf], dataValue, true);
    }

    /** Offene Zeitgeber beenden */
    stop() {
        for (const timer of this.readbacks.values()) {
            clearTimeout(timer);
        }
        this.readbacks.clear();
        if (this.jsonTimer) {
            clearTimeout(this.jsonTimer);
            this.jsonTimer = null;
        }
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
            const value = iobToScalar(leaf.dataType, fromDisplay(state.val, leaf.settings));
            if (typeof value === 'number' && !Number.isFinite(value)) {
                throw new Error(`"${state.val}" ist keine Zahl`);
            }
            await this.client.write(leaf.nodeId, leaf.dataType, value, leaf.mode === 'element' ? leaf.index : undefined);
            if (this.adapter.config.setAckOnWrite !== false) {
                await this.adapter.setStateAsync(`vars.${rel}`, { val: state.val, ack: true });
            }
            this._scheduleReadback(leaf);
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
