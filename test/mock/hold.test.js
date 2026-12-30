'use strict';

const { expect } = require('chai');
const { StatusCodes, Variant, DataType } = require('node-opcua');
const { startMockServer } = require('./server');
const { createFakeAdapter, waitFor } = require('./fakeAdapter');
const { OpcClient } = require('../../lib/opcClient');
const { Engine } = require('../../lib/engine');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HOLD = 1.5;

describe('Letzten Wert halten und Abgleich wiederholen', () => {
    let mock;
    let client;
    let adapter;
    let engine;
    const state = rel => adapter.states[`opcua-struct.0.vars.T.${rel}`];
    const invalid = () => (adapter.states['opcua-struct.0.info.invalid'] || {}).val;
    const setS7 = async v => {
        mock.data['Grenzen.Aktiv'] = v;
        mock.touch('Grenzen.Aktiv');
        await sleep(300);
    };
    /** alles in Ordnung: OK ist true und gültig */
    const good = () => waitFor(() => state('OK').val === true && !state('OK').q && invalid() === false && !engine.running);

    before(async () => {
        mock = await startMockServer(48460);
        client = new OpcClient({ endpointUrl: mock.url, reconnectSeconds: 1 }, quiet);
        await client.start();
        adapter = createFakeAdapter({
            holdSeconds: HOLD,
            groups: [{ name: 'standard', publishingInterval: 100, samplingInterval: 50 }],
            selection: [
                { nodeId: 'ns=1;s=Grenzen.Aktiv', path: ['T', 'OK'] },
                { nodeId: 'ns=1;s=DB_Test.Gesamt_F', path: ['T', 'F'] },
                { nodeId: 'ns=1;s=Grenzen.Min', path: ['T', 'I'] },
                { nodeId: 'ns=1;s=DB_Test.Name', path: ['T', 'S'] },
            ],
        });
        engine = new Engine(adapter, client);
        client.on('connected', () => engine.sync().catch(() => {}));
        client.on('reconnected', () => engine.sync().catch(() => {}));
        client.on('disconnected', () => engine.connectionLost());
        client.on('subscription_lost', () => engine.subscriptionLost());
        engine.connectionLost();
        await engine.sync();
        await waitFor(() => state('OK') && state('F') && state('I') && state('S'));
    });

    beforeEach(async () => {
        await setS7(true);
        await good();
        adapter.warnings.length = 0;
    });

    after(async () => {
        engine.stop();
        await client.stop();
        await mock.server.shutdown(100);
    });

    const leaf = () => [engine.byId.get('T.OK')];
    const bad = { statusCode: StatusCodes.BadWaitingForInitialData, value: null };
    const value = v => ({ statusCode: StatusCodes.Good, value: new Variant({ dataType: DataType.Boolean, value: v }) });

    it('schreibt bei ungültigem Wert nichts und markiert erst nach der Haltezeit, mit einer Meldung', async () => {
        const before = state('OK');
        await engine._onData(leaf(), bad);
        await engine._onData(leaf(), bad);
        await sleep(700);
        expect(state('OK')).to.equal(before);
        await waitFor(() => invalid() === true, 3000);
        expect(state('OK').val).to.equal(true);
        expect(state('OK').q).to.be.above(0);
        expect(adapter.warnings).to.have.length(1);
        await engine._onData(leaf(), value(true));
        expect(state('OK').q).to.equal(0);
        expect(invalid()).to.equal(false);
    });

    it('behandelt einen leeren Wert mit gutem Status genauso', async () => {
        await engine._onData(leaf(), { statusCode: StatusCodes.Good, value: new Variant({ dataType: DataType.Null }) });
        expect(state('OK').val).to.equal(true);
        await engine._onData(leaf(), value(true));
    });

    it('gibt einen gültigen Wechsel während der Haltezeit sofort weiter', async () => {
        await engine._onData(leaf(), bad);
        await engine._onData(leaf(), value(false));
        expect(state('OK').val).to.equal(false);
        await engine._onData(leaf(), value(true));
    });

    it('übernimmt nach einem Neustart den letzten Wert aus ioBroker', async () => {
        const second = new Engine(adapter, client);
        second._subscribe = async () => {};
        await second.sync();
        const before = state('OK');
        await second._onData([second.byId.get('T.OK')], bad);
        expect(state('OK')).to.equal(before);
        // der erste gültige Wert wird auch dann geschrieben, wenn er gleich ist
        await second._onData([second.byId.get('T.OK')], value(true));
        expect(state('OK')).to.not.equal(before);
        second.stop();
    });

    for (const step of ['browseMany', 'monitor']) {
        it(`wiederholt den Abgleich, wenn er einmal scheitert (${step})`, async function () {
            this.timeout(15000);
            const original = client[step];
            client[step] = async () => {
                throw new Error('simuliert');
            };
            engine.retryDelay = 5000;
            await engine.sync().catch(() => {});
            client[step] = original;
            await waitFor(() => invalid() === true, 4000); // solange nicht gelesen wird, gilt das nach der Haltezeit als ungültig
            await good();
            await setS7(false);
            await waitFor(() => state('OK').val === false);
        });
    }

    it('verliert keine Anforderung, die während eines scheiternden Abgleichs kommt', async () => {
        const original = client.browseMany;
        let calls = 0;
        client.browseMany = async function (ids) {
            if (calls++ === 0) {
                await sleep(200);
                throw new Error('simuliert');
            }
            return original.call(client, ids);
        };
        const first = engine.sync();
        await sleep(50);
        await Promise.all([first, engine.sync()]);
        client.browseMany = original;
        expect(calls).to.be.above(1);
    });

    it('gibt einen kurz fehlenden Knoten nicht auf und findet ihn wieder', async function () {
        this.timeout(20000);
        const original = client.readNodeClasses;
        let missing = true;
        client.readNodeClasses = async function (ids) {
            const r = await original.call(client, ids);
            if (missing && r.has('ns=1;s=Grenzen.Aktiv')) {
                r.set('ns=1;s=Grenzen.Aktiv', 0);
            }
            return r;
        };
        engine.recheckDelay = 3000;
        await engine.sync();
        expect(state('OK').q || 0).to.equal(0);
        expect(adapter.objects['opcua-struct.0.vars.T.OK'].native.missing).to.equal(false);
        await waitFor(() => invalid() === true && adapter.objects['opcua-struct.0.vars.T.OK'].native.missing === true, 3000);
        expect(state('OK').val).to.equal(true);
        missing = false;
        await good();
        client.readNodeClasses = original;
        expect(adapter.objects['opcua-struct.0.vars.T.OK'].native.missing).to.equal(false);
        await setS7(false);
        await waitFor(() => state('OK').val === false);
    });

    it('verbindet sich neu, wenn der Server ein Abonnement beendet', async function () {
        this.timeout(15000);
        engine.retryDelay = 5000;
        client.subscriptions[0].emit('terminated');
        await sleep(100);
        expect(engine.downSince).to.be.above(0);
        await waitFor(() => engine.downSince === 0 && client.subscriptions.length === 1, 9000);
    });

    it('schreibt leere Eingaben nicht als 0 oder false', async () => {
        const before = [mock.data['DB_Test.Gesamt_F'], mock.data['Grenzen.Min']];
        for (const [rel, val] of [['F', null], ['F', ''], ['F', ' '], ['I', null], ['I', ''], ['OK', null], ['OK', ''], ['S', null]]) {
            await engine.write(`opcua-struct.0.vars.T.${rel}`, { val });
        }
        expect([mock.data['DB_Test.Gesamt_F'], mock.data['Grenzen.Min']]).to.deep.equal(before);
        expect(mock.data['Grenzen.Aktiv']).to.equal(true);
        expect(mock.data['DB_Test.Name']).to.equal('Linie 1');
        expect(adapter.warnings).to.have.length(8);
        await engine.write('opcua-struct.0.vars.T.S', { val: '' }); // leerer Text ist erlaubt
        expect(mock.data['DB_Test.Name']).to.equal('');
        await engine.write('opcua-struct.0.vars.T.I', { val: 0 });
        expect(mock.data['Grenzen.Min']).to.equal(0);
    });

    it('hält die Werte über einen Neustart des Servers und liest danach weiter', async function () {
        this.timeout(40000);
        await mock.server.shutdown(100);
        await waitFor(() => !client.connected, 10000);
        expect(state('OK').val).to.equal(true);
        await waitFor(() => invalid() === true, 5000);
        expect(state('OK').val).to.equal(true);
        expect(adapter.warnings.filter(w => w.includes('keine gültigen Werte'))).to.have.length(1);
        mock = await startMockServer(48460);
        await waitFor(() => client.connected && invalid() === false, 25000);
        await setS7(false);
        await waitFor(() => state('OK').val === false);
    });
});
