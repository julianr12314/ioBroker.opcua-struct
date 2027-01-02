'use strict';

/**
 * Leseplan: legt je Datenpunkt fest, wie er gelesen wird. Reine Logik ohne Adapter.
 *
 *  - live:   dauernd überwacht (ein überwachtes Element in der S7), nur für Kritisches
 *  - medium: im mittleren Takt in Blöcken gelesen
 *  - poll:   im langsamen Takt in Blöcken gelesen
 *  - demand: bei Bedarf gelesen (Start, nach dem Schreiben, auf Knopfdruck, auf Wunsch im eigenen Takt)
 *  - unused: gehört zu einem nicht benutzten Platz, wird nicht gelesen
 */

/** Arten, die man je Auswahl und je Datenpunkt fest vorgeben kann; alles andere heißt "nach den Regeln" */
const READ_MODES = ['live', 'medium', 'poll', 'demand'];

const DEFAULT_LIVE = 'Anz.*Stoerung, Anz.*Warnung, Licht.*.Anz.Ein, Rollo.*.Anz.Ist_Proz, Kontakt.*.Anz.Offen, Schloss.*.Anz.Verriegelt';
const DEFAULT_MEDIUM = 'Licht.*.Anz.Ist, Anz.Status';
const DEFAULT_SETTINGS = 'Einst, Kenn';
const DEFAULT_MARKER = 'Einst.Benutzt';

/**
 * Gültige Vorgabe oder leer (= nach den Regeln).
 *
 * @param {any} mode Eingabe
 * @returns {string} live, medium, poll, demand oder ''
 */
function readMode(mode) {
    return READ_MODES.includes(mode) ? mode : '';
}

/**
 * Baut aus "Licht.*.Anz.Ein, Kenn" eine Prüffunktion für Pfade. Ein Muster trifft, wenn seine Teile
 * irgendwo im Pfad direkt hintereinander stehen. * steht für beliebige Zeichen innerhalb eines Teils.
 * Groß-/Kleinschreibung ist egal.
 *
 * @param {string} [text] Muster, durch Komma, Semikolon oder Zeilenumbruch getrennt
 * @returns {(id: string) => boolean} true = Muster trifft
 */
function makePathMatcher(text) {
    const patterns = String(text || '')
        .split(/[,;\n]/)
        .map(p => p.trim())
        .filter(Boolean)
        .map(p => p.split('.').map(part => new RegExp(`^${part.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i')));
    return id => {
        const parts = id.split('.');
        return patterns.some(p => {
            for (let i = 0; i + p.length <= parts.length; i++) {
                if (p.every((re, k) => re.test(parts[i + k]))) {
                    return true;
                }
            }
            return false;
        });
    };
}

/**
 * Kennungen "Platz benutzt" finden.
 *
 * @param {object[]} leaves Blätter
 * @param {string} marker Pfadende, z. B. "Einst.Benutzt"; leer = keine Kennung
 * @returns {Map<string, string>} ID der Kennung -> ID des Platzes, zu dem sie gehört
 */
function findMarkers(leaves, marker) {
    const end = String(marker || '').trim().toLowerCase();
    const out = new Map();
    if (end) {
        for (const { id } of leaves) {
            if (id.toLowerCase().endsWith(`.${end}`)) {
                out.set(id, id.slice(0, -end.length - 1));
            }
        }
    }
    return out;
}

/** Alle übergeordneten IDs, die nächste zuerst */
function parentsOf(id) {
    const out = [];
    for (let i = id.lastIndexOf('.'); i > 0; i = id.lastIndexOf('.', i - 1)) {
        out.push(id.slice(0, i));
    }
    return out;
}

/**
 * Ordnet jedes Blatt einer Leseart zu.
 *
 * @param {object} opt Angaben
 * @param {object[]} opt.leaves Blätter (id, nodeId, rootId, settings)
 * @param {object[]} opt.roots Auswahl mit rootId, nodeId und read
 * @param {{live?: string, medium?: string, settings?: string}} opt.rules Muster
 * @param {Map<string, string>} opt.markers Kennungen aus findMarkers
 * @param {(id: string) => boolean} opt.isUsed liefert zu einer Kennung, ob der Platz benutzt ist
 * @returns {Map<string, 'live'|'medium'|'poll'|'demand'|'unused'>} Leseart je Blatt-ID
 */
function makePlan(opt) {
    const isLive = makePathMatcher(opt.rules.live);
    const isMedium = makePathMatcher(opt.rules.medium);
    const isSetting = makePathMatcher(opt.rules.settings);
    const roots = new Map(opt.roots.map(r => [r.rootId, r]));
    const unused = new Set([...opt.markers].filter(([id]) => !opt.isUsed(id)).map(([, slot]) => slot));
    const plan = new Map();
    const liveNodes = new Set();
    for (const leaf of opt.leaves) {
        const root = roots.get(leaf.rootId) || {};
        const own = opt.markers.get(leaf.id);
        // einzeln angehakt: der Wert ist ausdrücklich gewünscht und hängt an keinem Platz
        const single = leaf.nodeId === root.nodeId;
        const fixed = readMode(leaf.settings && leaf.settings.read) || readMode(root.read);
        let mode;
        if (!single && parentsOf(leaf.id).some(p => p !== own && unused.has(p))) {
            mode = 'unused';
        } else if (fixed) {
            // die Kennung muss im Takt gelesen werden, sonst fällt das Einschalten nicht auf
            mode = own && fixed === 'demand' ? 'poll' : fixed;
        } else if (single || isLive(leaf.id)) {
            mode = 'live';
        } else if (isMedium(leaf.id)) {
            mode = 'medium';
        } else {
            mode = !own && isSetting(leaf.id) ? 'demand' : 'poll';
        }
        plan.set(leaf.id, mode);
        if (mode === 'live') {
            liveNodes.add(leaf.nodeId);
        }
    }
    // Felder eines gemeinsamen Knotens (Array, Paket) kommen ohnehin zusammen
    for (const leaf of opt.leaves) {
        if (liveNodes.has(leaf.nodeId)) {
            plan.set(leaf.id, 'live');
        }
    }
    return plan;
}

/** Zählt die Lesearten */
function countPlan(plan) {
    const out = { live: 0, medium: 0, poll: 0, demand: 0, unused: 0 };
    for (const mode of plan.values()) {
        out[mode]++;
    }
    return out;
}

module.exports = { readMode, makePathMatcher, findMarkers, parentsOf, makePlan, countPlan, DEFAULT_LIVE, DEFAULT_MEDIUM, DEFAULT_SETTINGS, DEFAULT_MARKER };
