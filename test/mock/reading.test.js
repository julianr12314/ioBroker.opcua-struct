'use strict';

const { expect } = require('chai');
const { Variant, DataType } = require('node-opcua');
const { startMockServer } = require('./server');
const { createFakeAdapter, waitFor } = require('./fakeAdapter');
const { OpcClient } = require('../../lib/opcClient');
const { Engine } = require('../../lib/engine');
const { DEFAULT_LIVE } = require('../../lib/plan');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Plätze im Testzimmer: Name -> Werte */
const SLOT = (used, ein) => ({ 'Einst.Benutzt': used, 'Einst.Dauer': 5, 'Kenn.BMK': 'E1', 'Anz.Ein': ein, 'Anz.Rest': 1 });

describe('Lesearten gegen Test-Server', () => {
    let mock;
    let client;
    let adapter;
    let engine;
    /** tatsächlich gelesene Knoten */
    let reads = [];
    const values = {};
    const full = rel => `opcua-struct.0.vars.Z.${rel}`;
    const val = rel => (adapter.states[full(rel)] || {}).val;
    const info = rel => (adapter.states[`opcua-struct.0.info.${rel}`] || {}).val;
    const plan = rel => engine.plan.get(`Z.${rel}`);
    const monitored = () => mock.server.engine.currentMonitoredItemCount
        ?? client.subscriptions.reduce((n, s) => n + Object.keys(s.monitoredItems).length, 0);

    function buildRoom() {
        const space = mock.server.engine.addressSpace;
        const ns = space.getOwnNamespace();
        const nodes = {};
        const folder = (path) => {
            if (!nodes[path]) {
                const cut = path.lastIndexOf('.');
                nodes[path] = ns.addObject({
                    [cut < 0 ? 'organizedBy' : 'componentOf']: cut < 0 ? space.rootFolder.objects : folder(path.slice(0, cut)),
                    browseName: path.slice(cut + 1), nodeId: `s=${path}`,
                });
            }
            return nodes[path];
        };
        const all = { 'Einst.Benutzt': true, 'Anz.Sammel_Stoerung': false, 'Anz.Belegt': false };
        for (const [slot, content] of Object.entries({ 'Licht.0': SLOT(true, true), 'Licht.1': SLOT(false, false) })) {
            for (const [k, v] of Object.entries(content)) {
                all[`${slot}.${k}`] = v;
            }
        }
        for (const [rel, v] of Object.entries(all)) {
            values[rel] = v;
            const type = typeof v === 'boolean' ? 'Boolean' : typeof v === 'number' ? 'Int32' : 'String';
            const path = `Z.${rel}`;
            ns.addVariable({
                componentOf: folder(path.slice(0, path.lastIndexOf('.'))), browseName: path.slice(path.lastIndexOf('.') + 1), nodeId: `s=${path}`,
                dataType: type, minimumSamplingInterval: 50,
                value: {
                    get: () => new Variant({ dataType: DataType[type], value: values[rel] }),
                    set: variant => {
                        values[rel] = variant.value;
                        // wie „jetzigen Wert merken“: ein Befehl ändert in der S7 eine Einstellung
                        if (rel === 'Licht.0.Anz.Rest') {
                            values['Licht.0.Einst.Dauer'] = 77;
                        }
                        return require('node-opcua').StatusCodes.Good;
                    },
                },
            });
        }
    }

    before(async () => {
        mock = await startMockServer(48470);
        buildRoom();
        client = new OpcClient({ endpointUrl: mock.url, reconnectSeconds: 1 }, quiet);
        await client.start();
        const original = client.readValues;
        client.readValues = async function (ids) {
            reads.push(...ids.map(i => i.replace('ns=1;s=Z.', '')));
            return original.call(client, ids);
        };
        adapter = createFakeAdapter({
            livePatterns: DEFAULT_LIVE, pollSeconds: 0.3, mediumSeconds: 0.2, followFirstMs: 20, followSecondMs: 400, holdSeconds: 1,
            groups: [{ name: 'standard', publishingInterval: 100, samplingInterval: 50 }],
            selection: [{ nodeId: 'ns=1;s=Z', path: ['Z'] }, { nodeId: 'ns=1;s=DB_Test.Gesamt_F', path: ['F'] }],
        });
        engine = new Engine(adapter, client);
        await engine.sync();
    });

    after(async () => {
        engine.stop();
        await client.stop();
        await mock.server.shutdown(100);
    });

    it('überwacht nur Kritisches und einzeln Angehaktes, legt aber alle Datenpunkte an', async () => {
        expect(info('monitored')).to.equal(3); // Sammel_Stoerung, Licht.0.Anz.Ein, F
        expect(monitored()).to.equal(3);
        expect(info('dataPoints')).to.equal(14);
        expect(adapter.objects[full('Licht.1.Einst.Dauer')]).to.exist;
        await waitFor(() => val('Licht.0.Anz.Ein') === true && adapter.val('F') !== undefined);
        expect(val('Licht.0.Einst.Dauer')).to.equal(5); // Einstellungen beim Start
        expect(val('Anz.Belegt')).to.equal(false);
    });

    it('liest im Takt nur Anzeigen und Kennungen, und schreibt nur Änderungen', async () => {
        const before = adapter.states[full('Licht.0.Anz.Rest')];
        reads = [];
        await sleep(800);
        expect([...new Set(reads)].sort()).to.deep.equal(['Anz.Belegt', 'Einst.Benutzt', 'Licht.0.Anz.Rest', 'Licht.0.Einst.Benutzt', 'Licht.1.Einst.Benutzt']);
        expect(adapter.states[full('Licht.0.Anz.Rest')]).to.equal(before);
        values['Anz.Belegt'] = true;
        await waitFor(() => val('Anz.Belegt') === true, 1500);
    });

    it('liest nach dem Schreiben den Wert und die Einstellungen des Platzes zurück', async () => {
        await engine.write(full('Licht.0.Einst.Dauer'), { val: 9 });
        expect(values['Licht.0.Einst.Dauer']).to.equal(9);
        await waitFor(() => val('Licht.0.Einst.Dauer') === 9, 1500);
        await engine.write(full('Licht.0.Anz.Rest'), { val: 2 });
        await waitFor(() => val('Licht.0.Einst.Dauer') === 77, 2000);
    });

    describe('sofort nachlesen', () => {
        before(async () => {
            // lange Takte: was hier schnell ankommt, kommt vom Nachlesen
            await sleep(600);
            Object.assign(adapter.config, { pollSeconds: 60, mediumSeconds: 60 });
            values['Licht.0.Anz.Ein'] = true;
            await engine.sync();
            await sleep(300);
        });
        after(async () => {
            Object.assign(adapter.config, { pollSeconds: 0.3, mediumSeconds: 0.2 });
            await engine.sync();
        });

        it('nach dem Schreiben den ganzen Platz zweimal, andere Plätze nicht', async () => {
            reads = [];
            values['Anz.Belegt'] = !values['Anz.Belegt'];
            await engine.write(full('Licht.0.Kenn.BMK'), { val: 'E2' });
            values['Licht.0.Anz.Rest'] = 41;
            await waitFor(() => val('Licht.0.Anz.Rest') === 41, 300);
            values['Licht.0.Anz.Rest'] = 42; // die S7 braucht etwas länger
            await sleep(600);
            expect(val('Licht.0.Anz.Rest')).to.equal(42);
            expect(reads.filter(r => r === 'Licht.0.Einst.Dauer')).to.have.length(2);
            expect(reads).to.not.include('Anz.Belegt');
            expect(reads).to.not.include('Licht.0.Anz.Ein'); // überwacht, meldet die S7 selbst
        });

        it('wenn in der S7 geschaltet wird (Wandtaster)', async () => {
            reads = [];
            values['Licht.0.Anz.Rest'] = 50;
            values['Licht.0.Anz.Ein'] = false;
            await waitFor(() => val('Licht.0.Anz.Ein') === false && val('Licht.0.Anz.Rest') === 50, 1000);
            values['Licht.0.Einst.Dauer'] = 60;
            await waitFor(() => val('Licht.0.Einst.Dauer') === 60, 1000);
            values['Licht.0.Anz.Ein'] = true;
            await waitFor(() => val('Licht.0.Anz.Ein') === true);
            await sleep(600);
        });

        it('liest bei laufenden Änderungen weiter, aber begrenzt', async () => {
            reads = [];
            const leaf = engine.byId.get('Z.Licht.0.Anz.Ein');
            for (let i = 0; i < 50; i++) {
                engine._follow(leaf, false);
                await sleep(4);
            }
            await sleep(600);
            const count = reads.filter(r => r === 'Licht.0.Anz.Rest').length;
            expect(count).to.be.within(3, 15);
            expect(engine.follows.size).to.equal(0);
        });
    });

    it('liest Einstellungen auf Wunsch auch im Takt', async () => {
        await sleep(600); // Nachlesen aus dem vorigen Test abwarten
        values['Licht.0.Einst.Dauer'] = 11;
        await sleep(700);
        expect(val('Licht.0.Einst.Dauer')).to.equal(77);
        adapter.config.settingsSeconds = 0.3;
        await engine.sync();
        values['Licht.0.Einst.Dauer'] = 12;
        await waitFor(() => val('Licht.0.Einst.Dauer') === 12, 1500);
        adapter.config.settingsSeconds = 0;
        await engine.sync();
    });

    it('liest nicht benutzte Plätze nur auf Knopfdruck', async () => {
        expect(val('Licht.1.Einst.Dauer')).to.equal(undefined);
        expect(await engine.readAll()).to.equal(14);
        expect(val('Licht.1.Einst.Dauer')).to.equal(5);
        expect(plan('Licht.1.Anz.Ein')).to.equal('unused');
    });

    it('holt einen Platz dazu, sobald er eingeschaltet wird, und lässt ihn wieder weg', async () => {
        values['Licht.1.Anz.Ein'] = true;
        values['Licht.1.Einst.Benutzt'] = true; // in TIA geändert
        await waitFor(() => plan('Licht.1.Anz.Ein') === 'live' && val('Licht.1.Anz.Ein') === true && !engine.running, 3000);
        expect(monitored()).to.equal(4);
        await engine.write(full('Licht.1.Einst.Benutzt'), { val: false });
        await waitFor(() => plan('Licht.1.Anz.Ein') === 'unused' && !engine.running, 3000);
        expect(monitored()).to.equal(3);
    });

    it('übernimmt das Zahnrad am Datenpunkt', async () => {
        const o = adapter.objects[full('Anz.Belegt')];
        o.common.custom = { 'opcua-struct.0': { enabled: true, read: 'live' } };
        await engine.onObjectChange(full('Anz.Belegt'), o);
        expect(monitored()).to.equal(4);
        o.common.custom = {};
        await engine.onObjectChange(full('Anz.Belegt'), o);
        expect(monitored()).to.equal(3);
    });

    it('zeigt in der Vorschau, was wie gelesen wird', async () => {
        const p = await engine.preview(adapter.config.selection);
        expect(p.plan).to.deep.equal({ live: 3, medium: 0, poll: 5, demand: 2, unused: 4 });
    });

    it('hält bei Lesefehlern den letzten Wert, markiert ihn nach der Haltezeit und erholt sich', async () => {
        const original = client.readValues;
        adapter.warnings.length = 0;
        client.readValues = async () => {
            throw new Error('simuliert');
        };
        await waitFor(() => info('invalid') === true, 4000);
        expect(val('Anz.Belegt')).to.equal(true);
        expect(adapter.states[full('Anz.Belegt')].q).to.be.above(0);
        expect(adapter.warnings.filter(w => w.includes('Lesen fehlgeschlagen'))).to.have.length(1);
        client.readValues = original;
        await waitFor(() => info('invalid') === false, 3000);
        expect(adapter.states[full('Anz.Belegt')].q).to.equal(0);
    });

    it('nicht benutzte Plätze halten nach einer Trennung nichts auf ungültig', async () => {
        engine.connectionLost();
        await waitFor(() => info('invalid') === true, 3000);
        await engine.sync();
        await waitFor(() => info('invalid') === false, 3000);
    });

    it('meldet eine volle Grenze und liest die abgelehnten Werte im Takt', async () => {
        const caps = mock.server.engine.serverCapabilities;
        const before = caps.maxMonitoredItems;
        caps.maxMonitoredItems = 1;
        adapter.warnings.length = 0;
        await engine.sync();
        caps.maxMonitoredItems = before;
        expect(info('monitored')).to.equal(1);
        expect(adapter.warnings.join()).to.match(/überwacht 2 von 3 Werten nicht.*Grenze/);
        values['Anz.Sammel_Stoerung'] = true;
        values['Licht.0.Anz.Ein'] = false;
        mock.data['DB_Test.Gesamt_F'] = 12;
        await waitFor(() => val('Anz.Sammel_Stoerung') === true && val('Licht.0.Anz.Ein') === false && adapter.val('F') === 12, 3000);
        expect(info('invalid')).to.equal(false);
    });
});
