'use strict';

const utils = require('@iobroker/adapter-core');
const path = require('node:path');
const { OpcClient } = require('./lib/opcClient');
const { Engine } = require('./lib/engine');
const { readMode } = require('./lib/plan');
const { listChildren, readValues, searchTree } = require('./lib/browse');

/** Nur erlaubte Felder der Auswahl speichern */
function cleanSelection(list) {
    return (Array.isArray(list) ? list : [])
        .filter(e => e && typeof e.nodeId === 'string' && Array.isArray(e.path))
        .map(e => ({
            nodeId: e.nodeId,
            path: e.path.map(String),
            group: String(e.group || ''),
            write: e.write !== false,
            exclude: String(e.exclude || ''),
            json: e.json === true,
            read: readMode(e.read),
        }));
}

class OpcuaStruct extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'opcua-struct' });
        this.client = null;
        this.engine = null;
        this.stopping = false;
        /** Baum-Zwischenspeicher für die Suche */
        this.searchCache = {};
        this.on('ready', () => this.onReady().catch(e => this.log.error(`Start fehlgeschlagen: ${e.message}`)));
        this.on('stateChange', (id, state) => {
            if (!state || state.ack || !this.engine) {
                return;
            }
            if (id === `${this.namespace}.info.readAll`) {
                this.readAll().catch(e => this.log.warn(`Alles lesen: ${e.message}`));
            } else {
                this.engine.write(id, state).catch(e => this.log.warn(`Schreiben ${id}: ${e.message}`));
            }
        });
        this.on('objectChange', (id, obj) => {
            if (obj && this.engine) {
                this.engine.onObjectChange(id, obj).catch(e => this.log.warn(`Einstellungen ${id}: ${e.message}`));
            }
        });
        this.on('message', obj => this.onMessage(obj).catch(e => this.reply(obj, { error: e.message })));
        this.on('unload', callback => this.onUnload(callback));
    }

    async onReady() {
        await this.setStateAsync('info.connection', { val: false, ack: true });
        if (await this.repairInstanceObject()) {
            return; // das Speichern startet die Instanz neu
        }
        const c = this.config;
        if (!c.endpointUrl) {
            this.log.warn('Keine Server-Adresse eingetragen (Instanz-Einstellungen).');
            return;
        }
        await this.subscribeStatesAsync('vars.*');
        await this.subscribeStatesAsync('info.readAll');
        await this.subscribeObjectsAsync('vars.*');
        this.client = new OpcClient({
            endpointUrl: c.endpointUrl,
            authType: c.authType,
            userName: c.userName,
            password: c.password,
            userCertificate: c.userCertificate,
            userPrivateKey: c.userPrivateKey,
            securityMode: c.securityMode,
            securityPolicy: c.securityPolicy,
            reconnectSeconds: c.reconnectSeconds,
            pkiFolder: path.join(utils.getAbsoluteInstanceDataDir(this), 'pki'),
        }, this.log);
        this.engine = new Engine(this, this.client);
        this.client.on('connected', () => this.onConnection(true));
        this.client.on('reconnected', () => this.onConnection(true));
        this.client.on('disconnected', () => this.onConnection(false));
        this.client.on('subscription_lost', () => this.engine.subscriptionLost());
        this.engine.connectionLost(); // die Haltezeit zählt ab dem Start
        this.connectLoop();
    }

    /**
     * Nach einem Update übernimmt ioBroker nicht immer alle neuen Angaben in die bestehende Instanz.
     * Fehlt etwas (z. B. das Zahnrad für Datenpunkte), wird es hier ergänzt. Nutzerwerte bleiben unberührt.
     */
    async repairInstanceObject() {
        const id = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(id);
        if (!obj) {
            return false;
        }
        const io = require('./io-package.json');
        // Jede Bedingung ist nach dem Ergänzen erfüllt, so kann keine Neustart-Schleife entstehen
        const needed = {
            adminUI: !obj.common.adminUI || obj.common.adminUI.custom !== 'json',
            supportCustoms: obj.common.supportCustoms !== true,
            messagebox: obj.common.messagebox !== true,
            adminTab: !obj.common.adminTab,
        };
        const added = [];
        for (const [key, missing] of Object.entries(needed)) {
            if (missing) {
                obj.common[key] = io.common[key];
                added.push(key);
            }
        }
        for (const [key, value] of Object.entries(io.native)) {
            if (obj.native[key] === undefined) {
                obj.native[key] = value;
                added.push(key);
            }
        }
        if (added.length) {
            this.log.info(`Instanz-Einstellungen nach Update ergänzt (${added.join(', ')}), Neustart.`);
            await this.setForeignObjectAsync(id, obj);
        }
        return added.length > 0;
    }

    /** Erstverbindung; schlägt das Anlegen der Sitzung fehl (z. B. falsches Passwort), später erneut versuchen */
    connectLoop() {
        this.client.start().catch(async e => {
            if (this.stopping) {
                return;
            }
            const wait = Math.max(5, Number(this.config.reconnectSeconds) || 10);
            this.log.error(`Verbindung zu ${this.config.endpointUrl} fehlgeschlagen: ${e.message}. Neuer Versuch in ${wait} s.`);
            await this.client.stop();
            this.retry = this.setTimeout(() => this.connectLoop(), wait * 1000);
        });
    }

    onConnection(connected) {
        if (this.stopping) {
            return;
        }
        this.setState('info.connection', { val: connected, ack: true });
        if (connected) {
            this.engine.sync().catch(() => {}); // meldet und wiederholt der Abgleich selbst
        } else {
            this.engine.connectionLost();
        }
    }

    /** Knopf „Alles jetzt lesen“ (Seite und Datenpunkt info.readAll) */
    async readAll() {
        const count = await this.engine.readAll();
        await this.setStateAsync('info.readAll', { val: false, ack: true });
        return count;
    }

    reply(obj, result) {
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, result, obj.callback);
        }
    }

    /** Anfragen der Auswahl-Seite und der Einstellungen */
    async onMessage(obj) {
        if (!obj || !obj.command) {
            return;
        }
        const msg = obj.message || {};
        if (obj.command === 'getSelection') {
            const pending = await this.getStateAsync('info.pendingPoints');
            const count = await this.getStateAsync('info.dataPoints');
            const monitored = await this.getStateAsync('info.monitored');
            this.reply(obj, {
                selection: this.config.selection || [],
                groups: (this.config.groups || []).map(g => g.name).filter(Boolean),
                connected: !!(this.client && this.client.connected),
                dataPoints: (count && count.val) || 0,
                monitored: (monitored && monitored.val) || 0,
                pending: (pending && pending.val) || 0,
                dbChanges: this.config.dbChanges || 'auto',
                maxPoints: Math.max(Number(this.config.maxPoints) || 500, Number(this.config.approvedPoints) || 0),
            });
            return;
        }
        if (obj.command === 'getGroups') {
            this.reply(obj, [{ value: '', label: '–' }, ...(this.config.groups || []).filter(g => g.name).map(g => ({ value: g.name, label: g.name }))]);
            return;
        }
        if (obj.command === 'saveSelection') {
            await this.saveNative({ selection: cleanSelection(msg.selection) });
            this.reply(obj, { ok: true });
            return;
        }
        if (obj.command === 'approve') {
            await this.saveNative({ approvedPoints: Math.max(0, Math.round(Number(msg.count) || 0)) });
            this.reply(obj, { ok: true });
            return;
        }
        if (!this.client || !this.client.connected) {
            throw new Error('Keine Verbindung zum OPC-UA-Server. Adresse in den Instanz-Einstellungen prüfen.');
        }
        switch (obj.command) {
            case 'browse':
                this.reply(obj, { children: await listChildren(this.client, msg.nodeId || 'RootFolder') });
                break;
            case 'values':
                this.reply(obj, { values: await readValues(this.client, (msg.nodeIds || []).slice(0, 500).map(String)) });
                break;
            case 'search':
                this.reply(obj, await searchTree(this.client, msg.text, this.searchCache));
                break;
            case 'resync':
                await this.engine.sync(true);
                this.reply(obj, { ok: true });
                break;
            case 'readAll':
                this.reply(obj, { count: await this.readAll() });
                break;
            case 'preview':
                this.reply(obj, await this.engine.preview(msg.selection));
                break;
            default:
                this.reply(obj, { error: `Unbekannter Befehl ${obj.command}` });
        }
    }

    /** Einstellungen der Instanz ersetzen (Arrays komplett, nicht zusammenführen). Die Instanz startet neu. */
    async saveNative(values) {
        const id = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(id);
        obj.native = { ...obj.native, ...values };
        await this.setForeignObjectAsync(id, obj);
    }

    async onUnload(callback) {
        this.stopping = true;
        try {
            if (this.retry) {
                this.clearTimeout(this.retry);
            }
            if (this.engine) {
                this.engine.stop();
            }
            if (this.client) {
                await Promise.race([this.client.stop(), new Promise(resolve => setTimeout(resolve, 3000))]);
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
        } catch {
            // beim Beenden egal
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = options => new OpcuaStruct(options);
} else {
    new OpcuaStruct();
}
