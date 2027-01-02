'use strict';

const EventEmitter = require('node:events');
const path = require('node:path');
const {
    OPCUAClient, MessageSecurityMode, SecurityPolicy, UserTokenType, AttributeIds, BrowseDirection, NodeClassMask,
    TimestampsToReturn, resolveNodeId, DataType, VariantArrayType, StatusCodes,
} = require('node-opcua-client');

/** Anzahl Knoten pro Browse-Anfrage bzw. Lesewerte pro Read-Anfrage */
const BROWSE_CHUNK = 100;
const READ_CHUNK = 400;
const MONITOR_CHUNK = 200;

/** PEM-Text reparieren: Einzeilige Eingabefelder machen aus Zeilenumbrüchen Leerzeichen */
function normalizePem(text) {
    const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(String(text || ''));
    if (!m) {
        throw new Error('Zertifikat bzw. Schlüssel ist nicht im PEM-Format (-----BEGIN …-----)');
    }
    const body = m[2].replace(/\s+/g, '').match(/.{1,64}/g) || [];
    return `-----BEGIN ${m[1]}-----\n${body.join('\n')}\n-----END ${m[1]}-----\n`;
}

/** Anmeldedaten für die Sitzung */
function userIdentityOf(o) {
    if (o.authType === 'basic') {
        return { type: UserTokenType.UserName, userName: o.userName || '', password: o.password || '' };
    }
    if (o.authType === 'cert') {
        const { convertPEMtoDER, coercePEMorDerToPrivateKey, keyOperationsFromPrivateKey } = require('node-opcua-crypto');
        return {
            type: UserTokenType.Certificate,
            certificateData: convertPEMtoDER(normalizePem(o.userCertificate)),
            keyOperations: keyOperationsFromPrivateKey(coercePEMorDerToPrivateKey(normalizePem(o.userPrivateKey))),
        };
    }
    return { type: UserTokenType.Anonymous };
}

/** Kommentartext aus einem gelesenen "Description"-Attribut, sonst leer */
function commentOf(dataValue) {
    const text = dataValue && dataValue.statusCode.isGood() && dataValue.value.value && dataValue.value.value.text;
    return text ? String(text).trim() : '';
}

/**
 * Dünne Hülle um node-opcua-client: Verbindung mit Wiederaufbau, gebündeltes Browse/Read,
 * Abonnements je Gruppe und Schreiben. Kennt ioBroker nicht, damit sie ohne Adapter testbar ist.
 *
 * Ereignisse: 'connected', 'disconnected', 'reconnected', 'subscription_lost'
 */
class OpcClient extends EventEmitter {
    /**
     * @param {object} opt Optionen
     * @param {string} opt.endpointUrl z. B. opc.tcp://192.168.0.10:4840
     * @param {'none'|'basic'|'cert'} [opt.authType] Anmeldung
     * @param {string} [opt.userCertificate] Benutzer-Zertifikat (PEM), wenn authType "cert"
     * @param {string} [opt.userPrivateKey] privater Schlüssel dazu (PEM, ohne Passwort)
     * @param {string} [opt.userName] Benutzername
     * @param {string} [opt.password] Passwort
     * @param {string} [opt.securityMode] None | Sign | SignAndEncrypt
     * @param {string} [opt.securityPolicy] z. B. Basic256Sha256
     * @param {number} [opt.reconnectSeconds] maximale Wartezeit zwischen Verbindungsversuchen
     * @param {string} [opt.pkiFolder] Ordner für Zertifikate
     * @param {object} log Logger mit debug/info/warn/error
     */
    constructor(opt, log) {
        super();
        this.opt = opt;
        this.log = log;
        this.client = null;
        this.session = null;
        this.subscriptions = [];
        this.stopped = false;
        this.connected = false;
    }

