'use strict';

const { expect } = require('chai');
const { startMockServer } = require('./server');
const { createFakeAdapter, waitFor } = require('./fakeAdapter');
const { OpcClient } = require('../../lib/opcClient');
const { Engine } = require('../../lib/engine');
const { listChildren, readValues } = require('../../lib/browse');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const DB = 'Objects.CPU.DataBlocksGlobal.DB_Test';

describe('Adapter-Logik gegen Test-Server', () => {
    let mock;
    let client;
    let adapter;
    let engine;
    const id = rel => `opcua-struct.0.vars.${DB}.${rel}`;
    const obj = rel => adapter.objects[id(rel)];

    before(async () => {
        mock = await startMockServer(48420);
        client = new OpcClient({ endpointUrl: mock.url }, quiet);
        await client.start();
        const find = async (parent, name) => (await client.browseMany([parent])).get(parent)
            .find(r => r.browseName.name === name).nodeId.toString();
        const objects = await find('RootFolder', 'Objects');
        const cpu = await find(objects, 'CPU');
        const dbs = await find(cpu, 'DataBlocksGlobal');
        const db = await find(dbs, 'DB_Test');
        adapter = createFakeAdapter({
            selection: [{ nodeId: db, path: ['Objects', 'CPU', 'DataBlocksGlobal', 'DB_Test'], group: 'standard' },
                { nodeId: 'ns=1;s=DB_Test.Motor', path: ['Objects', 'CPU', 'DataBlocksGlobal', 'DB_Test', 'Motor'], group: 'schnell' }],
            groups: [{ name: 'standard', publishingInterval: 200, samplingInterval: 100 },
                { name: 'schnell', publishingInterval: 100, samplingInterval: 50 }],
            maxPoints: 500,
        });
        engine = new Engine(adapter, client);
        await engine.sync();
        await waitFor(() => adapter.val(`${DB}.Motor.Grenzen.Min`) !== undefined && adapter.val(`${DB}.Pumpe.Verlauf.1`) !== undefined);
    });

    after(async () => {
        await client.stop();
        await mock.server.shutdown(100);
    });

    it('legt jedes Element als eigenen Datenpunkt an, keine Eigenschaften', () => {
        const ids = Object.keys(adapter.objects).filter(k => adapter.objects[k].type === 'state').map(k => k.replace(`opcua-struct.0.vars.${DB}.`, ''));
        expect(ids).to.include.members([
            'Gesamt_F', 'Fest', 'Name', 'Motor.Drehzahl', 'Motor.Strom', 'Motor.Grenzen.Min', 'Motor.Grenzen.Aktiv',
            'Werte.0', 'Werte.3', 'Paket.ProductName', 'Pumpe.Druck', 'Pumpe.Verlauf.1',
        ]);
        expect(ids.some(i => i.includes('Kommentar'))).to.equal(false);
    });

    it('setzt Typ, Schreibrecht und Werte', () => {
        expect(adapter.val(`${DB}.Gesamt_F`)).to.equal(49.98);
        expect(adapter.val(`${DB}.Motor.Grenzen.Aktiv`)).to.equal(true);
        expect(adapter.val(`${DB}.Werte.2`)).to.equal(3);
        expect(adapter.val(`${DB}.Pumpe.Stunden`)).to.equal(100);
        expect(obj('Motor.Grenzen.Aktiv').common.type).to.equal('boolean');
        expect(obj('Gesamt_F').common.write).to.equal(true);
        expect(obj('Fest').common.write).to.equal(false);
        expect(obj('Pumpe.Druck').common.write).to.equal(false);
    });

    it('übernimmt die Gruppe der tieferen Auswahl', () => {
        expect(engine.byId.get(`${DB}.Motor.Drehzahl`).group).to.equal('schnell');
        expect(engine.byId.get(`${DB}.Gesamt_F`).group).to.equal('standard');
    });

    it('übernimmt Kommentare, ohne eigene Beschreibungen zu überschreiben', async () => {
        expect(obj('Motor.Drehzahl').common.desc).to.equal('Istdrehzahl in 1/min');
        expect(obj('Motor').common.desc).to.equal('Pumpenmotor');
        obj('Motor.Drehzahl').common.desc = 'Meine Notiz';
        mock.data['Motor.Drehzahl#node'].setDescription('Neu aus TIA');
        await engine.sync();
        expect(obj('Motor.Drehzahl').common.desc).to.equal('Meine Notiz');
        expect(obj('Motor.Drehzahl').native.comment).to.equal('Neu aus TIA');
    });

    it('liefert dem Baum Wert, Kommentar und ob etwas darunter liegt', async () => {
        const db = await listChildren(client, adapter.config.selection[0].nodeId);
        const by = name => db.find(c => c.name === name);
        expect(by('Gesamt_F')).to.include({ hasChildren: false, value: '49.98', type: 'LReal' });
        expect([by('Werte').type, by('Motor').type, by('Paket').type, by('Name').type]).to.deep.equal(['Array', 'Struct', 'Struct', 'String']);
        expect(by('Werte')).to.include({ hasChildren: false, value: '[1, 2, 3, 4]' });
        expect(by('Motor')).to.include({ hasChildren: true, value: '', comment: 'Pumpenmotor' });
        const motor = await listChildren(client, by('Motor').nodeId);
        expect(motor.map(c => c.name)).to.not.include('Kommentar');
        const drehzahl = motor.find(c => c.name === 'Drehzahl').nodeId;
        expect((await readValues(client, [drehzahl]))[drehzahl]).to.match(/^\d+$/);
    });

    it('meldet Änderungen', async () => {
        mock.data['Motor.Drehzahl'] = 900;
        mock.touch('Motor.Drehzahl');
        await waitFor(() => adapter.val(`${DB}.Motor.Drehzahl`) === 900);
    });

    it('schreibt ein einzelnes Struct-Element', async () => {
        await engine.write(id('Motor.Grenzen.Min'), { val: -20 });
        expect(mock.data['Grenzen.Min']).to.equal(-20);
        expect(mock.data['Motor.Drehzahl']).to.equal(900);
    });

    it('schreibt ein einzelnes Array-Element', async () => {
        await engine.write(id('Werte.1'), { val: 55 });
        expect(Array.from(mock.data.werte.readValue().value.value)).to.deep.equal([1, 55, 3, 4]);
        await waitFor(() => adapter.val(`${DB}.Werte.1`) === 55);
        expect(adapter.val(`${DB}.Werte.0`)).to.equal(1);
    });

    it('lehnt Schreiben auf nur lesbare Werte ab', async () => {
        adapter.warnings.length = 0;
        await engine.write(id('Pumpe.Druck'), { val: 9 });
        await engine.write(id('Fest'), { val: 9 });
        expect(adapter.warnings.length).to.equal(2);
        expect(mock.data['DB_Test.Fest']).to.equal(7);
    });

    it('behält Namen des Nutzers und markiert Abgewähltes, ohne zu löschen', async () => {
        obj('Gesamt_F').common.name = 'Mein Name';
        obj('Gesamt_F').common.custom = { 'history.0': { enabled: true } };
        await engine.sync();
        expect(obj('Gesamt_F').common.name).to.equal('Mein Name');
        expect(obj('Gesamt_F').common.custom).to.have.property('history.0');
        const selection = adapter.config.selection;
        adapter.config.selection = [selection[1]];
        await engine.sync();
        expect(obj('Gesamt_F').native.deselected).to.equal(true);
        adapter.config.selection = selection;
        await engine.sync();
        expect(obj('Gesamt_F').native.deselected).to.equal(false);
    });

    it('legt über der Grenze nichts Neues an, bis bestätigt wird', async () => {
        const fresh = createFakeAdapter({ ...adapter.config, maxPoints: 5 });
        const second = new Engine(fresh, client);
        await second.sync();
        const states = () => Object.values(fresh.objects).filter(o => o.type === 'state').length;
        expect(states()).to.equal(0);
        const pending = fresh.states['opcua-struct.0.info.pendingPoints'].val;
        expect(pending).to.be.above(5);
        fresh.config.approvedPoints = pending;
        await second.sync();
        expect(states()).to.equal(pending);
        await engine.sync();
    });

    it('Vorschau zählt ohne anzulegen', async () => {
        const p = await engine.preview([adapter.config.selection[1]]);
        expect(p.count).to.equal(4);
    });
});
