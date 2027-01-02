'use strict';

/** Minimaler ioBroker-Ersatz: hält Objekte und States im Speicher */
function createFakeAdapter(given) {
    // wo es nicht um die Lesearten geht, wird alles überwacht
    const config = { livePatterns: '*', ...given };
    const objects = {};
    const states = {};
    const ns = 'opcua-struct.0';
    const log = { debug() {}, info() {}, warn(m) { adapter.warnings.push(m); }, error(m) { adapter.warnings.push(m); } };
    const full = id => (id.startsWith(`${ns}.`) ? id : `${ns}.${id}`);
    const adapter = {
        namespace: ns, config, log, objects, states, warnings: [],
        async getAdapterObjectsAsync() { return JSON.parse(JSON.stringify(objects)); },
        async setObjectNotExistsAsync(id, obj) { if (!objects[full(id)]) { objects[full(id)] = JSON.parse(JSON.stringify(obj)); } },
        async extendObjectAsync(id, patch) {
            const o = objects[full(id)];
            o.common = { ...o.common, ...patch.common };
            o.native = { ...o.native, ...patch.native };
        },
        async setStateAsync(id, state) { states[full(id)] = state; },
        async getStatesAsync() { return { ...states }; },
        async delObjectAsync(id) { delete objects[full(id)]; delete states[full(id)]; },
        async getStateAsync(id) { return states[full(id)] || null; },
        val(rel) { const s = states[`${ns}.vars.${rel}`]; return s && s.val; },
    };
    return adapter;
}

/** Wartet, bis die Bedingung erfüllt ist */
async function waitFor(check, ms = 8000) {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) {
            throw new Error('Zeitüberschreitung beim Warten');
        }
        await new Promise(r => setTimeout(r, 50));
    }
}

module.exports = { createFakeAdapter, waitFor };