    /** Baut die Verbindung auf. Löst auf, sobald Sitzung steht; bei Fehlern wird weiter versucht. */
    async start() {
        this.stopped = false;
        const o = this.opt;
        const mode = MessageSecurityMode[o.securityMode || 'None'] || MessageSecurityMode.None;
        const policyName = mode === MessageSecurityMode.None ? 'None' : o.securityPolicy || 'Basic256Sha256';
        const maxDelay = Math.max(1, Number(o.reconnectSeconds) || 10) * 1000;
        const options = {
            applicationName: 'ioBroker opcua-struct',
            connectionStrategy: { initialDelay: Math.min(1000, maxDelay / 2), maxDelay, maxRetry: 100000000 },
            securityMode: mode,
            securityPolicy: SecurityPolicy[policyName] || SecurityPolicy.None,
            endpointMustExist: false,
            keepSessionAlive: true,
            requestedSessionTimeout: 60000,
        };
        if (mode !== MessageSecurityMode.None) {
            const { OPCUACertificateManager } = require('node-opcua-certificate-manager');
            const manager = new OPCUACertificateManager({
                rootFolder: path.join(o.pkiFolder || path.join(process.cwd(), 'pki')),
                automaticallyAcceptUnknownCertificate: true,
            });
            await manager.initialize();
            options.clientCertificateManager = manager;
        }
        const client = OPCUAClient.create(options);
        this.client = client;
        client.on('backoff', (retry, delay) => this.log.debug(`OPC UA: Verbindungsversuch ${retry} fehlgeschlagen, nächster in ${delay} ms`));
        client.on('connection_lost', () => this._setConnected(false, 'Verbindung verloren'));
        client.on('connection_reestablished', () => this._setConnected(true, 'Verbindung wiederhergestellt', true));
        client.on('close', () => this._setConnected(false, 'Verbindung geschlossen'));
        await client.connect(o.endpointUrl);
        if (this.stopped) {
            return;
        }
        this.session = await client.createSession(userIdentityOf(o));
        this.session.on('session_closed', () => this._setConnected(false, 'Sitzung geschlossen'));
        this._setConnected(true, 'Verbunden');
    }

    _setConnected(state, text, reconnect) {
        if (this.connected === state) {
            return;
        }
        this.connected = state;
        this.log.info(`OPC UA: ${text}`);
        this.emit(state ? (reconnect ? 'reconnected' : 'connected') : 'disconnected');
    }

    /** Beendet alle Abonnements (vor einem neuen Abgleich und beim Beenden). */
    async clearSubscriptions() {
        const old = this.subscriptions;
        this.subscriptions = [];
        for (const sub of old) {
            try {
                await sub.terminate();
            } catch {
                // Sitzung evtl. schon weg
            }
        }
    }

    /** Trennt die Verbindung und räumt alle Abonnements ab. */
    async stop() {
        this.stopped = true;
        await this.clearSubscriptions();
        try {
            if (this.session) {
                await this.session.close();
            }
        } catch {
            // egal
        }
        try {
            if (this.client) {
                await this.client.disconnect();
            }
        } catch {
            // egal
        }
        this.session = null;
        this.client = null;
        this.connected = false;
    }

    _need() {
        if (!this.session || !this.connected) {
            throw new Error('Nicht mit dem OPC-UA-Server verbunden');
        }
        return this.session;
    }

    /**
     * Listet die Kinder mehrerer Knoten in gebündelten Anfragen auf (inkl. Fortsetzung bei langen Listen).
     *
     * @param {string[]} nodeIds Knoten
     * @returns {Promise<Map<string, object[]>>} Kinder je Knoten (ReferenceDescription)
     */
    async browseMany(nodeIds) {
        const session = this._need();
        const result = new Map();
        for (let i = 0; i < nodeIds.length; i += BROWSE_CHUNK) {
            const chunk = nodeIds.slice(i, i + BROWSE_CHUNK);
            const answers = await session.browse(chunk.map(nodeId => ({
                nodeId: resolveNodeId(nodeId),
                browseDirection: BrowseDirection.Forward,
                referenceTypeId: resolveNodeId('HierarchicalReferences'),
                includeSubtypes: true,
                nodeClassMask: NodeClassMask.Object | NodeClassMask.Variable,
                resultMask: 63,
            })));
            let pending = [];
            answers.forEach((a, k) => {
                result.set(chunk[k], a.statusCode.isGood() ? a.references || [] : []);
                if (a.continuationPoint) {
                    pending.push({ nodeId: chunk[k], cp: a.continuationPoint });
                }
            });
            while (pending.length) {
                const more = await session.browseNext(pending.map(p => p.cp), false);
                const next = [];
                more.forEach((a, k) => {
                    const list = result.get(pending[k].nodeId);
                    list.push(...(a.references || []));
                    if (a.continuationPoint) {
                        next.push({ nodeId: pending[k].nodeId, cp: a.continuationPoint });
                    }
                });
                pending = next;
            }
        }
        return result;
    }

