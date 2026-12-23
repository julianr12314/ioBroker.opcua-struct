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

                // Befehle der Auswahl-Seite
                const send = (command, message) => new Promise(resolve => harness.sendTo('opcua-struct.0', command, message, resolve));
                const info = await send('getSelection', {});
                expect(info.connected).to.equal(true);
                expect(info.selection).to.have.length(1);
                const root = await send('browse', {});
                expect(root.children.map(c => c.name)).to.include('Objects');
                const preview = await send('preview', { selection: [{ nodeId: 'ns=1;s=DB_Test.Motor', path: ['Objects', 'Motor'] }] });
                expect(preview.count).to.equal(4);
                const saved = await send('saveSelection', { selection: [] });
                expect(saved.ok).to.equal(true);
                const instance = await new Promise(resolve => harness.objects.getObject('system.adapter.opcua-struct.0', (_e, o) => resolve(o)));
                expect(instance.native.selection).to.deep.equal([]);
            });
        });
    },
});
