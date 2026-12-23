'use strict';

const utils = require('@iobroker/adapter-core');
const path = require('node:path');
const { OpcClient } = require('./lib/opcClient');
const { Engine } = require('./lib/engine');

/** Nur erlaubte Felder der Auswahl speichern */
function cleanSelection(list) {
    return (Array.isArray(list) ? list : [])
        .filter(e => e && typeof e.nodeId === 'string' && Array.isArray(e.path))
        .map(e => ({ nodeId: e.nodeId, path: e.path.map(String), group: String(e.group || ''), write: e.write !== false }));
}

class OpcuaStruct extends utils.Adapter {
    constructor(options) {
        super({ ...options, name: 'opcua-struct' });
        this.client = null;
        this.engine = null;
        this.stopping = false;
        this.on('ready', () => this.onReady().catch(e => this.log.error(`Start fehlgeschlagen: ${e.message}`)));
        this.on('stateChange', (id, state) => {
            if (state && !state.ack && this.engine) {
                this.engine.write(id, state).catch(e => this.log.warn(`Schreiben ${id}: ${e.message}`));
            }
        });
        this.on('message', obj => this.onMessage(obj).catch(e => this.reply(obj, { error: e.message })));
        this.on('unload', callback => this.onUnload(callback));
    }

    async onReady() {
        await this.setStateAsync('info.connection', { val: false, ack: true });
        const c = this.config;
        if (!c.endpointUrl) {
            this.log.warn('Keine Server-Adresse eingetragen (Instanz-Einstellungen).');
            return;
        }
        await this.subscribeStatesAsync('vars.*');
        this.client = new OpcClient({
            endpointUrl: c.endpointUrl,
            authType: c.authType,
            userName: c.userName,
            password: c.password,
            securityMode: c.securityMode,
            securityPolicy: c.securityPolicy,
            reconnectSeconds: c.reconnectSeconds,
            pkiFolder: path.join(utils.getAbsoluteInstanceDataDir(this), 'pki'),
        }, this.log);
        this.engine = new Engine(this, this.client);
        this.client.on('connected', () => this.onConnection(true));
        this.client.on('reconnected', () => this.onConnection(true));
        this.client.on('disconnected', () => this.onConnection(false));
        this.connectLoop();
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
        const job = connected ? this.engine.sync() : this.engine.markDisconnected();
        job.catch(e => this.log.error(`Abgleich fehlgeschlagen: ${e.message}`));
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
            this.reply(obj, {
                selection: this.config.selection || [],
                groups: (this.config.groups || []).map(g => g.name).filter(Boolean),
                connected: !!(this.client && this.client.connected),
                dataPoints: (count && count.val) || 0,
                pending: (pending && pending.val) || 0,
                maxPoints: Math.max(Number(this.config.maxPoints) || 500, Number(this.config.approvedPoints) || 0),
            });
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
            case 'browse': {
                const nodeId = msg.nodeId || 'RootFolder';
                const refs = (await this.client.browseMany([nodeId])).get(nodeId) || [];
                this.reply(obj, {
                    children: refs
                        .filter(r => !r.referenceTypeId || r.referenceTypeId.toString() !== 'ns=0;i=46')
                        .map(r => ({
                            nodeId: r.nodeId.toString(),
                            name: (r.displayName && r.displayName.text) || (r.browseName && r.browseName.name) || r.nodeId.toString(),
                            variable: r.nodeClass === 2,
                        })),
                });
                break;
            }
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