    /**
     * Liest NodeClass der Knoten.
     *
     * @param {string[]} nodeIds Knoten
     * @returns {Promise<Map<string, number>>} NodeClass je Knoten (0 = unbekannt)
     */
    async readNodeClasses(nodeIds) {
        const session = this._need();
        const out = new Map();
        for (let i = 0; i < nodeIds.length; i += READ_CHUNK) {
            const chunk = nodeIds.slice(i, i + READ_CHUNK);
            const values = await session.read(chunk.map(n => ({ nodeId: resolveNodeId(n), attributeId: AttributeIds.NodeClass })));
            values.forEach((v, k) => out.set(chunk[k], v.statusCode.isGood() ? v.value.value : 0));
        }
        return out;
    }

    /** Liest ein Attribut mehrerer Knoten gebündelt */
    async _readAttribute(nodeIds, attributeId) {
        const session = this._need();
        const out = new Map();
        for (let i = 0; i < nodeIds.length; i += READ_CHUNK) {
            const chunk = nodeIds.slice(i, i + READ_CHUNK);
            const values = await session.read(chunk.map(n => ({ nodeId: resolveNodeId(n), attributeId })));
            values.forEach((v, k) => out.set(chunk[k], v));
        }
        return out;
    }

    /**
     * Kommentare (Attribut "Description"); Knoten ohne Kommentar fehlen.
     *
     * @param {string[]} nodeIds Knoten
     * @returns {Promise<Map<string, string>>} Kommentar je Knoten
     */
    async readComments(nodeIds) {
        const out = new Map();
        for (const [id, v] of await this._readAttribute(nodeIds, AttributeIds.Description)) {
            const text = commentOf(v);
            if (text) {
                out.set(id, text);
            }
        }
        return out;
    }

    /**
     * Aktuelle Werte (einmaliges Lesen, ohne Abonnement).
     *
     * @param {string[]} nodeIds Variablen
     * @returns {Promise<Map<string, object>>} DataValue je Knoten
     */
    async readValues(nodeIds) {
        return this._readAttribute(nodeIds, AttributeIds.Value);
    }

    /**
     * Liest für Variablen Wert, Datentyp, Rang und Schreibrecht in gebündelten Anfragen.
     *
     * @param {string[]} nodeIds Variablen
     * @returns {Promise<Map<string, {value: object, dataTypeId: object|null, valueRank: number, userAccess: number}>>} Attribute
     */
    async readVariableInfo(nodeIds) {
        const session = this._need();
        const out = new Map();
        const per = [AttributeIds.Value, AttributeIds.DataType, AttributeIds.ValueRank, AttributeIds.UserAccessLevel, AttributeIds.Description];
        const step = Math.floor(READ_CHUNK / per.length);
        for (let i = 0; i < nodeIds.length; i += step) {
            const chunk = nodeIds.slice(i, i + step);
            const reads = [];
            chunk.forEach(n => per.forEach(attributeId => reads.push({ nodeId: resolveNodeId(n), attributeId })));
            const values = await session.read(reads);
            chunk.forEach((n, k) => {
                const [val, dt, rank, acc, desc] = values.slice(k * per.length, (k + 1) * per.length);
                out.set(n, {
                    value: val,
                    dataTypeId: dt.statusCode.isGood() ? dt.value.value : null,
                    valueRank: rank.statusCode.isGood() ? rank.value.value : -1,
                    userAccess: acc.statusCode.isGood() ? acc.value.value : 0,
                    comment: commentOf(desc),
                });
            });
        }
        return out;
    }

