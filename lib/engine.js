'use strict';

const { resolveSelections, leafValue } = require('./resolver');
const { iobToScalar, qualityOf } = require('./convert');
const { segmentsFromName } = require('./ids');
const { readCustom, toDisplay, fromDisplay, buildJson, makeExcluder, optionalNumber } = require('./settings');
const { findMarkers, parentsOf, makePlan, countPlan, DEFAULT_LIVE, DEFAULT_MEDIUM, DEFAULT_SETTINGS, DEFAULT_MARKER } = require('./plan');

/** Qualität, wenn die Verbindung zum Server fehlt */
const Q_DISCONNECTED = 0x42;
/** Qualität für Datenpunkte, die es in der S7 nicht mehr gibt */
const Q_MISSING = 0x44;
/** Qualität, wenn die S7 zwar antwortet, aber keinen Wert liefert */
const Q_EMPTY = 0x01;
/** So lange bleibt der letzte Wert gültig, wenn nichts eingestellt ist (Sekunden) */
const HOLD_SECONDS = 120;
/** Neuer Versuch nach gescheitertem Abgleich: erste und längste Wartezeit (ms) */
const RETRY_MS = [5000, 60000];
/** Nachsehen, ob fehlende Knoten wieder da sind: erste und längste Wartezeit (ms) */
const RECHECK_MS = [10000, 300000];
/** So oft wird wegen eines lesbaren, aber nicht auflösbaren Knotens neu abgeglichen */
const RECHECK_TRIES = 3;
/** Takt für alles, was nicht überwacht wird, wenn nichts eingestellt ist (Sekunden) */
const POLL_SECONDS = 10;
/** mittlerer Takt, wenn nichts eingestellt ist (Sekunden) */
const MEDIUM_SECONDS = 2;
/** Nachlesen nach dem Schreiben oder Schalten: erstes und zweites Mal (ms) */
const FOLLOW_MS = [100, 1000];
/** kleinster Takt (ms), damit eine falsche Eingabe die S7 nicht überlastet */
const MIN_CYCLE_MS = 200;
/** ID-Endung des zusätzlichen JSON-Datenpunkts einer Auswahl */
const JSON_ID = '_json';

const DEFAULT_GROUP = { name: 'standard', publishingInterval: 1000, samplingInterval: 500, queueSize: 1 };

