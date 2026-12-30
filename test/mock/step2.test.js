'use strict';

const { expect } = require('chai');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startMockServer } = require('./server');
const { createFakeAdapter, waitFor } = require('./fakeAdapter');
const { OpcClient } = require('../../lib/opcClient');
const { Engine } = require('../../lib/engine');
const { searchTree } = require('../../lib/browse');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const DB = 'Objects.CPU.DataBlocksGlobal.DB_Test';

describe('Einstellungen (Schritt 2) gegen Test-Server', () => {
    let mock;
    let client;
    let adapter;
    let engine;
    const ns = 'opcua-struct.0';
    const full = rel => `${ns}.vars.${DB}.${rel}`;
    const obj = rel => adapter.objects[full(rel)];
    const val = rel => adapter.val(`${DB}.${rel}`);
    const json = () => JSON.parse(val('_json') || '{}');
    const selection = extra => [{
        nodeId: '', path: ['Objects', 'CPU', 'DataBlocksGlobal', 'DB_Test'], group: 'standard', ...extra,
    }];
    let dbNode;

    before(async () => {
        mock = await startMockServer(48440);
        client = new OpcClient({ endpointUrl: mock.url }, quiet);
        await client.start();
        const find = async (parent, name) => (await client.browseMany([parent])).get(parent)
            .find(r => r.browseName.name === name).nodeId.toString();
        dbNode = await find(await find(await find(await find('RootFolder', 'Objects'), 'CPU'), 'DataBlocksGlobal'), 'DB_Test');
        adapter = createFakeAdapter({
            selection: selection({ nodeId: dbNode, json: true, exclude: 'paket, Str*' }),
            groups: [{ name: 'standard', publishingInterval: 100, samplingInterval: 50 }],
        });
        engine = new Engine(adapter, client);
        await engine.sync();
        await waitFor(() => val('Motor.Drehzahl') !== undefined && val('_json') !== undefined);
    });

    after(async () => {
        engine.stop();
        await client.stop();
        await mock.server.shutdown(100);
    });

    it('schließt Elemente nach Namen aus', () => {
        expect(obj('Motor.Drehzahl')).to.exist;
        expect(obj('Motor.Strom')).to.equal(undefined);
        expect(Object.keys(adapter.objects).some(k => k.includes('.Paket'))).to.equal(false);
    });

    it('führt zusätzlich alles als JSON', async () => {
        await waitFor(() => json().Motor && json().Motor.Grenzen && json().Werte && json().Werte.length === 4);
        expect(json().Motor.Drehzahl).to.equal(1450);
        expect(json().Motor).to.not.have.property('Strom');
        expect(obj('_json').common.write).to.equal(false);
    });

    it('rechnet mit Faktor und Nachkommastellen, auch beim Schreiben', async () => {
        const o = obj('Motor.Drehzahl');
        o.common.custom = { [ns]: { enabled: true, factor: 0.1, decimals: 1 } };
        await engine.onObjectChange(full('Motor.Drehzahl'), o);
        expect(val('Motor.Drehzahl')).to.equal(145);
        await engine.write(full('Motor.Drehzahl'), { val: 90 });
        expect(mock.data['Motor.Drehzahl']).to.equal(900);
        await waitFor(() => val('Motor.Drehzahl') === 90);
    });

    it('unterdrückt kleine Änderungen (Mindeständerung)', async () => {
        const o = obj('Gesamt_F');
        o.common.custom = { [ns]: { enabled: true, minChange: 0.5 } };
        await engine.onObjectChange(full('Gesamt_F'), o);
        const set = async v => {
            mock.data['DB_Test.Gesamt_F'] = v;
            mock.touch('DB_Test.Gesamt_F');
            await new Promise(r => setTimeout(r, 400));
        };
        await set(50.2);
        expect(val('Gesamt_F')).to.equal(49.98);
        await set(50.6);
        expect(val('Gesamt_F')).to.equal(50.6);
    });

    it('liest nach dem Schreiben zurück, wenn die SPS den Wert sofort zurücksetzt', async () => {
        const key = 'Grenzen.Aktiv';
        let value = false;
        mock.data[key] = false;
        mock.touch(key);
        await waitFor(() => val('Motor.Grenzen.Aktiv') === false);
        // wie ein Taster: die SPS setzt das Bit zwischen zwei Abtastungen zurück
        Object.defineProperty(mock.data, key, {
            configurable: true,
            get: () => value,
            set: v => {
                value = v;
                setTimeout(() => (value = false), 5);
            },
        });
        const id = full('Motor.Grenzen.Aktiv');
        for (let i = 0; i < 3; i++) {
            await engine.write(id, { val: true });
            await waitFor(() => val('Motor.Grenzen.Aktiv') === false, 3000);
        }
        expect(adapter.states[id].ack).to.equal(true);
    });

    it('findet Elemente über die Suche', async () => {
        const r = await searchTree(client, 'motor min', {});
        expect(r.hits.map(h => h.path.join('/'))).to.include('Objects/CPU/DataBlocksGlobal/DB_Test/Motor/Grenzen/Min');
        expect(r.hits[0]).to.include.keys('type', 'value', 'comment');
    });

    it('nimmt bei "nur per Knopf" die gespeicherte Struktur und liest sie auf Wunsch neu', async () => {
        adapter.config.dbChanges = 'button';
        const motor = (await client.browseMany(['ns=1;s=DB_Test.Motor'])).size;
        expect(motor).to.equal(1);
        const space = mock.server.engine.addressSpace;
        const own = space.getOwnNamespace();
        own.addVariable({ componentOf: space.findNode('ns=1;s=DB_Test.Motor'), browseName: 'Neu', nodeId: 's=Motor.Neu', dataType: 'Int32' });
        await engine.sync();
        expect(obj('Motor.Neu')).to.equal(undefined);
        expect(engine.byId.has(`${DB}.Motor.Drehzahl`)).to.equal(true);
        expect(engine.byId.get(`${DB}.Motor.Drehzahl`).settings.factor).to.equal(0.1);
        await engine.sync(true);
        expect(obj('Motor.Neu')).to.exist;
    });

    it('kennzeichnet oder löscht weggefallene Elemente, ausgeschlossene nie', async () => {
        adapter.config.dbChanges = 'auto';
        adapter.config.holdSeconds = 0; // ohne Haltezeit wird sofort gekennzeichnet
        const space = mock.server.engine.addressSpace;
        space.deleteNode(space.findNode('ns=1;s=Motor.Neu'));
        await engine.sync();
        expect(obj('Motor.Neu').native.missing).to.equal(true);
        adapter.config.selection = selection({ nodeId: dbNode, exclude: 'paket, Str*, Fest' });
        adapter.config.removedMode = 'delete';
        await engine.sync();
        expect(obj('Motor.Neu')).to.equal(undefined);
        expect(obj('Fest').native.deselected).to.equal(true);
        expect(obj('_json').native.deselected).to.equal(true);
    });

    it('meldet sich mit einem Benutzer-Zertifikat an', async function () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opcua-struct-cert-'));
        try {
            execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=tester',
                '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
        } catch {
            this.skip();
        }
        // so, wie ein einzeiliges Eingabefeld den Text liefern würde
        const flat = f => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\n/g, ' ');
        const certClient = new OpcClient({ endpointUrl: mock.url, authType: 'cert', userCertificate: flat('cert.pem'), userPrivateKey: flat('key.pem') }, quiet);
        await certClient.start();
        expect(certClient.connected).to.equal(true);
        await certClient.stop();
    });
});