    /**
     * Abonniert Knoten einer Gruppe mit gemeinsamem Intervall.
     *
     * @param {object} group Gruppe { publishingInterval, samplingInterval, queueSize }
     * @param {string[]} nodeIds zu abonnierende Knoten
     * @param {(nodeId: string, dataValue: object) => void} onChange Rückruf je Änderung
     * @returns {Promise<Map<string, string>>} vom Server abgelehnte Knoten mit Grund
     */
    async monitor(group, nodeIds, onChange) {
        const session = this._need();
        const rejected = new Map();
        const subscription = await session.createSubscription2({
            requestedPublishingInterval: Number(group.publishingInterval) || 1000,
            requestedLifetimeCount: 6000,
            requestedMaxKeepAliveCount: 20,
            maxNotificationsPerPublish: 0,
            publishingEnabled: true,
            priority: 10,
        });
        subscription.on('status_changed', status => this.log.warn(`OPC UA: Abonnement "${group.name}" Status ${status}`));
        subscription.on('terminated', () => {
            // eigenes Beenden nimmt das Abonnement vorher aus der Liste
            if (this.subscriptions.includes(subscription) && this.connected && !this.stopped) {
                this.subscriptions = this.subscriptions.filter(s => s !== subscription);
                this.emit('subscription_lost');
            }
        });
        this.subscriptions.push(subscription);
        for (let i = 0; i < nodeIds.length; i += MONITOR_CHUNK) {
            const chunk = nodeIds.slice(i, i + MONITOR_CHUNK);
            let mig;
            try {
                mig = await subscription.monitorItems(
                    chunk.map(n => ({ nodeId: resolveNodeId(n), attributeId: AttributeIds.Value })),
                    {
                        samplingInterval: Number(group.samplingInterval) || 500,
                        queueSize: Math.max(1, Number(group.queueSize) || 1),
                        discardOldest: true,
                    },
                    TimestampsToReturn.Both,
                );
            } catch (e) {
                if (!/TooManyMonitoredItems/.test(e.message)) {
                    throw e;
                }
                chunk.forEach(n => rejected.set(n, 'BadTooManyMonitoredItems'));
                continue;
            }
            // die S7 kann einzelne Elemente ablehnen, ohne dass der Aufruf scheitert
            mig.monitoredItems.forEach((item, k) => {
                if (item.statusCode && !item.statusCode.isGood()) {
                    rejected.set(chunk[k], item.statusCode.name);
                }
            });
            mig.on('changed', (item, dataValue, index) => {
                try {
                    onChange(chunk[index], dataValue);
                } catch (e) {
                    this.log.warn(`OPC UA: Fehler bei Wert von ${chunk[index]}: ${e.message}`);
                }
            });
        }
        return rejected;
    }

    /**
     * Schreibt einen Wert (ganz oder ein Array-Element über den Index-Bereich).
     *
     * @param {string} nodeId Knoten
     * @param {number} dataType Datentyp
     * @param {any} value OPC-UA-Wert (Skalar)
     * @param {number} [index] Array-Index, wenn nur ein Element geschrieben wird
     * @returns {Promise<void>}
     */
    async write(nodeId, dataType, value, index) {
        const session = this._need();
        const isElement = index !== undefined && index !== null;
        const status = await session.write({
            nodeId: resolveNodeId(nodeId),
            attributeId: AttributeIds.Value,
            indexRange: isElement ? String(index) : undefined,
            value: {
                value: {
                    dataType,
                    arrayType: isElement ? VariantArrayType.Array : VariantArrayType.Scalar,
                    value: isElement ? [value] : value,
                },
            },
        });
        if (status !== StatusCodes.Good && !status.isGood()) {
            throw new Error(`Schreiben abgelehnt: ${status.name}`);
        }
    }
}

module.exports = { OpcClient, DataType };