/**
 * Verbindet die OPC-UA-Seite mit ioBroker: Auswahl auflösen, Datenpunkte anlegen,
 * Kritisches abonnieren, den Rest lesen und Schreibbefehle weiterleiten.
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
        /** geplantes Zurücklesen nach dem Schreiben: ID -> Zeitgeber (erstes und zweites Mal) */
        this.readbacks = new Map();
        this.running = null;
        this.again = false;
        this.force = false;
        this.stopped = false;
        /** seit wann keine Verbindung oder kein erfolgreicher Abgleich besteht, 0 = alles gut */
        this.downSince = Date.now();
        this.downExpired = false;
        /** Datenpunkte ohne gültigen Wert: ID -> { since, q, waiting } (waiting = seit dem Abonnieren kam nichts) */
        this.bad = new Map();
        /** Datenpunkte, die nach Ablauf der Haltezeit als ungültig markiert sind */
        this.marked = new Set();
        /** nicht mehr gefundene Datenpunkte: ID -> { since, done } */
        this.gone = new Map();
        /** nicht lesbare Auswahl: Wurzel-ID -> { since, done } */
        this.dead = new Map();
        this.holdTimer = null;
        this.retryTimer = null;
        this.retryDelay = RETRY_MS[0];
        this.recheckTimer = null;
        this.recheckDelay = RECHECK_MS[0];
        this.recheckIds = [];
        this.recheckTries = new Map();
        this.invalid = null;
        /** beim nächsten Durchlauf alles abgleichen (true) oder nur den Leseplan neu bilden (false) */
        this.full = false;
        /** Leseart je Datenpunkt: live, medium, poll, demand, unused */
        this.plan = new Map();
        /** Kennungen "Platz benutzt": ID -> Platz, und ihr Stand im gültigen Leseplan */
        this.markers = new Map();
        this.planned = new Map();
        /** von der S7 nicht überwachte Knoten (Grenze erreicht), sie werden im mittleren Takt gelesen */
        this.rejected = new Map();
        /** bei Bedarf gelesene Datenpunkte, deren Lesen gescheitert ist */
        this.due = new Set();
        this.mediumTimer = null;
        this.pollTimer = null;
        this.settingsTimer = null;
        /** geplantes Nachlesen ganzer Plätze: Platz -> { first, second, settings } */
        this.follows = new Map();
        this.readFailed = false;
    }

    /** Haltezeit in ms */
    holdMs() {
        const s = optionalNumber(this.adapter.config.holdSeconds);
        return Math.max(0, s === undefined ? HOLD_SECONDS : s) * 1000;
    }

    /** Gruppeneinstellungen zu einem Namen, sonst die erste Gruppe bzw. der Standard */
    group(name) {
        const groups = Array.isArray(this.adapter.config.groups) && this.adapter.config.groups.length
            ? this.adapter.config.groups
            : [DEFAULT_GROUP];
        return groups.find(g => g.name === name) || groups[0];
    }

    /** Muster für Kritisches und Einstellungen; ein leeres Feld heißt "keine" */
    rules() {
        const c = this.adapter.config;
        return { live: c.livePatterns ?? DEFAULT_LIVE, medium: c.mediumPatterns ?? DEFAULT_MEDIUM, settings: c.settingsPatterns ?? DEFAULT_SETTINGS };
    }

    /** Takt in ms aus einer Angabe in Sekunden, 0 = aus */
    cycleMs(seconds, fallback) {
        const s = optionalNumber(seconds);
        const ms = Math.max(0, s === undefined ? fallback : s) * 1000;
        return ms && Math.max(MIN_CYCLE_MS, ms);
    }

    /** Die konfigurierte Auswahl */
    selections() {
        const toList = v => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []);
        // Skripte oder Werkzeuge können Listen als Objekt {"0": …} speichern, deshalb beides annehmen
        return toList(this.adapter.config.selection).map(e => ({ ...e, path: toList(e.path) }));
    }

    /** Auswahl (ohne Angabe die gespeicherte) mit ihrer ID (relativ zu "vars."), die tiefste zuerst */
    roots(selections) {
        return (selections || this.selections())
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
     * @param {boolean} [planOnly] nur neu festlegen, was wie gelesen wird (Platz ein- oder ausgeschaltet)
     */
    async sync(force, planOnly) {
        this.force = this.force || !!force;
        this.full = this.full || !planOnly;
        if (this.running) {
            this.again = true;
            return this.running;
        }
        clearTimeout(this.retryTimer);
        this._stopCycles();
        this.running = (async () => {
            let error;
            do {
                this.again = false;
                const now = this.force;
                const full = this.full;
                this.force = false;
                this.full = false;
                error = null;
                try {
                    await (full ? this._sync(now) : this._applyPlan());
                } catch (e) {
                    // eine Anforderung, die inzwischen kam, darf dadurch nicht verloren gehen
                    error = e;
                    this.force = this.force || now;
                    this.full = this.full || full;
                }
            } while (this.again && !this.stopped);
            if (error) {
                throw error;
            }
        })();
        try {
            await this.running;
            this.retryDelay = RETRY_MS[0];
            if (this.client.connected) {
                this.downSince = 0;
                this.downExpired = false;
            }
            await this._updateInvalid();
            this._startCycles();
        } catch (e) {
            this._syncFailed(e);
            throw e;
        } finally {
            this.running = null;
            this._armHold();
        }
    }

    /** Abgleich gescheitert oder Abonnement weg: bei stehender Verbindung mit wachsendem Abstand wiederholen */
    _syncFailed(e) {
        if (this.stopped) {
            return;
        }
        this.downSince = this.downSince || Date.now();
        if (!this.client.connected) {
            return; // nach dem Wiederverbinden wird ohnehin abgeglichen
        }
        const first = this.retryDelay === RETRY_MS[0];
        this.adapter.log[first ? 'warn' : 'debug'](`Abgleich fehlgeschlagen: ${e.message}. Neuer Versuch in ${this.retryDelay / 1000} s.`);
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.sync().catch(() => {}), this.retryDelay);
        this.retryDelay = Math.min(RETRY_MS[1], this.retryDelay * 2);
    }

    /** Der Server hat ein Abonnement beendet, obwohl die Verbindung steht */
    subscriptionLost() {
        if (!this.running) {
            this._syncFailed(new Error('Abonnement vom Server beendet'));
            this._armHold();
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

        const { leaves, folders, unreadable } = await resolveSelections({ client, selections: this.selections(), defaultGroup: this.group().name });

        for (const leaf of leaves.filter(l => l.unknown)) {
            // Attribute gerade nicht lesbar: Typ und Schreibrecht vom vorhandenen Datenpunkt behalten
            const obj = existing[prefix + leaf.id];
            if (obj && obj.native && obj.native.nodeId === leaf.nodeId) {
                Object.assign(leaf, { kind: obj.common.type, writable: obj.common.write === true, dataType: obj.native.dataType });
            }
        }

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
        await this._handleGone(existing, prefix, leaves, unreadable, force);
        // solange Datenpunkte auf Bestätigung warten, muss beim nächsten Start neu gelesen werden
        await adapter.setStateAsync('info.structure', { val: pending || unreadable.length ? '' : signature, ack: true });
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

    /** Einstellungen anwenden, JSON-Datenpunkte pflegen, abonnieren und lesen */
    async _activate(leaves, existing, prefix, pending) {
        const { adapter } = this;
        for (const leaf of leaves) {
            leaf.settings = readCustom(existing[prefix + leaf.id], adapter.namespace);
        }
        this.byId = new Map(leaves.map(l => [l.id, l]));
        for (const map of [this.last, this.bad, this.marked]) {
            for (const id of map.keys()) {
                if (!this.byId.has(id)) {
                    map.delete(id);
                }
            }
        }
        // Die zuletzt bekannten Werte gelten weiter; der erste neue Wert wird aber immer geschrieben
        this.last.forEach(entry => (entry.old = true));
        await this._loadLast(leaves, prefix);
        await this._setupJson(leaves, existing, prefix);
        await adapter.setStateAsync('info.dataPoints', { val: leaves.length, ack: true });
        await adapter.setStateAsync('info.pendingPoints', { val: pending, ack: true });
        const count = await this._applyPlan();
        this._scheduleRecheck(true);
        adapter.log.info(`Abgleich fertig: ${leaves.length} Datenpunkte${pending ? ` (${pending - leaves.length} warten auf Bestätigung)` : ''}: `
            + `${count.live} überwacht, ${count.medium} mittel, ${count.poll} langsam, ${count.demand} bei Bedarf, ${count.unused} nicht benutzt`);
    }

    /**
     * Festlegen, was überwacht, im Takt, bei Bedarf oder gar nicht gelesen wird, dann abonnieren
     * und alles andere einmal lesen.
     */
    async _applyPlan() {
        const leaves = [...this.byId.values()];
        this.markers = findMarkers(leaves, this.adapter.config.usedMarker ?? DEFAULT_MARKER);
        this.planned.clear();
        this.plan = new Map(leaves.map(l => [l.id, 'poll']));
        await this._readLeaves([...this.markers.keys()].map(id => this.byId.get(id)));
        for (const id of this.markers.keys()) {
            this.planned.set(id, this._isUsed(id));
        }
        this.plan = makePlan({ leaves, roots: this.roots(), rules: this.rules(), markers: this.markers, isUsed: id => this.planned.get(id) });
        for (const leaf of leaves) {
            if (this.plan.get(leaf.id) === 'unused') {
                this._valid(leaf.id);
                continue;
            }
            const before = this.bad.get(leaf.id);
            this.bad.set(leaf.id, { since: before ? before.since : Date.now(), q: Q_DISCONNECTED, waiting: true });
        }
        this.due.clear();
        const count = countPlan(this.plan);
        const monitored = await this._subscribe(leaves.filter(l => this.plan.get(l.id) === 'live'));
        await this.adapter.setStateAsync('info.monitored', { val: monitored, ack: true });
        await this._readLeaves(leaves.filter(l => this._cycleOf(l) || this.plan.get(l.id) === 'demand'));
        return count;
    }

    /** Ist der Platz zu dieser Kennung benutzt? Solange der Wert unbekannt ist, gilt er als benutzt. */
    _isUsed(id) {
        const entry = this.last.get(id);
        return !entry || !!entry.raw;
    }

    /** Takt, in dem der Datenpunkt gelesen wird: medium, poll oder leer */
    _cycleOf(leaf) {
        const mode = this.plan.get(leaf.id);
        if (mode === 'live') {
            return this.rejected.has(leaf.nodeId) ? 'medium' : '';
        }
        return mode === 'medium' || mode === 'poll' ? mode : '';
    }

    // ---- Lesen ohne Überwachung ----

    _stopCycles() {
        clearTimeout(this.mediumTimer);
        clearTimeout(this.pollTimer);
        clearTimeout(this.settingsTimer);
    }

    _startCycles() {
        this._stopCycles();
        if (this.stopped) {
            return;
        }
        const c = this.adapter.config;
        const cycle = (timer, ms, select) => {
            if (!ms) {
                return;
            }
            this[timer] = setTimeout(async () => {
                // nach einem Abgleich startet der Takt von selbst neu
                if (this.running || this.stopped) {
                    return;
                }
                const mine = this[timer];
                if (this.client.connected) {
                    await this._tryRead(select());
                }
                if (this[timer] === mine && !this.running && !this.stopped) {
                    cycle(timer, ms, select);
                }
            }, ms);
        };
        const all = () => [...this.byId.values()];
        cycle('mediumTimer', this.cycleMs(c.mediumSeconds, MEDIUM_SECONDS) || MEDIUM_SECONDS * 1000, () => all().filter(l => this._cycleOf(l) === 'medium'));
        cycle('pollTimer', this.cycleMs(c.pollSeconds, POLL_SECONDS) || POLL_SECONDS * 1000, () => all().filter(l => this._cycleOf(l) === 'poll' || this.due.has(l.id)));
        cycle('settingsTimer', this.cycleMs(c.settingsSeconds, 0), () => all().filter(l => this.plan.get(l.id) === 'demand'));
    }

    /** Lesen, ohne dass ein Fehler weiter nach oben geht. Die letzten Werte bleiben stehen, die Haltezeit läuft. */
    async _tryRead(leaves) {
        if (!leaves.length) {
            return; // sonst gälte ein leerer Takt als erfolgreiches Lesen
        }
        try {
            await this._readLeaves(leaves);
            this.readFailed = false;
        } catch (e) {
            if (this.stopped || !this.client.connected) {
                return;
            }
            this.adapter.log[this.readFailed ? 'debug' : 'warn'](`Lesen fehlgeschlagen: ${e.message}. Neuer Versuch im nächsten Takt.`);
            this.readFailed = true;
            for (const leaf of leaves) {
                const mode = this.plan.get(leaf.id);
                if (this.byId.get(leaf.id) !== leaf || mode === 'unused') {
                    continue;
                }
                if (mode === 'demand') {
                    this.due.add(leaf.id);
                }
                if (!this.bad.has(leaf.id)) {
                    this.bad.set(leaf.id, { since: Date.now(), q: Q_EMPTY, waiting: false });
                }
            }
            this._armHold();
        }
    }

    /**
     * Werte in Blöcken lesen und eintragen (je Knoten nur einmal). Unveränderte Werte werden nicht neu geschrieben.
     *
     * @param {object[]} leaves Blätter
     * @param {boolean} [fresh] Werte auch dann eintragen, wenn sie gleich geblieben sind (nach dem Schreiben)
     */
    async _readLeaves(leaves, fresh) {
        const nodes = new Map();
        for (const leaf of leaves) {
            nodes.set(leaf.nodeId, (nodes.get(leaf.nodeId) || []).concat(leaf));
        }
        if (!nodes.size) {
            return;
        }
        const values = await this.client.readValues([...nodes.keys()]);
        await Promise.all([...nodes].map(([nodeId, list]) => {
            // ein Abgleich kann die Blätter inzwischen ersetzt haben
            const current = list.filter(l => this.byId.get(l.id) === l);
            current.forEach(l => {
                this.due.delete(l.id);
                if (fresh && this.last.has(l.id)) {
                    this.last.get(l.id).old = true;
                }
            });
            return current.length && values.has(nodeId) ? this._onData(current, values.get(nodeId), fresh, true) : undefined;
        }));
    }

    /**
     * Auf Knopfdruck alles einmal lesen, auch Einstellungen und nicht benutzte Plätze.
     *
     * @returns {Promise<number>} Anzahl der gelesenen Datenpunkte
     */
    async readAll() {
        if (this.running) {
            await this.running;
        }
        if (!this.client.connected) {
            throw new Error('Keine Verbindung zum OPC-UA-Server');
        }
        const leaves = [...this.byId.values()];
        await this._readLeaves(leaves);
        this.adapter.log.info(`Alles gelesen: ${leaves.length} Datenpunkte`);
        return leaves.length;
    }

    /** Nach einem Neustart die letzten Werte aus ioBroker übernehmen, damit auch dann nichts Leeres geschrieben wird */
    async _loadLast(leaves, prefix) {
        const missing = leaves.filter(l => !this.last.has(l.id));
        if (!missing.length) {
            return;
        }
        const states = (await this.adapter.getStatesAsync('vars.*')) || {};
        for (const leaf of missing) {
            const s = states[prefix + leaf.id];
            if (s && s.val !== null && s.val !== undefined && (leaf.kind === 'mixed' || typeof s.val === leaf.kind)) {
                this.last.set(leaf.id, { val: s.val, raw: fromDisplay(s.val, leaf.settings), q: s.q || 0, old: true });
            }
        }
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
     * gekennzeichnet. Für in der S7 weggefallene gilt nach Ablauf der Haltezeit die Einstellung:
     * kennzeichnen, löschen oder nichts tun. Bis dahin wird nachgesehen, ob sie wiederkommen
     * (z. B. während die S7 geladen wird).
     */
    async _handleGone(existing, prefix, leaves, unreadable, force) {
        const found = new Set(leaves.map(l => l.id));
        const alive = new Set(leaves.map(l => l.rootId));
        const roots = this.roots();
        const mode = this.adapter.config.removedMode || 'mark';
        const active = new Set(leaves.map(l => l.nodeId));
        const recheck = new Set();
        const wait = (map, key) => {
            const entry = map.get(key) || { since: Date.now(), done: false };
            map.set(key, entry);
            entry.done = entry.done || force || Date.now() - entry.since >= this.holdMs();
            return entry.done;
        };
        const dead = new Set(unreadable.map(u => u.rootId));
        for (const id of this.dead.keys()) {
            if (!dead.has(id)) {
                this.dead.delete(id);
            }
        }
        for (const u of unreadable) {
            wait(this.dead, u.rootId);
            recheck.add(u.nodeId);
        }
        const goneNow = new Set();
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
            if (gone) {
                goneNow.add(rel);
                const nodeId = obj.native && obj.native.nodeId;
                if (nodeId && !active.has(nodeId)) {
                    recheck.add(nodeId);
                }
                if (!(obj.native && obj.native.missing) && !wait(this.gone, rel)) {
                    continue;
                }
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
        for (const id of this.gone.keys()) {
            if (!goneNow.has(id)) {
                this.gone.delete(id);
            }
        }
        this.recheckIds = [...recheck];
    }

    // ---- Letzten Wert halten ----

    /**
     * Zeitgeber auf den nächsten Ablauf der Haltezeit stellen. Bis dahin bleibt der letzte Wert unverändert
     * stehen, danach bleibt er ebenfalls, wird aber über die Qualität als ungültig markiert.
     */
    _armHold() {
        clearTimeout(this.holdTimer);
        if (this.stopped) {
            return;
        }
        let next = Infinity;
        if (this.downSince && !this.downExpired) {
            next = this.downSince;
        }
        for (const [id, b] of this.bad) {
            if (!this.marked.has(id)) {
                next = Math.min(next, b.since);
            }
        }
        for (const map of [this.gone, this.dead]) {
            for (const e of map.values()) {
                if (!e.done) {
                    next = Math.min(next, e.since);
                }
            }
        }
        if (next !== Infinity) {
            this.holdTimer = setTimeout(
                () => this._expire().catch(e => this.adapter.log.warn(`Haltezeit: ${e.message}`)),
                Math.max(0, next + this.holdMs() - Date.now()) + 20,
            );
        }
    }

    async _expire() {
        const limit = Date.now() - this.holdMs();
        const jobs = [];
        const mark = (id, q) => {
            if (this.marked.has(id)) {
                return;
            }
            this.marked.add(id);
            const before = this.last.get(id);
            if (before) {
                before.q = q;
                jobs.push(this.adapter.setStateAsync(`vars.${id}`, { val: before.val, ack: true, q }));
            } else {
                // es gab noch nie einen Wert: das darf nicht wie ein gültiger leerer Wert aussehen
                jobs.push(this.adapter.getStateAsync(`vars.${id}`).then(s => (!s || s.val === null || s.val === undefined
                    ? this.adapter.setStateAsync(`vars.${id}`, { val: null, ack: true, q })
                    : undefined)));
            }
        };
        if (this.downSince && this.downSince <= limit) {
            this.downExpired = true;
            for (const id of this.byId.keys()) {
                if (this.plan.get(id) !== 'unused') {
                    mark(id, Q_DISCONNECTED);
                }
            }
        }
        for (const [id, b] of this.bad) {
            if (b.since <= limit) {
                mark(id, b.q);
            }
        }
        let resync = false;
        for (const map of [this.gone, this.dead]) {
            for (const e of map.values()) {
                if (!e.done && e.since <= limit) {
                    e.done = true;
                    resync = true;
                }
            }
        }
        await Promise.all(jobs);
        await this._updateInvalid();
        this._scheduleRecheck();
        this._armHold();
        if (resync && this.client.connected && !this.stopped) {
            // kennzeichnet die weggefallenen bzw. findet sie wieder
            await this.sync().catch(() => {});
        }
    }

    /** info.invalid führen: true, sobald die Haltezeit für irgendeinen Wert abgelaufen ist. Eine Meldung im Log. */
    async _updateInvalid() {
        const dead = [...this.dead].filter(([, e]) => e.done).map(([id]) => id);
        const invalid = this.downExpired || this.marked.size > 0 || dead.length > 0;
        if (this.stopped || invalid === this.invalid) {
            return;
        }
        const before = this.invalid;
        this.invalid = invalid;
        if (invalid) {
            const ids = [...new Set([...this.marked, ...dead])];
            const what = this.downExpired ? 'keine Verbindung zur S7' : `${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ` und ${ids.length - 5} weitere` : ''}`;
            this.adapter.log.warn(`Seit ${this.holdMs() / 1000} s keine gültigen Werte (${what}). Die letzten Werte bleiben stehen und sind als ungültig markiert.`);
        } else if (before) {
            this.adapter.log.info('Alle Werte wieder gültig');
        }
        await this.adapter.setStateAsync('info.invalid', { val: invalid, ack: true });
    }

    /** Knoten, die fehlen oder nichts liefern, in wachsendem Abstand prüfen und bei Erfolg neu abgleichen */
    _scheduleRecheck(restart) {
        const ids = new Set(this.recheckIds);
        for (const [id, b] of this.bad) {
            if (b.waiting && this.marked.has(id) && this.byId.has(id)) {
                ids.add(this.byId.get(id).nodeId);
            }
        }
        for (const id of this.recheckTries.keys()) {
            if (!ids.has(id)) {
                this.recheckTries.delete(id);
            }
        }
        const open = [...ids].filter(id => (this.recheckTries.get(id) || 0) < RECHECK_TRIES);
        if (!open.length) {
            clearTimeout(this.recheckTimer);
            this.recheckTimer = null;
            this.recheckDelay = RECHECK_MS[0];
            return;
        }
        if (this.stopped || (this.recheckTimer && !restart)) {
            return;
        }
        clearTimeout(this.recheckTimer);
        this.recheckTimer = setTimeout(async () => {
            this.recheckTimer = null;
            this.recheckDelay = Math.min(RECHECK_MS[1], this.recheckDelay * 2);
            try {
                const back = this.client.connected
                    ? [...await this.client.readNodeClasses(open)].filter(([, nodeClass]) => nodeClass !== 0).map(([id]) => id)
                    : [];
                if (back.length) {
                    back.forEach(id => this.recheckTries.set(id, (this.recheckTries.get(id) || 0) + 1));
                    await this.sync();
                    return;
                }
            } catch (e) {
                this.adapter.log.debug(`Fehlende Knoten prüfen: ${e.message}`);
            }
            this._scheduleRecheck();
        }, this.recheckDelay);
    }

    /**
     * Abonniert die Blätter. Was die S7 ablehnt (Grenze der überwachten Elemente), wird im Takt gelesen.
     *
     * @param {object[]} leaves Blätter
     * @returns {Promise<number>} Anzahl der überwachten Elemente
     */
    async _subscribe(leaves) {
        await this.client.clearSubscriptions();
        this.rejected.clear();
        let total = 0;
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
            total += nodes.size;
            const rejected = await this.client.monitor(this.group(name), [...nodes.keys()], (nodeId, dataValue) => {
                this._onData(nodes.get(nodeId), dataValue).catch(e => this.adapter.log.warn(`Wert von ${nodeId}: ${e.message}`));
            });
            for (const [nodeId, reason] of rejected || []) {
                this.rejected.set(nodeId, reason);
            }
        }
        if (this.rejected.size) {
            const reasons = [...new Set(this.rejected.values())].join(', ');
            const full = reasons.includes('TooManyMonitoredItems') ? ' Die Grenze der überwachten Elemente in der S7 ist voll (TIA: OPC UA > Server > Abonnements).' : '';
            this.adapter.log.warn(`Die S7 überwacht ${this.rejected.size} von ${total} Werten nicht (${reasons}).${full} Diese Werte werden stattdessen im mittleren Takt gelesen.`);
        }
        return total - this.rejected.size;
    }

    /**
     * Gelesenen oder gemeldeten Wert eintragen.
     *
     * @param {object[]} leaves Blätter des Knotens
     * @param {object} dataValue Wert mit Status und Zeitstempel
     * @param {boolean} [readback] zurückgelesen nach dem Schreiben
     * @param {boolean} [polled] gelesen statt gemeldet: nur Änderungen schreiben
     */
    async _onData(leaves, dataValue, readback, polled) {
        const source = this.adapter.config.timestampSource || 'source';
        const date = source === 'source' ? dataValue.sourceTimestamp : source === 'server' ? dataValue.serverTimestamp : null;
        // beim Zurücklesen gilt "jetzt": der Zeitstempel der S7 kann älter als der Schreibbefehl sein
        const ts = !readback && date && date.getFullYear() > 2000 ? date.getTime() : undefined;
        const q = qualityOf(dataValue.statusCode);
        const globalMin = optionalNumber(this.adapter.config.minChange) || 0;
        const cache = new Map();
        const writes = [];
        let pendingBad = false;
        let replan = false;
        for (const leaf of leaves) {
            const { has, val } = leafValue(leaf, dataValue.value, cache);
            const before = this.last.get(leaf.id);
            if (!has || val === null || dataValue.statusCode.isBad()) {
                // Kein gültiger Wert: nichts schreiben, der letzte bleibt stehen
                if (q === 0 && !before) {
                    this._valid(leaf.id); // war schon immer leer, das ist keine Störung
                    continue;
                }
                if (this.plan.get(leaf.id) === 'unused') {
                    continue; // wird nicht laufend gelesen und könnte sich nicht erholen
                }
                if (this.plan.get(leaf.id) === 'demand') {
                    this.due.add(leaf.id);
                }
                const known = this.bad.get(leaf.id);
                this.bad.set(leaf.id, { since: known ? known.since : Date.now(), q: q || Q_EMPTY, waiting: false });
                pendingBad = true;
                continue;
            }
            this._valid(leaf.id);
            const raw = val;
            if (this.planned.has(leaf.id) && this.planned.get(leaf.id) !== !!raw) {
                replan = true;
            }
            const value = toDisplay(raw, leaf.settings);
            if (before && !before.old && before.q === q) {
                // Aus Paketen, Arrays und gelesenen Blöcken nur das schreiben, was sich geändert hat
                if ((polled || leaf.mode !== 'direct') && before.val === value) {
                    continue;
                }
                const min = leaf.settings.minChange === undefined ? globalMin : leaf.settings.minChange;
                // verglichen wird mit dem zuletzt geschriebenen Wert, damit langsames Wandern nicht verloren geht
                if (min > 0 && typeof value === 'number' && typeof before.val === 'number' && Math.abs(value - before.val) < min) {
                    before.raw = raw;
                    continue;
                }
            }
            if (!polled && before && !before.old && before.val !== value) {
                // in der S7 geschaltet (z. B. Wandtaster): den Rest des Platzes gleich mitnehmen
                this._follow(leaf, false);
            }
            this.last.set(leaf.id, { val: value, raw, q });
            this._scheduleJson(leaf.rootId);
            writes.push(this.adapter.setStateAsync(`vars.${leaf.id}`, { val: value, ack: true, q, ...(ts ? { ts } : {}) }));
        }
        if (pendingBad) {
            this._armHold();
        }
        await Promise.all(writes);
        await this._updateInvalid();
        if (replan && !this.stopped) {
            // ein Platz wurde ein- oder ausgeschaltet; nicht abwarten, der Abgleich liest selbst wieder Werte
            this.sync(false, true).catch(() => {});
        }
    }

    /** Der Datenpunkt hat wieder einen gültigen Wert */
    _valid(id) {
        this.bad.delete(id);
        this.marked.delete(id);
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
        const regroup = settings.group !== leaf.settings.group || settings.read !== leaf.settings.read;
        leaf.settings = settings;
        if (regroup) {
            await this.sync(false, true);
            return;
        }
        const before = this.last.get(leaf.id);
        if (before) {
            before.val = toDisplay(before.raw, settings);
            this._scheduleJson(leaf.rootId);
            await this.adapter.setStateAsync(`vars.${leaf.id}`, { val: before.val, ack: true, q: before.q });
        }
    }

    /** Verbindung verloren: Werte bleiben stehen, erst nach der Haltezeit werden sie als ungültig markiert */
    connectionLost() {
        this.downSince = this.downSince || Date.now();
        clearTimeout(this.retryTimer);
        this._armHold();
    }

    /** Wartezeiten bis zum ersten und zweiten Nachlesen (ms) */
    _followMs(leaf) {
        const c = this.adapter.config;
        const [first, second] = [c.followFirstMs, c.followSecondMs].map((v, i) => {
            const n = optionalNumber(v);
            return Math.max(0, n === undefined ? FOLLOW_MS[i] : n);
        });
        // Setzt die SPS einen Wert zurück, bevor abgetastet wurde, meldet das Abonnement nichts.
        // Deshalb das zweite Mal erst, wenn Abtasten und Senden sicher vorbei sind.
        const group = this.group(leaf.settings.group || leaf.group);
        const wait = (Number(group.samplingInterval) || 500) + (Number(group.publishingInterval) || 1000);
        return [first, Math.max(first, second, wait)];
    }

    /**
     * Liest nach einem Schreibbefehl den echten Wert zweimal zurück: sofort und noch einmal, wenn die SPS
     * ihn verarbeitet hat (Taster und Quittieren setzt sie selbst zurück). Der ganze Platz wird mitgelesen.
     */
    _scheduleReadback(leaf) {
        (this.readbacks.get(leaf.id) || []).forEach(timer => clearTimeout(timer));
        const delays = this._followMs(leaf);
        this.readbacks.set(leaf.id, delays.map((delay, i) => setTimeout(() => {
            if (i === delays.length - 1) {
                this.readbacks.delete(leaf.id);
            }
            this._readback(leaf).catch(e => this.adapter.log.warn(`Zurücklesen von ${leaf.id}: ${e.message}`));
        }, delay)));
        this._follow(leaf, true);
    }

    async _readback(leaf) {
        if (this.byId.get(leaf.id) === leaf && this.client.connected) {
            await this._readLeaves([leaf], true);
        }
    }

    /**
     * Den ganzen Platz eines Datenpunkts nachlesen, sofort und kurz danach noch einmal. Kommen laufend neue
     * Auslöser (Rollo fährt), wird weiter gelesen, aber höchstens einmal je Wartezeit.
     *
     * @param {object} leaf auslösender Datenpunkt
     * @param {boolean} settings Einstellungen schon beim ersten Mal mitlesen (ein Befehl kann sie ändern)
     */
    _follow(leaf, settings) {
        const slots = new Set(this.markers.values());
        const slot = parentsOf(leaf.id).find(p => slots.has(p));
        if (!slot || this.stopped) {
            return;
        }
        const [first, second] = this._followMs(leaf);
        const entry = this.follows.get(slot) || {};
        this.follows.set(slot, entry);
        entry.settings = entry.settings || settings;
        const read = withSettings => {
            if (!this.client.connected || this.running) {
                return; // der Abgleich liest selbst alles
            }
            // Überwachtes bleibt außen vor: das meldet die S7 selbst, ein Zwischenstand bliebe sonst stehen
            this._tryRead([...this.byId.values()].filter(l => l.id.startsWith(`${slot}.`)
                && (this._cycleOf(l) || (withSettings && this.plan.get(l.id) === 'demand'))));
        };
        entry.first = entry.first || setTimeout(() => {
            const withSettings = entry.settings;
            entry.first = null;
            entry.settings = false;
            read(withSettings);
        }, first);
        clearTimeout(entry.second);
        entry.second = setTimeout(() => {
            if (this.follows.get(slot) === entry && !entry.first) {
                this.follows.delete(slot);
            }
            read(true);
        }, second);
    }

    /** Offene Zeitgeber beenden */
    stop() {
        this.stopped = true;
        clearTimeout(this.holdTimer);
        clearTimeout(this.retryTimer);
        clearTimeout(this.recheckTimer);
        this._stopCycles();
        this.readbacks.forEach(timers => timers.forEach(timer => clearTimeout(timer)));
        this.readbacks.clear();
        this.follows.forEach(entry => [entry.first, entry.second].forEach(timer => clearTimeout(timer)));
        this.follows.clear();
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
            // Ein leeres Eingabefeld liefert null oder "" und würde sonst als 0 bzw. false in der S7 landen
            if (state.val === null || state.val === undefined || (leaf.kind !== 'string' && String(state.val).trim() === '')) {
                throw new Error('kein Wert angegeben');
            }
            const value = iobToScalar(leaf.dataType, fromDisplay(state.val, leaf.settings));
            if (typeof value === 'number' && !Number.isFinite(value)) {
                throw new Error(`"${state.val}" ist keine Zahl`);
            }
            await this.client.write(leaf.nodeId, leaf.dataType, value, leaf.mode === 'element' ? leaf.index : undefined);
            if (this.last.has(rel)) {
                this.last.get(rel).old = true; // der nächste gelesene Wert wird auf jeden Fall eingetragen
            }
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
     * @returns {Promise<{count: number, readOnly: number, sample: string[], plan: object}>} Vorschau
     */
    async preview(selections) {
        const { leaves } = await resolveSelections({ client: this.client, selections: selections || [] });
        const markers = findMarkers(leaves, this.adapter.config.usedMarker ?? DEFAULT_MARKER);
        const byId = new Map(leaves.map(l => [l.id, l]));
        const values = markers.size ? await this.client.readValues([...markers.keys()].map(id => byId.get(id).nodeId)) : new Map();
        const isUsed = id => {
            const { has, val } = leafValue(byId.get(id), (values.get(byId.get(id).nodeId) || {}).value);
            return !has || val === null || !!val;
        };
        const plan = makePlan({ leaves, roots: this.roots(selections), rules: this.rules(), markers, isUsed });
        return {
            plan: countPlan(plan),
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
