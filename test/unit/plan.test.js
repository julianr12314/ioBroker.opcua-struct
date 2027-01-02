'use strict';

const { expect } = require('chai');
const { makePathMatcher, findMarkers, makePlan, countPlan, DEFAULT_LIVE, DEFAULT_MEDIUM, DEFAULT_SETTINGS, DEFAULT_MARKER } = require('../../lib/plan');
const io = require('../../io-package.json');

const Z = 'DB.Zimmer_EG.BD';
/** Plan für IDs hinter Z; used = Kennungen, die true sind */
function plan(ids, used, extra = {}) {
    const leaves = ids.map(id => ({ id: `${Z}.${id}`, nodeId: id, rootId: 'DB.Zimmer_EG', settings: (extra.settings || {})[id] || {} }));
    const markers = findMarkers(leaves, extra.marker ?? DEFAULT_MARKER);
    const result = makePlan({
        leaves, markers,
        roots: [{ rootId: 'DB.Zimmer_EG', nodeId: 'root', read: extra.read }],
        rules: { live: DEFAULT_LIVE, medium: DEFAULT_MEDIUM, settings: DEFAULT_SETTINGS },
        isUsed: id => used.includes(id.slice(Z.length + 1)),
    });
    return Object.fromEntries(ids.map(id => [id, result.get(`${Z}.${id}`)]));
}

describe('Leseplan', () => {
    it('hat dieselben Startwerte wie io-package.json', () => {
        expect([io.native.livePatterns, io.native.mediumPatterns, io.native.settingsPatterns, io.native.usedMarker]).to.deep.equal([DEFAULT_LIVE, DEFAULT_MEDIUM, DEFAULT_SETTINGS, DEFAULT_MARKER]);
    });

    it('vergleicht Muster teilweise und ohne Groß-/Kleinschreibung', () => {
        const m = makePathMatcher('Licht.*.Anz.Ein; kenn');
        expect([m('A.Licht.0.Anz.Ein'), m('A.Licht.0.Anz.Ein_2'), m('A.Licht.0.Ist.Ein'), m('A.Kenn.Name'), m('A.Kennung')])
            .to.deep.equal([true, false, false, true, false]);
        expect(makePathMatcher('')('A')).to.equal(false);
    });

    it('überwacht im Zimmer nur Kritisches', () => {
        const used = ['Einst.Benutzt', 'Licht.0.Einst.Benutzt', 'Rollo.0.Einst.Benutzt'];
        expect(plan(['Anz.Sammel_Stoerung', 'Anz.Warnung', 'Anz.Belegt', 'Licht.0.Anz.Ein', 'Licht.0.Anz.Ist.Ein', 'Licht.0.Einst.Tag.Ein',
            'Licht.0.Kenn.Name', 'Licht.0.Einst.Benutzt', 'Rollo.0.Anz.Ist_Proz', 'Rollo.0.Cmd.Auf', 'Einst.Benutzt', 'Kontakt.0.Anz.Offen', 'Schloss.1.Anz.Verriegelt'], used))
            .to.deep.equal({
                'Anz.Sammel_Stoerung': 'live', 'Anz.Warnung': 'live', 'Anz.Belegt': 'poll', 'Licht.0.Anz.Ein': 'live', 'Licht.0.Anz.Ist.Ein': 'medium',
                'Licht.0.Einst.Tag.Ein': 'demand', 'Licht.0.Kenn.Name': 'demand', 'Licht.0.Einst.Benutzt': 'poll', 'Rollo.0.Anz.Ist_Proz': 'live',
                'Rollo.0.Cmd.Auf': 'poll', 'Einst.Benutzt': 'poll', 'Kontakt.0.Anz.Offen': 'live', 'Schloss.1.Anz.Verriegelt': 'live',
            });
    });

    it('ordnet Helligkeit, Lichtfarbe und Status der mittleren Stufe zu, Einstellungen nicht', () => {
        const ids = ['Licht.0.Anz.Ist.Proz', 'Licht.0.Anz.Ist.Kelvin', 'Ventil.1.Anz.Status', 'Licht.0.Antrieb.Ist.Proz', 'Licht.0.Einst.Tag.Proz', 'Temperatur.Wert.Status'];
        expect(Object.values(plan(ids, []))).to.deep.equal(['medium', 'medium', 'medium', 'poll', 'demand', 'poll']);
    });

    it('liest von nicht benutzten Plätzen nur die Kennung, auch verschachtelt', () => {
        const ids = ['Einst.Benutzt', 'Anz.Stoerung', 'Licht.0.Einst.Benutzt', 'Licht.0.Anz.Ein', 'Licht.0.Einst.Art'];
        expect(Object.values(plan(ids, ['Einst.Benutzt']))).to.deep.equal(['poll', 'live', 'poll', 'unused', 'unused']);
        expect(Object.values(plan(ids, ['Licht.0.Einst.Benutzt']))).to.deep.equal(['poll', 'unused', 'unused', 'unused', 'unused']);
        expect(Object.values(plan(ids, [], { marker: '' }))).to.deep.equal(['demand', 'live', 'demand', 'live', 'demand']);
    });

    it('lässt Vorgaben je Auswahl und je Datenpunkt gelten', () => {
        const ids = ['Anz.Belegt', 'Einst.Nacht_ZP', 'Einst.Benutzt'];
        expect(Object.values(plan(ids, ['Einst.Benutzt'], { read: 'demand', settings: { 'Anz.Belegt': { read: 'live' } } })))
            .to.deep.equal(['live', 'demand', 'poll']);
    });

    it('überwacht einzeln angehakte Werte immer', () => {
        const leaves = [{ id: 'DB_Safty.RM.Raum.0.OK', nodeId: 'n', rootId: 'DB_Safty.RM.Raum.0.OK' }];
        const result = makePlan({ leaves, markers: new Map(), roots: [{ rootId: leaves[0].id, nodeId: 'n' }], rules: { live: '', settings: 'RM' }, isUsed: () => true });
        expect(countPlan(result)).to.deep.equal({ live: 1, medium: 0, poll: 0, demand: 0, unused: 0 });
    });
});
