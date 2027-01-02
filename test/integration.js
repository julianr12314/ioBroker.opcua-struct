const path = require('node:path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');
const { startMockServer } = require('./mock/server');

// Startet den Adapter in einem echten js-controller gegen den Test-Server
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('gegen den Test-Server', getHarness => {
            let mock;
            before(async () => {
                mock = await startMockServer(48430);
            });
            after(async () => {
                await mock.server.shutdown(100);
            });

            it('verbindet sich, legt die Datenpunkte an und schreibt', async function () {
                this.timeout(90000);
                const harness = getHarness();
                await harness.changeAdapterConfig('opcua-struct', {
                    native: {
                        endpointUrl: mock.url,
                        selection: [{ nodeId: 'ns=1;s=DB_Test.Motor', path: ['Objects', 'Motor'], group: 'standard' }],
                    },
                });
                await harness.startAdapterAndWait();
                const id = 'opcua-struct.0.vars.Objects.Motor.Drehzahl';
                const getState = () => new Promise(resolve => harness.states.getState(id, (_e, s) => resolve(s)));
                const wait = async check => {
                    for (let i = 0; i < 200; i++) {
                        if (check(await getState())) {
                            return;
                        }
                        await new Promise(r => setTimeout(r, 200));
                    }
                    throw new Error('Wert nicht angekommen');
                };
                await wait(s => s && s.val === 1450);
                await new Promise(resolve => harness.states.setState(id, { val: 700, ack: false, from: 'system.adapter.test.0' }, resolve));
                await wait(s => s && s.ack && s.val === 700);
                expect(mock.data['Motor.Drehzahl']).to.equal(700);

                // ohne Kritisches wird nichts überwacht; der Knopf liest trotzdem alles
                const other = key => new Promise(resolve => harness.states.getState(`opcua-struct.0.${key}`, (_e, s) => resolve(s)));
                expect((await other('info.monitored')).val).to.equal(0);
                mock.data['Motor.Drehzahl'] = 701;
                await new Promise(resolve => harness.states.setState('opcua-struct.0.info.readAll', { val: true, ack: false, from: 'system.adapter.test.0' }, resolve));
                await wait(s => s && s.val === 701);

                // Befehle der Auswahl-Seite
                const send = (command, message) => new Promise(resolve => harness.sendTo('opcua-struct.0', command, message, resolve));
                const info = await send('getSelection', {});
                expect(info.connected).to.equal(true);
                expect(info.selection).to.have.length(1);
                const root = await send('browse', {});
                expect(root.children.map(c => c.name)).to.include('Objects');
                const preview = await send('preview', { selection: [{ nodeId: 'ns=1;s=DB_Test.Motor', path: ['Objects', 'Motor'] }] });
                expect(preview.count).to.equal(4);
                expect(preview.plan).to.deep.equal({ live: 0, medium: 0, poll: 4, demand: 0, unused: 0 });
                expect((await send('readAll', {})).count).to.equal(4);
                const found = await send('search', { text: 'drehzahl' });
                expect(found.hits).to.have.length(1);
                const groups = await send('getGroups', {});
                expect(groups.map(g => g.value)).to.include('standard');
                const saved = await send('saveSelection', { selection: [] });
                expect(saved.ok).to.equal(true);
                const instance = await new Promise(resolve => harness.objects.getObject('system.adapter.opcua-struct.0', (_e, o) => resolve(o)));
                expect(instance.native.selection).to.deep.equal([]);
            });
        });
    },
});

// Update einer bestehenden Instanz: fehlende Angaben (Zahnrad) werden ergänzt, Nutzerwerte bleiben
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Update von 0.3.0', getHarness => {
            it('ergänzt die Instanz und behält die Einstellungen', async function () {
                this.timeout(90000);
                const harness = getHarness();
                const id = 'system.adapter.opcua-struct.0';
                const get = () => new Promise(resolve => harness.objects.getObject(id, (_e, o) => resolve(o)));
                const obj = await get();
                delete obj.common.supportCustoms;
                obj.common.adminUI = { config: 'json' };
                delete obj.native.dbChanges;
                delete obj.native.pollSeconds;
                delete obj.native.usedMarker;
                obj.native.endpointUrl = 'opc.tcp://127.0.0.1:1';
                obj.native.maxPoints = 1234;
                await new Promise(resolve => harness.objects.setObject(id, obj, resolve));
                await harness.startAdapter();
                let now;
                for (let i = 0; i < 100; i++) {
                    await new Promise(r => setTimeout(r, 200));
                    now = await get();
                    if (now.common.supportCustoms) {
                        break;
                    }
                }
                expect(now.common.supportCustoms).to.equal(true);
                expect(now.common.adminUI.custom).to.equal('json');
                expect(now.native.dbChanges).to.equal('auto');
                expect(now.native.maxPoints).to.equal(1234);
                expect(now.native.pollSeconds).to.equal(10);
                expect(now.native.usedMarker).to.equal('Einst.Benutzt');
                expect(now.native.endpointUrl).to.equal('opc.tcp://127.0.0.1:1');
            });
        });
    },
});
