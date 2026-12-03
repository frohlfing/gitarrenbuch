/**
 * Dialog "Metrum umschreiben" (Bedienung siehe README): rechnet Notenwerte, Tempo, Takte und Taktart um, ohne dass der
 * Song anders klingt (Gegenstück zu "Transponieren").
 *
 * Was nicht als ein Notenwert geht, wird angebunden; ungenau Notiertes rückt auf die nächste Sechzehntel (planVoice()).
 * Sync-Punkte, Tempowechsel und Fermaten behalten ihre Stelle in der Musik, Abschnitte, Wiederholungen und Taktstriche
 * wandern mit ihrem Takt. Was sich so nicht umrechnen lässt, sperrt "Anwenden" (RetimeResult.problems). Der Dialog
 * zeigt alle Varianten in einer sortierbaren Tabelle, bewertet sie (assessVariant(): Problem, Kriterien)
 * und empfiehlt die, mit denen sich der Song leichter liest (recommendations()).
 */

import {escapeHtml} from '../lib/format.js';
import {glyph, GLYPHS, svgIcon} from '../ui/icons.js';
import {closeOverlay, openOverlay} from '../ui/overlay.js';
import {gridToSvg, patternGridHtml} from '../ui/sheetview.js';
import {
    beatTicks,
    chordsTrack,
    parseScore,
    relinkBars,
    roundTempo,
    shortBeatsName,
    splitTicks,
    tempoAt,
    tieChain,
    timeline,
    tracksWithShortBeats,
    trackName,
    WHOLE_TICKS,
    writeScore,
} from '../lib/notation.js';
import {beatPattern, chordTimeline, deriveBar, meterAccents, slotCount} from '../lib/patterns.js';
import {analyzeRhythm, groupsOfThree} from './rhythm.js';

/** @typedef {import('../../../types/alphatab').model.Score} Score */
/** @typedef {import('../../../types/alphatab').model.Beat} Beat */
/** @typedef {import('../../../types/alphatab').model.Track} Track */
/** @typedef {typeof import('../../../types/alphatab')} AlphaTabModule */

/**
 * Faktor als Bruch: Zähler, Nenner.
 * @typedef {[number, number]} Ratio
 */

/**
 * Taktart.
 * @typedef {{num: number, den: number}} TimeSig
 */

/**
 * Was der Dialog am Song ändert.
 * @typedef {Object} Retime
 * @property {Ratio} notes Faktor der Notenwerte
 * @property {Ratio} tempo Faktor des Tempos
 * @property {Ratio} bars Faktor der Taktzahl (1/2: je 2 zusammenfassen, 2/1: jeden teilen)
 * @property {number} denFactor Faktor im Nenner der Taktart (aus der gewählten Taktart, gilt für alle Taktarten)
 */

/**
 * Ergebnis der Umrechnung.
 * @typedef {Object} RetimeResult
 * @property {string[]} problems was sich nicht umrechnen lässt (dann ist das Modell unbrauchbar)
 * @property {string[]} warnings was dabei automatisch angepasst wird (Noten gerückt, Abschnitt verschoben, Takt
 *   aufgefüllt)
 * @property {number} ties neu angebundene Schläge
 * @property {string} [shuffle] Hinweis, dass die Shuffle-Achtel ausgeschrieben sind (shuffleHint()); fehlt ohne Shuffle
 *   oder wenn es bleibt (dropsShuffle())
 */

/** Auswahl für Notenwerte und Tempo: Faktor und Bezeichnung. @type {[Ratio, string][]} */
const FACTORS = [[[1, 3], 'dritteln'], [[1, 2], 'halbieren'], [[2, 3], 'um ein Drittel kürzen'],
    [[1, 1], 'unverändert'], [[3, 2], 'um die Hälfte verlängern'], [[2, 1], 'verdoppeln'], [[3, 1], 'verdreifachen']];

/** Auswahl für die Takte: Faktor der Taktzahl und Bezeichnung. @type {[Ratio, string][]} */
const BAR_FACTORS = [[[1, 3], 'je 3 zu einem zusammenfassen'], [[1, 2], 'je 2 zu einem zusammenfassen'],
    [[1, 1], 'unverändert'], [[2, 1], 'jeden in 2 teilen'], [[3, 1], 'jeden in 3 teilen']];

/** Notenwerte, die ein Schlag haben kann (1 = Ganze); kürzere als 32 unterstützt das Gitarrenbuch nicht. */
const VALUES = [1, 2, 4, 8, 16, 32];

/** Nenner, die eine Taktart haben kann. */
const DENOMINATORS = [1, 2, 4, 8, 16, 32];

/** Namen der Notenwerte. @type {Object<number, string>} */
const VALUE_NAMES = {
    1: 'Ganze', 2: 'Halbe', 4: 'Viertel', 8: 'Achtel', 16: 'Sechzehntel', 32: 'Zweiunddreißigstel',
    64: 'Vierundsechzigstel', 128: 'Hundertachtundzwanzigstel', 256: 'Zweihundertsechsundfünfzigstel'
};

/** Zeichen der Notenwerte (Bravura). @type {Object<number, string>} */
const VALUE_GLYPHS = {
    1: GLYPHS.whole, 2: GLYPHS.half, 4: GLYPHS.quarter, 8: GLYPHS.eighth, 16: GLYPHS.sixteenth,
    32: GLYPHS.thirtySecond, 64: GLYPHS.n64, 128: GLYPHS.n128, 256: GLYPHS.n256
};

/** So viele Rhythmen zeigt die Vorschau. */
const PREVIEW_PATTERNS = 4;

/** Wartezeit nach der letzten Eingabe, bis die Vorschau neu entsteht (ms). */
const PREVIEW_MS = 300;

/** Höchste Breite einer Zeile "Jetzt"/"Danach" in der Vorschau (px). */
const LANE_WIDTH = 480;

/** Breite eines Rasterplatzes des feinsten Rasters in der Vorschau, wenn Platz ist (px). */
const SLOT_WIDTH = 26;

/** Höchste Höhe der Tabelle der Varianten als Anteil der Fensterhöhe. */
const LIST_SHARE = 0.47;

/** So viel ist von der letzten, angeschnittenen Zeile der Tabelle zu sehen. */
const CUT_ROW = 0.7;

/** Breite eines Zeichens im Akkordnamen über einem Raster (px, geschätzt). */
const CHORD_CHAR_WIDTH = 8;

/**
 * Wert mal Faktor.
 * @param {number} x Wert
 * @param {Ratio} ratio Faktor
 * @returns {number}
 */
const times = (x, [p, q]) => x * p / q;

/**
 * Tempo mal Faktor, auf eine ganze Zahl gerundet: Tempi sind im Gitarrenbuch immer ganzzahlig (roundTempo()). Mit
 * Audiospur ändert das die Wiedergabe nicht (sie folgt zwischen den Sync-Punkten der Aufnahme), ohne nur um Bruchteile
 * eines Prozents.
 * @param {number} bpm Tempo
 * @param {Ratio} ratio Faktor
 * @returns {number}
 */
const scaledTempo = (bpm, ratio) => roundTempo(times(bpm, ratio));

/**
 * Ob zwei Faktoren gleich sind.
 * @param {Ratio} a Faktor
 * @param {Ratio} b Faktor
 * @returns {boolean}
 */
const sameRatio = (a, b) => a[0] * b[1] === a[1] * b[0];

/**
 * Notenwert ohne Triolennote, der genauso lang ist.
 * @param {number} ticks Länge
 * @returns {?{duration: number, dots: number}}
 */
function plainValue(ticks) {
    for (const duration of VALUES) {
        for (const dots of [0, 1, 2]) {
            if (Math.abs(WHOLE_TICKS / duration * [1, 1.5, 1.75][dots] - ticks) < 1e-6) return {duration, dots};
        }
    }
    return null;
}

/**
 * Notenwert für einen Schlag mit einer neuen Länge, ohne ihn zu ändern: ein Notenwert (auch punktiert oder als Triolennote,
 * eine andere Unterteilung des Schlags bleibt), sonst angebundene Teile.
 * @param {Beat} beat Schlag
 * @param {number} ticks neue Länge
 * @returns {?{duration?: number, dots?: number, tuplet?: ?Ratio, parts?: {duration: number, dots: number}[]}} null,
 *   wenn es nicht geht (Triolennote, die angebunden werden müsste, oder nicht auf dem Raster der Zweiunddreißigstel)
 */
function fitValue(beat, ticks) {
    const plain = plainValue(ticks);
    if (plain) return {...plain, tuplet: null};
    const tuplets = beat.hasTuplet ? [[beat.tupletNumerator, beat.tupletDenominator]] : [];
    if (!tuplets.some(([n, d]) => n === 3 && d === 2)) tuplets.push([3, 2]);
    for (const [n, d] of tuplets) {
        const value = plainValue(ticks * n / d);
        if (value) return {...value, tuplet: [n, d]};
    }
    const parts = beat.hasTuplet ? null : splitTicks(ticks);
    return parts ? {parts} : null;
}

/**
 * Gibt einem Schlag eine neue Länge (fitValue()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {number} ticks neue Länge
 * @returns {?Beat[]} der Schlag und angebundene neue; null, wenn es nicht geht
 */
function setLength(alphaTab, beat, ticks) {
    const fit = fitValue(beat, ticks);
    if (!fit) return null;
    if (fit.parts) return tieChain(alphaTab, beat, fit.parts);
    beat.duration = fit.duration;
    beat.dots = fit.dots;
    beat.tupletNumerator = fit.tuplet?.[0] ?? -1;
    beat.tupletDenominator = fit.tuplet?.[1] ?? -1;
    return [beat];
}

/**
 * Rechnet den Notenwert eines Schlags um (setLength()). Grace Notes bleiben, wie sie sind.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {Ratio} ratio Faktor
 * @returns {?Beat[]} der Schlag und angebundene neue; null, wenn es nicht geht
 */
function scaleBeat(alphaTab, beat, ratio) {
    if (beat.graceType) return [beat];
    return setLength(alphaTab, beat, times(beatTicks(beat), ratio));
}

/** Raster, auf das scaleVoice() ungenau notierte Stellen rückt: Sechzehntel (nach der Umrechnung). */
const SNAP_TICKS = WHOLE_TICKS / 16;

/** So weit darf scaleVoice() eine Stelle höchstens rücken: eine Zweiunddreißigstel (nach der Umrechnung). */
const SNAP_MAX = WHOLE_TICKS / 32;

/**
 * Neue Längen der Schläge einer Stimme, ohne sie zu ändern. Lässt sich ein Schlag nicht umrechnen, ist er meist
 * ungenau notiert (z. B. punktierte Sechzehntel vor einer Zweiunddreißigstel in einem Song mit Triolen): Dann rücken
 * seine Grenzen, die nicht auf dem Raster der Zweiunddreißigstel liegen, auf die nächste Sechzehntel (SNAP_TICKS,
 * höchstens SNAP_MAX weit), und die Nachbarn werden entsprechend länger oder kürzer. Der Takt bleibt gleich lang. Geht
 * das nicht (Vierundsechzigstel fielen auf eine Stelle), rücken sie auf die Zweiunddreißigstel daneben. Nicht gerückt
 * wird, was erst durch die Umrechnung zu kurz wird (tooShort()).
 * @param {Beat[]} beats Schläge der Stimme
 * @param {Ratio} ratio Faktor
 * @returns {?{lengths: number[], snapped: boolean[]}} Länge je Schlag (Grace Notes 0) und ob er gerückt wurde; null,
 *   wenn es nicht geht
 */
function planVoice(beats, ratio) {
    const lengths = beats.map(b => b.graceType ? 0 : times(beatTicks(b), ratio));
    const bad = beats.map((b, i) => !b.graceType && !fitValue(b, lengths[i]));
    if (!bad.includes(true)) return {lengths, snapped: beats.map(() => false)};
    if (tooShort(beats, ratio)) return null;

    // Grenzen der Schläge; die ungenauen Grenzen schlechter Schläge rücken (gleiche Stellen, z. B. an Grace Notes,
    // zusammen).
    const bounds = [0];
    for (const length of lengths) bounds.push(bounds.at(-1) + length);
    const key = t => Math.round(t * 1000);
    const onGrid = t => Math.abs(t / SNAP_MAX - Math.round(t / SNAP_MAX)) < 1e-6;

    /** Ungenaue Grenzen, aufsteigend. @type {number[]} */
    const loose = [...new Set(bad.flatMap((isBad, i) => isBad ? [bounds[i], bounds[i + 1]] : []))]
        .filter(t => !onGrid(t)).sort((a, b) => a - b);

    /**
     * Neue Längen, wenn die ungenauen Grenzen so rücken.
     * @param {Map<number, number>} moves alte Grenze (key()) → neue
     * @returns {?{lengths: number[], snapped: boolean[]}} null, wenn es nicht geht
     */
    const apply = moves => {
        const moved = bounds.map(t => moves.get(key(t)) ?? t);
        const newLengths = beats.map((_, i) => moved[i + 1] - moved[i]);
        const snapped = beats.map((b, i) => !b.graceType && Math.abs(newLengths[i] - lengths[i]) > 1e-6);
        const fits = beats.every((b, i) => b.graceType || newLengths[i] > 1e-6 && fitValue(b, newLengths[i]));
        return fits ? {lengths: newLengths, snapped} : null;
    };
    const coarse = new Map(loose.map(t => [key(t), Math.round(t / SNAP_TICKS) * SNAP_TICKS]));
    if (loose.every(t => Math.abs(coarse.get(key(t)) - t) <= SNAP_MAX + 1e-6)) {
        const plan = apply(coarse);
        if (plan) return plan;
    }

    // Auf die nächste Zweiunddreißigstel, die zwischen den Grenzen davor und danach noch frei ist.
    const fine = new Map();
    for (const t of loose) {
        const before = bounds.findLast(x => key(x) < key(t)) ?? 0;
        const low = fine.get(key(before)) ?? before;
        const after = bounds.find(x => key(x) > key(t)) ?? Infinity;
        const high = loose.includes(after) ? Infinity : after;
        const down = Math.floor(t / SNAP_MAX) * SNAP_MAX;
        const to = [down, down + SNAP_MAX].sort((a, b) => Math.abs(a - t) - Math.abs(b - t))
            .find(x => x > low + 1e-6 && x < high - 1e-6);
        if (to === undefined) return null;
        fine.set(key(t), to);
    }
    return apply(fine);
}

/**
 * Ob eine Umrechnung Noten kürzer als eine Zweiunddreißigstel macht, die es vorher nicht waren.
 * @param {Beat[]} beats Schläge einer Stimme
 * @param {Ratio} ratio Faktor
 * @returns {boolean}
 */
function tooShort(beats, ratio) {
    const shortest = WHOLE_TICKS / 32;
    return beats.some(b => {
        if (b.graceType || b.duration > 32) return false;
        const length = times(beatTicks(b), ratio);
        return length < shortest - 1e-6 && !fitValue(b, length);
    });
}

/** Problem, wenn tooShort() zutrifft. */
const TOO_SHORT = 'Es entstünden Schläge kürzer als eine 32tel, die der Editor nicht unterstützt.';

/**
 * Rechnet die Notenwerte einer Stimme um (planVoice(), setLength()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat[]} beats Schläge der Stimme, werden geändert
 * @param {Ratio} ratio Faktor
 * @returns {?{beats: Beat[], snapped: number}} neue Schläge und Zahl der gerückten Schläge; null, wenn es nicht geht
 */
function scaleVoice(alphaTab, beats, ratio) {
    const plan = planVoice(beats, ratio);
    if (!plan) return null;
    return {
        beats: beats.flatMap((b, i) => b.graceType ? [b] : setLength(alphaTab, b, plan.lengths[i])),
        snapped: plan.snapped.filter(Boolean).length,
    };
}

/**
 * Was die Umrechnung mit einem Faktor an den Notenwerten ändert, ohne etwas zu ändern.
 * @typedef {Object} NoteStats
 * @property {number} cost wie schwer sich die Noten danach lesen: Triolennoten, Bindebögen und neue Punktierungen kürzer
 *   als ein Schlag (gerade Achtel → punktierte Achtel) je 1, gerückte Stellen je 3
 * @property {number} tuplets Triolennoten danach
 * @property {Map<string, number>} snaps gerückte Stellen je Spur (planVoice())
 * @property {Set<number>} failed Takte, deren Notenwerte sich nicht umrechnen lassen
 * @property {boolean} tooShort ob das an zu kurzen Notenwerten liegt (tooShort())
 * @property {Set<number>} tupletBars Takte, in denen danach die Rhythmus-Spur Triolennoten hat
 * @property {Map<string, number>} changes Noten der Rhythmus-Spur, die von einer Triolennote oder einem Wert kürzer als eine Sechzehntel zu
 *   einem geraden, längeren Wert werden: "vorher|nachher" (Namen in der Mehrzahl, valueName()) → Anzahl
 */

/**
 * Notenwerte nach der Umrechnung mit einem Faktor (NoteStats).
 * @param {Score} score Noten
 * @param {Ratio} ratio Faktor
 * @param {number} beat Abstand der Klicks des Metronoms nach der Umrechnung (Ticks)
 * @param {number} checked Rhythmus-Spur
 * @returns {NoteStats}
 */
function noteStats(score, ratio, beat, checked) {
    let tuplets = 0;
    let ties = 0;
    let dotted = 0;
    let snapCount = 0;

    /** @type {NoteStats} */
    const stats = {cost: 0, tuplets: 0, snaps: new Map(), failed: new Set(), tooShort: false, tupletBars: new Set(),
        changes: new Map()};
    for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
        for (const voice of bar.voices) {
            if (voice.isEmpty) continue;
            const plan = planVoice(voice.beats, ratio);
            if (!plan) {
                stats.failed.add(bar.index);
                stats.tooShort ||= tooShort(voice.beats, ratio);
                continue;
            }
            for (const [i, b] of voice.beats.entries()) {
                if (b.graceType || b.isEmpty) continue;
                if (plan.snapped[i]) {
                    snapCount++;
                    stats.snaps.set(track.name, (stats.snaps.get(track.name) ?? 0) + 1);
                    continue;
                }
                const length = plan.lengths[i];
                const fit = fitValue(b, length);
                if (fit.parts) ties += fit.parts.length - 1;
                else if (fit.tuplet) {
                    tuplets++;
                    if (b.notes.length && track.index === checked) stats.tupletBars.add(bar.index);
                }
                else if (fit.dots && !b.dots && length < beat - 1e-6) dotted++;
                const hard = b.hasTuplet || beatTicks(b) < WHOLE_TICKS / 16 - 1e-6;
                if (track.index === checked && b.notes.length && hard && !fit.parts && !fit.tuplet
                    && length > beatTicks(b) - 1e-6) {
                    const key = `${valueName(b.duration, b.dots, b.hasTuplet)}|${valueName(fit.duration, fit.dots)}`;
                    stats.changes.set(key, (stats.changes.get(key) ?? 0) + 1);
                }
            }
        }
    }
    stats.tuplets = tuplets;
    stats.cost = tuplets + ties + dotted + 3 * snapCount;
    return stats;
}

/**
 * Name einer Triolennote (die einzelne Note, nicht die Gruppe).
 * @param {string} name Notenwert, z. B. "Achtel"
 * @returns {string} z. B. "Triolenachtel"
 */
const tripletName = name => `Triolen${name.charAt(0).toLowerCase()}${name.slice(1)}`;

/**
 * Name eines Notenwerts in der Mehrzahl, z. B. "Triolenachtel", "punktierte Viertel".
 * @param {number} duration Notenwert (4 = Viertel)
 * @param {number} dots Punktierung
 * @param {boolean} [triplet] als Triolennote
 * @returns {string}
 */
function valueName(duration, dots, triplet = false) {
    const plural = {1: 'Ganze', 2: 'Halbe'}[duration] ?? VALUE_NAMES[duration] ?? `1/${duration}`;
    return `${['', 'punktierte ', 'doppelt punktierte '][dots]}${triplet ? tripletName(plural) : plural}`;
}

/**
 * Taktarten mit der Länge einer Taktart mal Faktor: gleicher Zähler zuerst (6/8 → 6/4), mit sameDen gleicher Nenner
 * zuerst (4/4 geteilt → 2/4), dann nach Nenner.
 * @param {TimeSig} ts Taktart
 * @param {Ratio} ratio Faktor der Länge
 * @param {boolean} [sameDen] gleichen Nenner vorziehen
 * @returns {TimeSig[]}
 */
export function timeSignatureOptions(ts, [p, q], sameDen = false) {
    const options = [];
    for (const den of DENOMINATORS) {
        const top = ts.num * p * den;
        const bottom = ts.den * q;
        if (top % bottom === 0 && top / bottom >= 1 && top / bottom <= 32) options.push({num: top / bottom, den});
    }
    const rank = o => (o.num === ts.num ? 0 : 2) - (o.den === ts.den ? (sameDen ? 3 : 1) : 0);
    return options.sort((a, b) => rank(a) - rank(b) || a.den - b.den);
}

/**
 * Neue Taktart nach der Regel des Dialogs: der gewählte Faktor im Nenner, sonst die erste passende; gebräuchliche
 * (tsRank()) gehen vor.
 * @param {TimeSig} ts alte Taktart
 * @param {Ratio} ratio Faktor der Länge
 * @param {number} denFactor Faktor im Nenner
 * @returns {?TimeSig} null, wenn keine passt
 */
function newTimeSignature(ts, ratio, denFactor) {
    const options = timeSignatureOptions(ts, ratio);
    options.sort((a, b) => (b.den === ts.den * denFactor ? 1 : 0) - (a.den === ts.den * denFactor ? 1 : 0));
    return options.find(o => tsRank(o) >= 0) ?? options[0] ?? null;
}

/**
 * Faktor der Taktlänge: Notenwerte geteilt durch den Faktor der Taktzahl.
 * @param {Retime} plan Änderung
 * @returns {Ratio}
 */
export function lengthRatio(plan) {
    return [plan.notes[0] * plan.bars[1], plan.notes[1] * plan.bars[0]];
}

/**
 * Name eines Notenwerts nach der Umrechnung, z. B. Achtel halbiert: "Sechzehntel".
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {number} duration Notenwert vorher (4 = Viertel)
 * @param {Ratio} ratio Faktor
 * @param {boolean} [triplet] Notenwert vorher als Triolennote
 * @returns {string} mehrere angebunden mit "+"
 */
function scaledValueName(alphaTab, duration, ratio, triplet = false) {
    const beat = new alphaTab.model.Beat();
    beat.duration = duration;
    if (triplet) {
        beat.tupletNumerator = 3;
        beat.tupletDenominator = 2;
    }
    const chain = scaleBeat(alphaTab, beat, ratio);
    return chain ? chain.map(b => valueOf(b).name).join(' + ') : '?';
}

/** Triolen-Feeling Achtel-Shuffle (alphaTab: TripletFeel.Triplet8th); ein anderes gibt es im Gitarrenbuch nicht. */
const SHUFFLE = 2;

/**
 * Schreibt Shuffle aus, wie er klingt: Aus zwei Achteln auf einer Zählzeit werden Triolenviertel und Triolenachtel (dieselben
 * Paare, die alphaTab beim Abspielen lang – kurz spielt). Das Shuffle entfällt.
 * @param {Score} score Noten (frisch eingelesen), werden geändert
 * @returns {boolean} ob es Shuffle gab
 */
function straighten(score) {
    const bars = score.masterBars.filter(mb => mb.tripletFeel === SHUFFLE);
    const eighth = WHOLE_TICKS / 8;
    const isEighth = e => !e.beat.graceType && Math.abs(e.end - e.start - eighth) < 1e-6;
    for (const mb of bars) {
        for (const track of score.tracks) for (const staff of track.staves) for (const voice of staff.bars[mb.index].voices) {
            if (voice.isEmpty) continue;
            const entries = timeline(voice);
            entries.forEach((e, i) => {
                const next = entries[i + 1];
                if (!next || !isEighth(e) || !isEighth(next) || Math.abs(e.start % (2 * eighth)) > 1e-6) return;
                [[e.beat, 4], [next.beat, 8]].forEach(([beat, duration]) => {
                    beat.duration = duration;
                    beat.dots = 0;
                    beat.tupletNumerator = 3;
                    beat.tupletDenominator = 2;
                });
            });
        }
        mb.tripletFeel = 0;
    }
    return bars.length > 0;
}

/**
 * Ob eine Änderung das Shuffle ausschreiben muss: Es gibt es nur für Achtel, mit anderen Notenwerten klänge es anders; und
 * alphaTab swingt Paare ab dem Taktanfang, die Takte müssen also ganze Viertel lang sein, wenn sie anders geteilt werden.
 * @param {Score} score Noten vorher
 * @param {Retime} plan Änderung
 * @returns {boolean}
 */
function dropsShuffle(score, plan) {
    if (!sameRatio(plan.notes, [1, 1])) return true;
    if (sameRatio(plan.bars, [1, 1])) return false;
    const quarter = WHOLE_TICKS / 4;
    return score.masterBars.some(mb => {
        const length = mb.timeSignatureNumerator * WHOLE_TICKS / mb.timeSignatureDenominator;
        return length % quarter > 1e-6 || times(length, [plan.bars[1], plan.bars[0]]) % quarter > 1e-6;
    });
}

/**
 * Noten, wie sie klingen: mit ausgeschriebenem Shuffle (straighten()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten (bleiben, wie sie sind)
 * @returns {Score} ohne Shuffle score selbst, sonst eine Kopie
 */
function sounding(alphaTab, score) {
    if (!score.masterBars.some(mb => mb.tripletFeel === SHUFFLE)) return score;
    const copy = parseScore(alphaTab, writeScore(alphaTab, score));
    straighten(copy);
    return parseScore(alphaTab, writeScore(alphaTab, copy));
}

/**
 * Hinweis zum Shuffle, wenn sich die Notenwerte ändern (straighten()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Ratio} notes Faktor der Notenwerte
 * @returns {string}
 */
function shuffleHint(alphaTab, notes) {
    return `Shuffle entfällt, es klingt gleich: Aus zwei Achteln (lang – kurz) werden ${
        scaledValueName(alphaTab, 4, notes, true)} und ${scaledValueName(alphaTab, 8, notes, true)}.`;
}

/**
 * Takte als Text, z. B. "Takt 3, 7 und 4 weitere".
 * @param {Iterable<number>} indexes Indizes der Takte
 * @returns {string}
 */
function barList(indexes) {
    const list = [...new Set(indexes)].sort((a, b) => a - b).map(i => i + 1);
    const shown = list.slice(0, 5).join(', ');
    return `Takt ${shown}${list.length > 5 ? ` und ${list.length - 5} weitere` : ''}`;
}

/**
 * Abschnitt eines alten Takts in einem neuen: Ticks (umgerechnet) von from bis to; to Infinity: bis zum Ende.
 * @typedef {{bar: number, from: number, to: number, length: number}} Segment
 */

/**
 * Ein neuer Takt aus Abschnitten alter Takte.
 * @typedef {{segments: Segment[], ts: ?TimeSig, pad: number, anacrusis: boolean}} NewBar
 */

/**
 * Teilt die Takte neu ein: zusammenfassen, teilen oder lassen. Ein Auftakt bleibt für sich (beim Teilen wird von
 * hinten geteilt, der Rest vorne bleibt Auftakt).
 * @param {{ts: TimeSig, full: number, len: number, anacrusis: boolean}[]} info alte Takte (Längen in Ticks, vor
 *   der Umrechnung)
 * @param {Retime} plan Änderung
 * @param {string[]} problems Liste für Probleme
 * @param {string[]} warnings Liste für Hinweise
 * @returns {NewBar[]}
 */
function layoutBars(info, plan, problems, warnings) {
    const ratio = lengthRatio(plan);

    /** @type {NewBar[]} */
    const out = [];
    const bad = new Set();

    /** Alte Takte, aus denen eine ungebräuchliche Taktart würde: Taktart → Takte. @type {Map<string, Set<number>>} */
    const uncommon = new Map();
    const tsOf = i => {
        const ts = newTimeSignature(info[i].ts, ratio, plan.denFactor);
        if (!ts) bad.add(i);
        else if (tsRank(ts) < 0) {
            const key = `${ts.num}/${ts.den}`;
            if (!uncommon.has(key)) uncommon.set(key, new Set());
            uncommon.get(key).add(i);
        }
        return ts ?? info[i].ts;
    };
    const tsTicks = ts => WHOLE_TICKS * ts.num / ts.den;
    const scaled = ticks => times(ticks, plan.notes);
    const [grow, shrink] = plan.bars;
    if (shrink > 1) {
        let i = 0;
        if (info[0]?.anacrusis) {
            out.push({
                segments: [{bar: 0, from: 0, to: Infinity, length: scaled(info[0].len)}], ts: null, pad: 0,
                anacrusis: true
            });
            i = 1;
        }
        const mixed = [];
        for (; i < info.length; i += shrink) {
            const group = info.slice(i, i + shrink).map((_, k) => i + k);
            const key = j => `${info[j].ts.num}/${info[j].ts.den}`;
            if (group.some(j => key(j) !== key(i))) mixed.push(i);
            const ts = tsOf(i);
            const segments = group.map(j => ({bar: j, from: 0, to: Infinity, length: scaled(info[j].full)}));
            const pad = tsTicks(ts) - segments.reduce((sum, s) => sum + s.length, 0);
            if (pad > 0) warnings.push(`Der letzte Takt wird mit Pausen aufgefüllt: ${barList(group)} ${group.length > 1
                ? 'ergeben' : 'ergibt'} keinen ganzen Takt.`);
            out.push({segments, ts, pad: Math.max(0, pad), anacrusis: false});
        }
        if (mixed.length) problems.push(`${barList(mixed)}: Takte mit verschiedenen Taktarten lassen sich nicht `
            + 'zusammenfassen.');
        if (out[0]?.anacrusis) out[0].ts = out[1]?.ts ?? tsOf(0);
    } else {
        const uneven = [];
        for (const [i, bar] of info.entries()) {
            const ts = tsOf(i);
            const part = scaled(bar.full) / grow;
            if (grow > 1 && !bad.has(i) && Math.abs(part - tsTicks(ts)) > 1e-6) uneven.push(i);
            const end = scaled(bar.anacrusis ? bar.len : bar.full);
            const starts = [];
            for (let s = end; s > 1e-6; s -= part) starts.unshift(Math.max(0, s - part));
            starts.forEach((from, k) => {
                const to = k === starts.length - 1 ? Infinity : starts[k + 1];
                const length = (to === Infinity ? end : to) - from;
                out.push({
                    segments: [{bar: i, from, to, length}], ts, pad: 0,
                    anacrusis: bar.anacrusis && k === 0 && length < part - 1e-6
                });
            });
        }
        if (uneven.length) problems.push(`${barList(uneven)}: Der Takt lässt sich nicht gleichmäßig teilen.`);
    }
    if (bad.size) problems.push(`${barList(bad)}: Zu dieser Taktlänge passt keine Taktart.`);
    for (const [key, bars] of uncommon) problems.push(`${barList(bars)}: ${key} ist keine gebräuchliche Taktart.`);
    return out;
}

/**
 * Schneidet die Schläge einer Stimme an Stellen im Takt; ein Schlag über einer Stelle wird zur Kette angebundener
 * Schläge (tieChain()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {{beat: Beat, start: number, end: number}[]} entries Schläge (timeline())
 * @param {number[]} cuts Stellen in Ticks, aufsteigend
 * @returns {?{beat: Beat, start: number, end: number}[]} null, wenn ein Schlag sich nicht teilen lässt (Triolennote)
 */
function cutEntries(alphaTab, entries, cuts) {
    const out = [];
    for (const entry of entries) {
        const inside = cuts.filter(c => c > entry.start + 1e-6 && c < entry.end - 1e-6);
        if (!inside.length) {
            out.push(entry);
            continue;
        }
        if (entry.beat.hasTuplet || entry.beat.graceType) return null;
        const bounds = [entry.start, ...inside, entry.end];
        const parts = [];
        for (let k = 1; k < bounds.length; k++) {
            const piece = splitTicks(bounds[k] - bounds[k - 1]);
            if (!piece) return null;
            parts.push(...piece);
        }
        let start = entry.start;
        for (const beat of tieChain(alphaTab, entry.beat, parts)) {
            const end = start + beatTicks(beat);
            out.push({beat, start, end});
            start = end;
        }
    }
    return out;
}

/**
 * Pausen über eine Länge, wenn nötig als Triolennoten (z. B. 2/3 Ganze nach dem Dritteln).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {number} ticks Länge
 * @returns {?Beat[]} null, wenn die Länge keine Notenwerte ergibt
 */
function restBeats(alphaTab, ticks) {
    const plain = splitTicks(Math.round(ticks));
    const triplet = plain ? null : splitTicks(Math.round(ticks * 3 / 2));
    return (plain ?? triplet)?.map(({duration, dots}) => {
        const beat = new alphaTab.model.Beat();
        beat.duration = duration;
        beat.dots = dots;
        if (triplet) {
            beat.tupletNumerator = 3;
            beat.tupletDenominator = 2;
        }
        return beat;
    }) ?? null;
}

/**
 * Angaben der Takte vor der Umrechnung (Längen in Ticks, Abschnitte, Wiederholungen, Sync-Punkte …).
 * @param {Score} score Noten (frisch eingelesen)
 * @returns {Object[]}
 */
function barInfo(score) {
    return score.masterBars.map(mb => ({
        ts: {num: mb.timeSignatureNumerator, den: mb.timeSignatureDenominator},
        full: mb.calculateDuration(false),
        len: mb.calculateDuration(),
        anacrusis: mb.isAnacrusis,
        section: mb.section,
        repeatStart: mb.isRepeatStart,
        repeatCount: mb.repeatCount,
        endings: mb.alternateEndings,
        // Veraltet, aber alphaTab zeichnet den Doppelstrich weiterhin aus MasterBar.isDoubleBar.
        // noinspection JSDeprecatedSymbols
        doubleBar: mb.isDoubleBar,
        directions: mb.directions,
        feel: mb.tripletFeel,
        sync: (mb.syncPoints ?? []).map(p => ({item: p, tick: p.ratioPosition * mb.calculateDuration()})),
        tempo: mb.tempoAutomations.map(a => ({item: a, tick: a.ratioPosition * mb.calculateDuration()})),
        fermata: mb.fermata ? [...mb.fermata.entries()] : [],
    }));
}

/**
 * Was assessVariant() vom Song vorher braucht (einmal je Rhythmus-Spur).
 * @typedef {Object} SongFacts
 * @property {Object[]} info Takte (barInfo())
 * @property {{bar: number, offset: number}[]} chords Akkordwechsel (anderer Akkord als davor): Takt, Stelle darin
 * @property {TimeSig} ts häufigste Taktart
 * @property {number} tempo Tempo am Anfang (BPM)
 * @property {number[][]} strokes Anschläge der Rhythmus-Spur je Takt (Stellen ab Taktanfang)
 * @property {(?number)[]} periods Länge des Patterns ab jedem Takt (patternPeriod()); null: gleichmäßig, ohne
 *   Anschläge oder ohne Wiederholung, auch wenn die Spur keine Akkorde anschlägt (dann gibt es kein Pattern)
 */

/**
 * Länge des Patterns ab einem Takt: der kleinste Abstand (ein Drittel, halber, ganzer, doppelter oder dreifacher
 * Takt), nach dem sich die Anschläge der Rhythmus-Spur wiederholen, geprüft über mindestens einen Takt und zwei
 * Wiederholungen. Gleichmäßige Anschläge (D D D D) passen zu jeder Taktlänge und zählen nicht.
 * @param {number[]} onsets alle Anschläge des Songs (Ticks ab Songanfang, aufsteigend)
 * @param {number} start Anfang des Takts
 * @param {number} length Länge des Takts
 * @param {number} end Ende des Songs
 * @returns {?number} Länge in Ticks; null, wenn keine passt oder das Pattern gleichmäßig ist
 */
function patternPeriod(onsets, start, length, end) {
    const near = (t, list) => list.some(h => Math.abs(h - t) < 1);
    for (const c of [length / 3, length / 2, length, length * 2, length * 3]) {
        const stop = start + Math.max(length, 2 * c);
        if (stop > end + 1e-6) return null;
        const inside = onsets.filter(t => t >= start - 1e-6 && t < stop - 1e-6);
        const first = inside.filter(t => t < start + c - 1e-6);
        if (!first.length) return null;
        const fits = inside.every(t => (t + c >= stop - 1e-6 || near(t + c, inside))
            && (t - c < start - 1e-6 || near(t - c, inside)));
        if (!fits) continue;
        const gaps = first.map((t, i) => (first[i + 1] ?? first[0] + c) - t);
        return gaps.every(g => Math.abs(g - gaps[0]) < 1) ? null : c;
    }
    return null;
}

/**
 * Wie eine Spur anschlägt.
 * @param {Track} track Spur
 * @returns {{count: number, strum: boolean}} Zahl der Anschläge, ob mindestens die Hälfte Akkorde sind (drei Töne oder
 *   mehr)
 */
function strumming(track) {
    const beats = track.staves.flatMap(s => s.bars).flatMap(b => b.voices).flatMap(v => v.beats)
        .filter(b => !b.graceType && b.notes.length);
    return {count: beats.length, strum: beats.filter(b => b.notes.length >= 3).length * 2 >= beats.length};
}

/**
 * Vorgabe für die Rhythmus-Spur: die Spur mit den Akkorden (chordsTrack()), ohne sie die mit den meisten Anschlägen unter
 * denen, in denen mindestens die Hälfte der Schläge Akkorde sind (drei Töne oder mehr), sonst die mit den meisten.
 * @param {Score} score Noten
 * @returns {number} Spur
 */
function rhythmTrack(score) {
    const tracks = score.tracks.filter(t => !t.isPercussion).map(track => ({track, ...strumming(track)}))
        .filter(t => t.count).sort((a, b) => Number(b.strum) - Number(a.strum) || b.count - a.count);
    return (chordsTrack(score) ?? tracks[0]?.track ?? score.tracks[0]).index;
}

/**
 * Sammelt SongFacts.
 * @param {Score} score Noten (frisch eingelesen)
 * @param {number} track Rhythmus-Spur
 * @returns {SongFacts}
 */
function songFacts(score, track) {
    const masterBars = score.masterBars;
    const barAt = tick => masterBars.findLast(mb => mb.start <= tick + 1e-6) ?? masterBars[0];
    const chords = [];
    let last = '';
    for (const e of chordTimeline(score)) {
        if (e.name === last) continue;
        last = e.name;
        const mb = barAt(e.tick);
        chords.push({bar: mb.index, offset: e.tick - mb.start});
    }
    const strokes = masterBars.map(mb => {
        /** @type {Set<number>} */
        const starts = new Set();
        for (const voice of score.tracks[track].staves[0].bars[mb.index].voices) {
            if (voice.isEmpty) continue;
            for (const e of timeline(voice)) {
                if (!e.beat.graceType && e.beat.notes.length) starts.add(Math.round(e.start * 1000) / 1000);
            }
        }
        return [...starts].sort((a, b) => a - b);
    });
    const onsets = masterBars.flatMap(mb => strokes[mb.index].map(t => mb.start + t));
    const final = masterBars.at(-1);
    const end = final ? final.start + final.calculateDuration() : 0;
    const strum = strumming(score.tracks[track]).strum;
    const periods = masterBars.map(mb => !strum || mb.isAnacrusis || !strokes[mb.index].length ? null
        : patternPeriod(onsets, mb.start, mb.calculateDuration(), end));
    return {
        info: barInfo(score), ts: mainTimeSignature(score), tempo: tempoAt(score, 0), chords, strokes, periods,
    };
}

/** Häkchen: So viel Anteil der Takte darf ein Kriterium höchstens verfehlen. */
const GOOD = 0.1;

/** Kreuz: ab mehr als so viel Anteil der Takte, die ein Kriterium verfehlen. */
const BAD = 0.5;

/**
 * Kriterien für ein gutes Metrum, je als Anteil der Takte, die es verfehlen.
 * @typedef {Object} Criteria
 * @property {number} triplets Takte, in denen die Rhythmus-Spur Triolen hat
 * @property {number} sixteenths Takte, in denen die Rhythmus-Spur zwischen den Achteln anschlägt (Takte mit Anschlägen)
 * @property {number} repeats Takte, deren Pattern sich im Takt wiederholt (zwei oder drei gleiche Teile)
 * @property {number} spans Takte, deren Pattern über zwei Takte geht (Takte wechseln sich ab: A B A B)
 * @property {number} bpm Tempo am Anfang
 * @property {number} click Klicks des Metronoms je Klick vorher (1: gleich schnell)
 */

/**
 * Ein Kriterium, wie es der Dialog zeigt.
 * @typedef {Object} Goal
 * @property {string} name Name
 * @property {function(Criteria): number} missed verfehlter Anteil (0 bis 1; für den ganzen Song 0 oder 1)
 * @property {function(Criteria): string} value Wert für den Tooltip
 * @property {function(Criteria): string[]} bad was verfehlt ist, in ganzen Sätzen
 */

/**
 * Anteil als Text, z. B. "95 %".
 * @param {number} part Anteil (0 bis 1)
 * @returns {string}
 */
const percent = part => `${Math.max(1, Math.round(part * 100))} %`;

/**
 * Anteil der Takte, die ein Kriterium erfüllen, für den Tooltip.
 * @param {number} missed verfehlter Anteil (0 bis 1)
 * @returns {string} z. B. "in 99 % der Takte der Rhythmus-Spur"
 */
const fulfilled = missed => `in ${missed > 0 ? Math.min(99, Math.round((1 - missed) * 100)) : 100} % der Takte der `
    + 'Rhythmus-Spur';

/** Tempo, das noch gut zu lesen und zu zählen ist (BPM). */
const TEMPO_RANGE = [40, 240];

/**
 * Ob das Metronom gleich schnell klickt.
 * @param {Criteria} c Kriterien
 * @returns {boolean}
 */
const sameClick = c => Math.abs(c.click - 1) < 1e-6;

/** Die Kriterien in der Reihenfolge der Anzeige. @type {Goal[]} */
const GOALS = [
    {
        name: 'Ohne Triolen', missed: c => c.triplets, value: c => fulfilled(c.triplets),
        bad: c => [`In ${percent(c.triplets)} der Takte stehen Triolen.`],
    },
    {
        name: 'Ohne Sechzehntel', missed: c => c.sixteenths,
        value: c => `${fulfilled(c.sixteenths)} (alle Anschläge auf Achteln)`,
        bad: c => [`In ${percent(c.sixteenths)} der Takte liegen Anschläge zwischen den Achteln (Sechzehntel, `
            + 'punktierte Achtel).'],
    },
    {
        name: 'Pattern passt', missed: c => c.repeats + c.spans,
        value: c => `${fulfilled(c.repeats + c.spans)} (wiederholt sich nicht im Takt und geht nicht über mehrere)`,
        bad: c => [
            ...(c.repeats ? [`In ${percent(c.repeats)} der Takte kommt das Pattern zweimal oder dreimal vor.`] : []),
            ...(c.spans ? [`In ${percent(c.spans)} der Takte verteilt sich das Pattern auf mehrere Takte.`] : []),
        ],
    },
    {
        name: 'Tempo zählbar',
        missed: c => c.bpm >= TEMPO_RANGE[0] && c.bpm <= TEMPO_RANGE[1] ? 0 : 1,
        value: c => `${c.bpm} BPM (gut sind ${TEMPO_RANGE.join(' bis ')} BPM)`,
        bad: c => [`${c.bpm} BPM sind zu ${c.bpm < TEMPO_RANGE[0] ? 'langsam' : 'schnell'}, um gut mitzuzählen `
            + `(gut sind ${TEMPO_RANGE.join(' bis ')} BPM).`],
    },
    {
        name: 'Metronomklick unverändert', missed: c => sameClick(c) ? 0 : 1,
        value: c => sameClick(c) ? 'klickt gleich schnell wie jetzt'
            : `klickt ${c.click > 1 ? 'schneller' : 'langsamer'} als jetzt`,
        bad: c => [`Das Metronom klickt dann ${c.click > 1 ? 'schneller' : 'langsamer'} als jetzt.`],
    },
];

/**
 * Ob ein Kriterium erfüllt ist (Häkchen).
 * @param {Criteria} c Kriterien
 * @param {Goal} goal Kriterium
 * @returns {boolean}
 */
const meets = (c, goal) => goal.missed(c) <= GOOD + 1e-9;

/**
 * Zelle "Kriterien" der Tabelle: je Kriterium (GOALS) Häkchen (höchstens GOOD verfehlt), Kreuz (mehr als BAD) oder
 * Kreis (dazwischen), im Tooltip Name und Wert.
 * @param {Assessment} a Bewertung
 * @returns {string} HTML
 */
function goalsHtml(a) {
    const mark = goal => {
        const [kind, sign] = meets(a.criteria, goal) ? ['ok', '✓'] : goal.missed(a.criteria) > BAD ? ['miss', '✗']
            : ['part', '○'];
        return `<span class="tm-${kind}" title="${escapeHtml(`${goal.name}: ${goal.value(a.criteria)}`)}">${sign}</span>`;
    };
    return `<td class="tm-goals">${a.criteria ? GOALS.map(mark).join('') : ''}</td>`;
}

/**
 * Bewertung einer Variante, ohne umzurechnen (für die Tabelle).
 * @typedef {Object} Assessment
 * @property {number} count neue Taktzahl
 * @property {?string} problem warum sie sich nicht anwenden lässt (kurz); null, wenn es geht
 * @property {number} chordsBefore meiste Akkordwechsel in einem Takt vorher
 * @property {number} chordsAfter meiste Akkordwechsel in einem Takt danach
 * @property {?Criteria} criteria Kriterien für ein gutes Metrum danach; null, wenn sich die Takte nicht einteilen lassen
 */

/**
 * Bewertet eine Variante (Assessment): neue Einteilung der Takte (layoutBars()), Notenwerte (NoteStats),
 * Akkordwechsel je Takt und die Kriterien für ein gutes Metrum (Criteria).
 * @param {SongFacts} facts Song vorher
 * @param {Retime} plan Änderung
 * @param {NoteStats} stats Notenwerte mit dem Faktor der Variante
 * @param {TimeSig} ts häufigste Taktart danach
 * @returns {Assessment}
 */
function assessVariant(facts, plan, stats, ts) {
    const problems = [];
    const layout = layoutBars(facts.info, plan, problems, []);
    const short = text => text.replace(/^Takt [^:]*: /, '');

    /** @type {Assessment} */
    const out = {
        count: layout.length,
        problem: problems.length ? short(problems[0])
            : stats.tooShort ? TOO_SHORT : stats.failed.size ? 'Notenwerte lassen sich so nicht umrechnen.' : null,
        chordsBefore: 0, chordsAfter: 0, criteria: null,
    };
    if (problems.length) return out;
    out.criteria = {
        triplets: stats.tupletBars.size / Math.max(1, facts.info.length), sixteenths: 0, repeats: 0, spans: 0,
        bpm: scaledTempo(facts.tempo, plan.notes), click: clickRate(facts.ts, ts, plan.notes),
    };

    // Wo jeder alte Takt landet (wie in retime()).
    /** @type {{k: number, seg: Segment}[][]} */
    const places = facts.info.map(() => []);
    layout.forEach((nb, k) => {
        for (const seg of nb.segments) places[seg.bar].push({k, seg});
    });
    const locate = (bar, tick) => {
        const scaled = times(tick, plan.notes);
        return (places[bar].findLast(p => p.seg.from <= scaled + 1e-6) ?? places[bar][0]).k;
    };

    // Akkordwechsel: die meisten in einem Takt.
    const perOld = new Map();
    const perNew = new Map();
    for (const {bar, offset} of facts.chords) {
        const k = locate(bar, offset);
        perOld.set(bar, (perOld.get(bar) ?? 0) + 1);
        perNew.set(k, (perNew.get(k) ?? 0) + 1);
    }
    out.chordsBefore = Math.max(0, ...perOld.values());
    out.chordsAfter = Math.max(0, ...perNew.values());

    // Anschläge der Rhythmus-Spur je neuem Takt (ohne Auftakt).
    const bars = layout.filter(nb => !nb.anacrusis).map(nb => {
        const hits = [];
        let start = 0;
        for (const seg of nb.segments) {
            for (const h of facts.strokes[seg.bar]) {
                const scaled = times(h, plan.notes);
                if (scaled >= seg.from - 1e-6 && (seg.to === Infinity || scaled < seg.to - 1e-6)) {
                    hits.push(start + scaled - seg.from);
                }
            }
            start += seg.length;
        }
        return {hits, length: WHOLE_TICKS * nb.ts.num / nb.ts.den};
    });
    const played = bars.filter(b => b.hits.length);
    if (!played.length) return out;
    const share = count => count / played.length;
    const eighth = WHOLE_TICKS / 8;
    const fine = WHOLE_TICKS / 32;
    const onSixteenth = h => Math.abs(h / fine - Math.round(h / fine)) < 1e-6
        && Math.abs(h / eighth - Math.round(h / eighth)) > 1e-6;
    out.criteria.sixteenths = share(played.filter(b => b.hits.some(onSixteenth)).length);

    // Pattern: Der neue Takt ist so lang wie das Pattern (in Ticks vorher). Länger: Es wiederholt sich im Takt;
    // kürzer: Es verteilt sich auf mehrere Takte.
    const withStrokes = facts.info.map((_, i) => i).filter(i => facts.strokes[i].length && !facts.info[i].anacrusis);
    let repeats = 0;
    let spans = 0;
    for (const i of withStrokes) {
        const period = facts.periods[i];
        if (!period) continue;
        const length = facts.info[i].full * plan.bars[1] / plan.bars[0];
        if (length > period + 1) repeats++;
        else if (length < period - 1) spans++;
    }
    out.criteria.repeats = repeats / Math.max(1, withStrokes.length);
    out.criteria.spans = spans / Math.max(1, withStrokes.length);
    return out;
}

/**
 * Rechnet die zeitliche Einteilung um (siehe Kopf der Datei). Bei Problemen ist das Modell danach unbrauchbar: erst
 * an einer Kopie prüfen.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten (frisch eingelesen), werden geändert
 * @param {Retime} plan Änderung
 * @returns {RetimeResult}
 */
export function retime(alphaTab, score, plan) {
    /** @type {string[]} */
    const problems = [];

    /** @type {string[]} */
    const warnings = [];
    const old = score.masterBars.slice();
    const songTempo = score.tempo;
    const swung = dropsShuffle(score, plan) && straighten(score);
    const info = barInfo(score);
    const layout = layoutBars(info, plan, problems, warnings);
    if (problems.length) return {problems, warnings, ties: 0};

    // Notenwerte umrechnen
    let ties = 0;
    const failed = new Set();
    const short = new Set();

    /** Takte je Spur, in denen scaleVoice() ungenau Notiertes gerückt hat. @type {Map<string, Set<number>>} */
    const snapped = new Map();
    const tempoType = alphaTab.model.AutomationType.Tempo;
    for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
        for (const voice of bar.voices) {
            if (voice.isEmpty) continue;
            for (const beat of voice.beats) {
                for (const a of beat.automations) if (a.type === tempoType) a.value = scaledTempo(a.value, plan.tempo);
            }
            const notes = voice.beats.filter(b => b.notes.length).length;
            const scaled = scaleVoice(alphaTab, voice.beats.slice(), plan.notes);
            if (!scaled) {
                (tooShort(voice.beats, plan.notes) ? short : failed).add(bar.index);
                continue;
            }
            ties += scaled.beats.filter(b => b.notes.length).length - notes;
            if (scaled.snapped) {
                if (!snapped.has(track.name)) snapped.set(track.name, new Set());
                snapped.get(track.name).add(bar.index);
            }
            voice.beats.splice(0, voice.beats.length, ...scaled.beats);
        }
    }
    if (short.size) problems.push(`${barList(short)}: ${TOO_SHORT}`);
    if (failed.size) problems.push(`${barList(failed)}: Notenwerte lassen sich so nicht umrechnen (Triolennoten, die `
        + 'angebunden werden müssten).');
    for (const [name, bars] of snapped) {
        warnings.push(`In der Spur „${name}“ sind einige Noten wahrscheinlich ungenau notiert (${barList(bars)}). Sie `
            + 'werden beim Umschreiben ein kleines Stück verschoben (höchstens eine Zweiunddreißigstel), damit sie sich '
            + 'in den neuen Notenwerten schreiben lassen.');
    }

    // Wo jeder alte Takt landet: neuer Takt, Abschnitt und Abstand vom Anfang des neuen Takts.

    /** @type {{k: number, seg: Segment, offset: number}[][]} */
    const places = info.map(() => []);
    layout.forEach((nb, k) => {
        let offset = 0;
        for (const seg of nb.segments) {
            places[seg.bar].push({k, seg, offset});
            offset += seg.length;
        }
    });

    /**
     * Neuer Takt und Stelle darin zu einer Stelle in einem alten Takt.
     * @param {number} i alter Takt
     * @param {number} tick Stelle (umgerechnet)
     * @returns {{k: number, offset: number, last: boolean}}
     */
    const locate = (i, tick) => {
        const place = places[i].findLast(p => p.seg.from <= tick + 1e-6) ?? places[i][0];
        const nb = layout[place.k];
        return {
            k: place.k, offset: place.offset + tick - place.seg.from,
            last: place.seg === nb.segments.at(-1) && place.seg.to === Infinity && !nb.pad
        };
    };
    const lengthOf = nb => nb.anacrusis ? nb.segments.reduce((sum, s) => sum + s.length, 0)
        : WHOLE_TICKS * nb.ts.num / nb.ts.den;

    // Neue Takte (MasterBar): der erste Abschnitt ab dem Anfang eines alten Takts übernimmt dessen Objekt (daran hängen
    // die Tab-Stellen des Leadsheets).
    const used = new Set();
    const reuse = layout.map(nb => {
        const s = nb.segments[0];
        const take = s.from === 0 && !used.has(s.bar);
        if (take) used.add(s.bar);
        return take;
    });
    const shuffle = swung ? shuffleHint(alphaTab, plan.notes) : '';
    const masterBars = layout.map((nb, k) => {
        const src = info[nb.segments[0].bar];
        const mb = reuse[k] ? old[nb.segments[0].bar] : new alphaTab.model.MasterBar();
        if (!reuse[k]) {
            mb.score = score;
            mb.isFreeTime = old[nb.segments[0].bar].isFreeTime;
        }
        mb.timeSignatureNumerator = nb.ts.num;
        mb.timeSignatureDenominator = nb.ts.den;
        mb.timeSignatureCommon = false;
        mb.isAnacrusis = nb.anacrusis;
        mb.tripletFeel = src.feel;
        mb.section = null;
        mb.isRepeatStart = false;
        mb.repeatCount = 0;
        mb.alternateEndings = 0;
        // Veraltet, aber alphaTab zeichnet den Doppelstrich weiterhin aus MasterBar.isDoubleBar.
        // noinspection JSDeprecatedSymbols
        mb.isDoubleBar = false;
        mb.directions = null;
        mb.fermata = null;
        mb.tempoAutomations = [];
        mb.syncPoints = undefined;
        return mb;
    });
    const moved = [];
    const notAtStart = [];
    const notAtEnd = [];
    info.forEach((bar, i) => {
        const start = locate(i, 0);
        const mb = masterBars[start.k];
        const atStart = start.offset < 1e-6;
        if (bar.section) {
            if (atStart || !mb.section) mb.section = bar.section;
            else problems.push(`Takt ${i + 1}: Abschnitt „${bar.section.text}“ landet in einem Takt mit einem `
                + 'anderen.');
            if (!atStart) moved.push(`„${bar.section.text}“`);
        }
        if (bar.repeatStart || bar.endings) {
            if (atStart) {
                mb.isRepeatStart ||= bar.repeatStart;
                mb.alternateEndings ||= bar.endings;
            } else notAtStart.push(i);
        }
        if (bar.directions) mb.directions = bar.directions;
        const end = locate(i, Infinity);
        if (bar.repeatCount) {
            if (end.last) masterBars[end.k].repeatCount = bar.repeatCount;
            else notAtEnd.push(i);
        }
        // Veraltet, aber alphaTab zeichnet den Doppelstrich weiterhin aus MasterBar.isDoubleBar.
        // noinspection JSDeprecatedSymbols
        if (bar.doubleBar && end.last) masterBars[end.k].isDoubleBar = true;
        for (const {item, tick} of bar.sync) {
            const at = locate(i, times(tick, plan.notes));
            item.ratioPosition = at.offset / lengthOf(layout[at.k]);
            masterBars[at.k].addSyncPoint(item);
        }
        for (const {item, tick} of bar.tempo) {
            const at = locate(i, times(tick, plan.notes));
            item.ratioPosition = at.offset / lengthOf(layout[at.k]);
            item.value = scaledTempo(item.value, plan.tempo);
            masterBars[at.k].tempoAutomations.push(item);
        }
        for (const [offset, fermata] of bar.fermata) {
            const at = locate(i, times(offset, plan.notes));
            masterBars[at.k].addFermata(at.offset, fermata);
        }
    });
    if (moved.length) {
        warnings.push(`Abschnitt ${moved.join(', ')} beginnt jetzt am Anfang des zusammengefassten Takts.`);
    }
    if (notAtStart.length) problems.push(`${barList(notAtStart)}: Wiederholung beginnt mitten in einem Takt.`);
    if (notAtEnd.length) problems.push(`${barList(notAtEnd)}: Wiederholung endet mitten in einem Takt.`);

    // Takte der Spuren: Schläge an den Grenzen schneiden, in die neuen Takte verteilen.
    const {BarLineStyle, SimileMark} = alphaTab.model;
    const cutFailed = new Set();
    const overfull = new Set();
    const unfilled = new Set();

    /**
     * Pausen über eine Länge; geht das nicht, ein Problem am alten Takt.
     * @param {number} ticks Länge
     * @param {number} i alter Takt
     * @returns {Beat[]}
     */
    const rests = (ticks, i) => {
        const beats = restBeats(alphaTab, ticks);
        if (!beats) unfilled.add(i);
        return beats ?? [];
    };
    for (const track of score.tracks) for (const staff of track.staves) {
        const oldBars = staff.bars.slice();
        const pieces = oldBars.map((bar, i) => {
            const cuts = places[i].map(p => p.seg.from).filter(c => c > 0);
            return bar.voices.map(voice => {
                if (voice.isEmpty) return null;
                const cut = cutEntries(alphaTab, timeline(voice), cuts);
                if (!cut) cutFailed.add(i);
                return cut ?? timeline(voice);
            });
        });
        const bars = layout.map((nb, k) => {
            const first = nb.segments[0];
            const src = oldBars[first.bar];
            const lastSeg = nb.segments.at(-1);
            const bar = reuse[k] ? src : new alphaTab.model.Bar();
            if (!reuse[k]) {
                bar.staff = staff;
                bar.clef = src.clef;
                bar.clefOttava = src.clefOttava;
                bar.keySignature = src.keySignature;
                bar.keySignatureType = src.keySignatureType;
            }
            bar.barLineLeft = first.from === 0 ? src.barLineLeft : BarLineStyle.Automatic;
            bar.barLineRight = lastSeg.to === Infinity && !nb.pad ? oldBars[lastSeg.bar].barLineRight
                : BarLineStyle.Automatic;
            if (nb.segments.length > 1 || first.from > 0 || lastSeg.to !== Infinity) {
                bar.simileMark = SimileMark.None;
                bar.sustainPedals = [];
            }
            const voiceCount = Math.max(...nb.segments.map(s => pieces[s.bar].length));

            /** @type {Beat[][]} */
            const voices = [];
            for (let v = 0; v < voiceCount; v++) {
                const parts = nb.segments.map(s => pieces[s.bar][v] ?? null);
                if (parts.every(p => !p)) {
                    voices.push(null);
                    continue;
                }

                /** @type {Beat[]} */
                const beats = [];
                nb.segments.forEach((s, n) => {
                    // Stimme, die in diesem alten Takt leer ist, zwischen anderen mit Inhalt: Pausen.
                    if (!parts[n]) {
                        beats.push(...rests(s.length, s.bar));
                        return;
                    }
                    const own = parts[n].filter(e => e.start >= s.from - 1e-6
                        && (s.to === Infinity || e.start < s.to - 1e-6));
                    beats.push(...own.map(e => e.beat));
                    const filled = own.length ? own.at(-1).end - s.from : 0;
                    const following = n < nb.segments.length - 1 || nb.pad > 0;
                    if (!following) return;
                    if (filled > s.length + 1e-6) overfull.add(s.bar);
                    else if (filled < s.length - 1e-6) beats.push(...rests(s.length - filled, s.bar));
                });
                if (nb.pad) beats.push(...rests(nb.pad, lastSeg.bar));
                voices.push(beats);
            }
            bar.voices = [];
            voices.forEach((beats, v) => {
                if (!beats && v > 0) return;
                const voice = new alphaTab.model.Voice();
                bar.addVoice(voice);
                if (!beats) {
                    const empty = new alphaTab.model.Beat();
                    empty.duration = alphaTab.model.Duration.Whole;
                    empty.isEmpty = true;
                    voice.addBeat(empty);
                } else {
                    for (const beat of beats) voice.addBeat(beat);
                }
            });
            return bar;
        });
        staff.bars.splice(0, staff.bars.length, ...bars);
    }
    if (cutFailed.size) problems.push(`${barList(cutFailed)}: Eine Triolennote liegt über der neuen Taktgrenze.`);
    if (overfull.size) problems.push(`${barList(overfull)}: Der Takt ist zu voll und lässt sich nicht anhängen.`);
    if (unfilled.size) problems.push(`${barList(unfilled)}: Die Lücke lässt sich nicht mit Pausen füllen.`);
    if (problems.length) return {problems, warnings, ties, shuffle};

    score.masterBars.splice(0, score.masterBars.length, ...masterBars);
    relinkBars(score);
    // Neue Takte gelten bis finish() als leer, und der Exporter ließe sie aus. Nur das ganze Stück verkettet die
    // Schläge über die Taktgrenzen (sonst finden angebundene Noten ihren Anfang nicht).
    score.finish(new alphaTab.Settings());
    // Ohne Tempoangabe am Anfang gilt das Standardtempo: umgerechnet als Angabe setzen.
    const first = masterBars[0];
    if (!sameRatio(plan.tempo, [1, 1]) && !first.tempoAutomations.some(a => a.ratioPosition === 0)) {
        first.tempoAutomations.unshift(alphaTab.model.Automation.buildTempoAutomation(false, 0,
            scaledTempo(songTempo, plan.tempo), 2));
    }
    return {problems, warnings, ties, shuffle};
}

/**
 * Notenwert eines Schlags als Schlüssel und Anzeige.
 * @param {Beat} beat Schlag
 * @returns {{key: string, ticks: number, html: string, name: string}}
 */
function valueOf(beat) {
    const tuplet = beat.hasTuplet ? `${beat.tupletNumerator}:${beat.tupletDenominator}` : '';
    const dots = beat.dots;
    const value = VALUE_NAMES[beat.duration] ?? `1/${beat.duration}`;
    const name = ['', 'punktierte ', 'doppelt punktierte '][dots] + (tuplet === '3:2' ? tripletName(value) : value)
        + (tuplet && tuplet !== '3:2' ? ` (${tuplet})` : '');
    const sign = VALUE_GLYPHS[beat.duration];
    const html = (sign ? glyph(sign + GLYPHS.dot.repeat(dots)) : escapeHtml(`1/${beat.duration}`))
        + (tuplet ? `<sup>${tuplet === '3:2' ? '3' : escapeHtml(tuplet)}</sup>` : '');
    return {key: `${beat.duration}.${dots}.${tuplet}`, ticks: beatTicks(beat), html, name};
}

/**
 * Notenwerte, die in einer Spur vorkommen (Noten und Pausen, ohne Grace Notes), längste zuerst.
 * @param {?Track} [track] Spur
 * @returns {{key: string, ticks: number, html: string, name: string}[]}
 */
function trackValues(track) {
    /** @type {Map<string, {key: string, ticks: number, html: string, name: string}>} */
    const found = new Map();
    for (const staff of track?.staves ?? []) for (const bar of staff.bars) {
        for (const voice of bar.voices) {
            if (voice.isEmpty) continue;
            for (const beat of voice.beats) {
                if (beat.graceType || beat.isEmpty) continue;
                const value = valueOf(beat);
                if (!found.has(value.key)) found.set(value.key, value);
            }
        }
    }
    return [...found.values()].sort((a, b) => b.ticks - a.ticks);
}

/**
 * Wozu die Notenwerte einer Spur werden (planVoice(), ohne angebundene): je Wert der häufigste danach.
 * @param {?Track} track Spur vorher
 * @param {?Track} straight dieselbe Spur mit ausgeschriebenem Shuffle (straighten())
 * @param {Ratio} notes Faktor der Notenwerte
 * @param {Set<string>} known Werte, die es danach gibt (Schlüssel wie valueOf())
 * @returns {Map<string, string>} Schlüssel vorher → Schlüssel danach
 */
function valueChanges(track, straight, notes, known) {
    /** @type {Map<string, Map<string, number>>} */
    const counts = new Map();
    for (const [s, staff] of (track?.staves ?? []).entries()) for (const [k, bar] of staff.bars.entries()) {
        for (const [v, voice] of bar.voices.entries()) {
            const sounding = straight.staves[s].bars[k].voices[v].beats;
            const plan = voice.isEmpty ? null : planVoice(sounding, notes);
            if (!plan) continue;
            for (const [i, beat] of voice.beats.entries()) {
                if (beat.graceType || beat.isEmpty) continue;
                const fit = fitValue(sounding[i], plan.lengths[i]);
                const key = fit.parts ? '' : `${fit.duration}.${fit.dots}.${fit.tuplet ? fit.tuplet.join(':') : ''}`;
                if (!known.has(key)) continue;
                const from = valueOf(beat).key;
                if (!counts.has(from)) counts.set(from, new Map());
                counts.get(from).set(key, (counts.get(from).get(key) ?? 0) + 1);
            }
        }
    }
    return new Map([...counts].map(([from, to]) => [from, [...to].sort((a, b) => b[1] - a[1])[0][0]]));
}

/**
 * Notenwerte der Rhythmus-Spur jetzt und danach als Zellen einer Tabelle: Unter jedem Wert steht, was daraus wird
 * (valueChanges(); bei 4/4 → 6/8 unter dem Triolenachtel die Achtel). Werte danach, die aus keinem ganz hervorgehen
 * (angebundene Teile), stehen in einer eigenen Spalte.
 * @param {?Track} before Spur vorher
 * @param {?Track} straight dieselbe Spur mit ausgeschriebenem Shuffle (bleibt das Shuffle, before)
 * @param {?Track} after Spur danach; null: keine
 * @param {Ratio} notes Faktor der Notenwerte
 * @returns {{count: number, rows: string[]}} Zahl der Spalten, Zellen (HTML) für "Jetzt" und "Danach"
 */
function valueColumns(before, straight, after, notes) {
    const fresh = new Map(trackValues(after).map(v => [v.key, v]));
    const changes = after ? valueChanges(before, straight, notes, new Set(fresh.keys())) : new Map();
    const columns = trackValues(before).map(old => ({ticks: old.ticks, old, now: fresh.get(changes.get(old.key))}));
    for (const now of fresh.values()) {
        if (!columns.some(c => c.now === now)) columns.push({ticks: now.ticks * notes[1] / notes[0], old: undefined, now});
    }
    columns.sort((a, b) => b.ticks - a.ticks);
    const cell = value => `<td class="tm-value">${value ? `<span title="${escapeHtml(value.name)}">${value.html}</span>`
        : ''}</td>`;
    return {count: columns.length, rows: [columns.map(c => cell(c.old)).join(''), columns.map(c => cell(c.now)).join('')]};
}

/**
 * Taktarten nach Häufigkeit (ohne Auftakt), die häufigste zuerst.
 * @param {Score} score Noten
 * @returns {TimeSig[]}
 */
function timeSignatures(score) {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const mb of score.masterBars) {
        if (mb.isAnacrusis) continue;
        const key = `${mb.timeSignatureNumerator}/${mb.timeSignatureDenominator}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const keys = [...counts].sort((a, b) => b[1] - a[1]).map(([key]) => key);
    return (keys.length ? keys : ['4/4']).map(key => {
        const [num, den] = key.split('/').map(Number);
        return {num, den};
    });
}

/**
 * Häufigste Taktart (ohne Auftakt).
 * @param {Score} score Noten
 * @returns {TimeSig}
 */
function mainTimeSignature(score) {
    return timeSignatures(score)[0];
}

/**
 * Stück des Songs für die Vorschau, das vorher und nachher an einer Taktgrenze beginnt und endet: ein alter Takt mit
 * den Takten, in die er geteilt wird, bzw. die alten Takte, die zu einem zusammengefasst werden. Stellen in Ticks der
 * Noten vorher.
 * @typedef {{from: number, to: number, old: number[], fresh: number[]}} PreviewUnit
 */

/**
 * Teilt den Song in Stücke für die Vorschau (PreviewUnit).
 * @param {Score} before Noten vorher
 * @param {Score} after Noten nachher
 * @param {Ratio} notes Faktor der Notenwerte (rechnet die Ticks nachher auf vorher zurück)
 * @returns {PreviewUnit[]}
 */
function previewUnits(before, after, notes) {
    const toOld = t => t * notes[1] / notes[0];
    const near = (a, b) => Math.abs(a - b) < 1;
    const freshStarts = after.masterBars.map(mb => toOld(mb.start));
    const last = before.masterBars.at(-1);
    const bounds = before.masterBars.map(mb => mb.start).filter(s => freshStarts.some(n => near(n, s)));
    bounds.push(last.start + last.calculateDuration());
    const inside = (t, from, to) => t > from - 0.5 && t < to - 0.5;
    return bounds.slice(0, -1).map((from, k) => {
        const to = bounds[k + 1];
        return {
            from, to,
            old: before.masterBars.filter(mb => inside(mb.start, from, to)).map(mb => mb.index),
            fresh: after.masterBars.filter((mb, j) => inside(freshStarts[j], from, to)).map(mb => mb.index),
        };
    });
}

/**
 * Pattern je Takt einer Spur (analyzeRhythm(); Takte ohne Anschlag haben ein leeres, Takte mit Triolen ein beatPattern()).
 * @param {Score} score Noten
 * @param {number} track Spur
 * @returns {Map<number, import('../lib/patterns.js').Pattern>}
 */
function barPatterns(score, track) {
    const bars = score.tracks[track].staves[0].bars;
    return new Map(analyzeRhythm(score, track).flatMap(row => [...row.bars].map(i =>
        [i, deriveBar(bars[i], 'strumming') ? row.pattern : beatPattern(bars[i]) ?? row.pattern])));
}

/**
 * Ein Rhythmus der Vorschau: Stücke des Songs mit denselben Anschlagstellen (Richtung, Betonung und Akkorde zählen
 * nicht).
 * @typedef {Object} UnitGroup
 * @property {PreviewUnit} unit Stück, das gezeigt wird (eins mit allen Anschlagstellen)
 * @property {PreviewUnit[]} units alle Stücke
 * @property {Set<number>} hits Anschlagstellen (Ticks vorher ab Anfang des Stücks)
 * @property {string} shape Taktarten und Längen der Takte (nur bei gleicher Form vergleichbar)
 * @property {number} bars Zahl der Takte vorher
 */

/**
 * Fasst die Stücke zu Rhythmen zusammen: Gleiche Anschlagstellen sind ein Rhythmus. Fehlen einem Rhythmus gegenüber
 * einem anderen nur Anschläge (alle seine Stellen hat auch der andere), zählt er zum häufigsten solchen, wenn der nicht
 * seltener ist. Stücke ohne Anschlag fallen weg.
 * @param {PreviewUnit[]} units Stücke (previewUnits())
 * @param {Score} score Noten vorher
 * @param {Map<number, import('../lib/patterns.js').Pattern>} patterns Pattern je Takt vorher (barPatterns())
 * @returns {UnitGroup[]} häufigste zuerst
 */
function groupUnits(units, score, patterns) {
    /** @type {Map<string, UnitGroup>} */
    const groups = new Map();
    for (const unit of units) {
        /** @type {Set<number>} */
        const hits = new Set();
        const shape = [];
        for (const i of unit.old) {
            const mb = score.masterBars[i];
            const pattern = patterns.get(i);
            const length = Math.round(mb.calculateDuration());
            shape.push(`${mb.timeSignatureNumerator}/${mb.timeSignatureDenominator}:${length}`);
            if (!pattern) continue;
            const slot = WHOLE_TICKS / pattern.grid;
            [...pattern.strokes].forEach((t, k) => {
                if (t !== '.') hits.add(Math.round(mb.start - unit.from + k * slot));
            });
        }
        if (!hits.size) continue;
        const form = `${shape.join(' ')}|${unit.fresh.length}`;
        const key = `${form}|${[...hits].sort((a, b) => a - b).join(',')}`;
        const group = groups.get(key) ?? {unit, units: [], hits, shape: form, bars: 0};
        group.units.push(unit);
        group.bars += unit.old.length;
        groups.set(key, group);
    }

    /** @type {UnitGroup[]} */
    const kept = [];
    const bySize = [...groups.values()].sort((a, b) => b.hits.size - a.hits.size || b.units.length - a.units.length);
    for (const group of bySize) {
        const target = kept.filter(k => k.shape === group.shape && k.units.length >= group.units.length
            && [...group.hits].every(h => k.hits.has(h)))
            .sort((a, b) => b.units.length - a.units.length)[0];
        if (target) {
            target.units.push(...group.units);
            target.bars += group.bars;
        } else {
            kept.push(group);
        }
    }
    return kept.sort((a, b) => b.units.length - a.units.length || a.unit.from - b.unit.from);
}

/**
 * Akkorde über einem Rhythmus: am Anfang und an jeder Stelle, an der in einem seiner Stücke ein Akkord wechselt, der
 * Akkord vom ersten Vorkommen dort (am Anfang der dort klingende). Es können mehr Wechsel sein als in einem Takt.
 * @param {UnitGroup} group Rhythmus
 * @param {{tick: number, name: string}[]} events Akkordwechsel (chordTimeline() der Noten vorher)
 * @returns {{offset: number, name: string}[]} Stelle in Ticks vorher ab Anfang des Stücks
 */
function groupChords(group, events) {
    const units = [...group.units].sort((a, b) => a.from - b.from);

    /** @type {Map<number, string>} */
    const chords = new Map();
    for (const unit of units) {
        const sounding = events.findLast(e => e.tick <= unit.from + 0.5);
        if (sounding && !chords.has(0)) chords.set(0, sounding.name);
        for (const e of events) {
            const offset = Math.round(e.tick - unit.from);
            if (e.tick > unit.from + 0.5 && e.tick < unit.to - 0.5 && !chords.has(offset)) chords.set(offset, e.name);
        }
    }
    return [...chords].map(([offset, name]) => ({offset, name}));
}

/**
 * Ein Takt in einer Zeile der Vorschau.
 * @typedef {Object} LaneBar
 * @property {import('../lib/patterns.js').Pattern} pattern Pattern (ohne Anschlag ein leeres) mit dem Betonungsmuster
 *   der Taktart (meter)
 * @property {TimeSig} ts Taktart (Klicks des Metronoms)
 * @property {number} factor Ticks vorher je eigenem Tick (1 bzw. Kehrwert des Faktors der Notenwerte)
 * @property {number} length Länge in Ticks vorher
 * @property {number} slot Länge eines Rasterplatzes in Ticks vorher
 */

/**
 * Takt für eine Zeile der Vorschau.
 * @param {import('../../../types/alphatab').model.MasterBar} mb Takt
 * @param {?import('../lib/patterns.js').Pattern} pattern Pattern des Takts; null: keins
 * @param {number} factor Ticks vorher je eigenem Tick
 * @param {boolean} threes 6/4 als 3/4 + 3/4 betonen
 * @returns {LaneBar}
 */
function laneBar(mb, pattern, factor, threes) {
    const ts = {num: mb.timeSignatureNumerator, den: mb.timeSignatureDenominator};
    const name = `${ts.num}/${ts.den}`;
    const grid = pattern?.grid ?? Math.max(8, ts.den);
    const slots = slotCount(name, grid) ?? ts.num;
    return {
        pattern: {
            ...pattern ?? {technique: 'strumming', timeSignature: name, grid, strokes: '.'.repeat(slots)},
            meter: meterAccents(name, threes),
        },
        ts, factor, length: mb.calculateDuration() * factor, slot: WHOLE_TICKS / grid * factor,
    };
}

/**
 * Verteilt die Akkorde über einem Rhythmus auf so viele Zeilen, dass sich die Namen nicht überdecken.
 * @param {{offset: number, name: string}[]} chords Akkorde mit Stelle (Ticks vorher ab Anfang des Stücks)
 * @param {number} scale Pixel je Tick vorher
 * @returns {{offset: number, name: string}[][]} Zeilen von oben nach unten
 */
function chordLines(chords, scale) {
    /** @type {{offset: number, name: string}[][]} */
    const lines = [];
    const end = c => c.offset * scale + c.name.length * CHORD_CHAR_WIDTH + 6;
    for (const chord of [...chords].sort((a, b) => a.offset - b.offset)) {
        const line = lines.find(l => end(l.at(-1)) <= chord.offset * scale);
        if (line) line.push(chord);
        else lines.push([chord]);
    }
    return lines;
}

/**
 * Zeile "Jetzt" bzw. "Danach" eines Rhythmus: je Takt das Raster des Patterns (patternGridHtml()) mit den Akkorden. Die
 * Takte sind so breit wie ihre Dauer, die Zeichen stehen am Anfang ihres Rasterplatzes (mittig auf der Breite base), so
 * steht gleichzeitig Gespieltes untereinander.
 * @param {string} label "Jetzt" oder "Danach"
 * @param {LaneBar[]} bars Takte
 * @param {{offset: number, name: string}[][]} lines Akkordzeilen (chordLines())
 * @param {number} scale Pixel je Tick vorher
 * @param {number} base kürzester Rasterplatz beider Zeilen (Ticks vorher)
 * @returns {string} HTML
 */
function laneHtml(label, bars, lines, scale, base) {
    let at = 0;
    const grids = bars.map(bar => {
        const from = at;
        at += bar.length;
        const rows = lines.map(line => line.filter(c => c.offset > from - 0.5 && c.offset < at - 0.5)
            .map(c => ({slot: Math.floor((c.offset - from) / bar.slot + 1e-6), name: c.name})));
        return `<div class="tm-bar" style="width:${(bar.length * scale).toFixed(2)}px; --tm-rest:${
            ((bar.slot - base) * scale).toFixed(2)}px">${
            patternGridHtml(bar.pattern, false, true, rows)}</div>`;
    });
    return `
        <span class="tm-label">${escapeHtml(label)}</span>
        <div class="tm-lane"><span class="tm-cursor" hidden></span>${grids.join('')}</div>
    `;
}

/**
 * Klicks des Metronoms in einem Takt: bei Dreiergruppen (6/8, 9/8, 12/8) am Anfang jeder Gruppe, sonst auf jeder
 * Zählzeit. Betont ist nur die 1; Nebenbetonungen (3 in 4/4, 4 in 6/8) unterscheidet das Gitarrenbuch nicht.
 * @param {TimeSig} ts Taktart
 * @returns {{at: number, accent: boolean}[]} Stelle in Ticks ab Taktanfang; ob betont
 */
function barClicks(ts) {
    const three = groupsOfThree(ts.num, ts.den);
    const count = three ? ts.num / 3 : ts.num;
    return Array.from({length: count}, (_, i) => ({at: i * clickLength(ts), accent: i === 0}));
}

/**
 * Wie man eine Taktart zählt.
 * @param {TimeSig} ts Taktart
 * @returns {string} z. B. "4 Gruppen zu je 3 Achteln", "4 Viertel", "6 Viertel als 4 + 2 oder 3 + 3"
 */
function meterKind(ts) {
    const name = VALUE_NAMES[ts.den] ?? `1/${ts.den}`;
    return groupsOfThree(ts.num, ts.den) ? `${ts.num / 3} Gruppen zu je 3 ${name}n`
        : `${ts.num} ${name}${groupsBothWays(ts) ? ' als 4 + 2 oder 3 + 3' : ''}`;
}

/**
 * Vergleicht die Zählzeiten im Takt vorher und nachher: andere Gruppierung (Dreiergruppen oder nicht, z. B. 6/8 gegen
 * 3/4; 6/4 passt zu beiden) oder eine andere Anzahl (4/4 → 2/4), dann kommt die betonte 1 öfter oder seltener.
 * @param {TimeSig} before Taktart vorher
 * @param {TimeSig} after Taktart nachher
 * @returns {?string} Hinweis; null, wenn beides gleich bleibt
 */
function beatChange(before, after) {
    const text = [before, after].map(ts => `${ts.num}/${ts.den} (${meterKind(ts)})`).join(' → ');
    if (!groupsBothWays(before) && !groupsBothWays(after)
        && groupsOfThree(before.num, before.den) !== groupsOfThree(after.num, after.den)) {
        return `Die Zählzeiten sind anders gruppiert: ${text}.`;
    }
    return before.num === after.num ? null
        : `Ein Takt hat dann ${after.num} statt ${before.num} Zählzeiten: ${text}. Betont ist immer die 1.`;
}

/** Gebräuchliche Taktarten, die häufigsten zuerst; nur diese bietet der Dialog an. */
const COMMON_TS = ['4/4', '3/4', '2/4', '6/8', '12/8', '2/2', '9/8', '3/8', '6/4', '5/4', '7/8', '7/4', '5/8'];

/** Faktoren für die Takte. @type {Ratio[]} */
const RATIOS = BAR_FACTORS.map(([r]) => r);

/** Faktoren für die Notenwerte. @type {Ratio[]} */
const NOTE_RATIOS = FACTORS.map(([r]) => r);

/**
 * Eine Variante, die gleich klingt: Notenwerte (das Tempo ändert sich mit), Takte und Taktart.
 * @typedef {{notes: Ratio, bars: Ratio, ts: TimeSig}} Variant
 */

/**
 * Rang einer Taktart nach COMMON_TS.
 * @param {TimeSig} ts Taktart
 * @returns {number} -1: nicht gebräuchlich
 */
const tsRank = ts => COMMON_TS.indexOf(`${ts.num}/${ts.den}`);

/**
 * Alle Varianten, die gleich klingen und etwas ändern: jede Kombination aus Notenwerten und Takten mit jeder
 * gebräuchlichen Taktart, die zur neuen Taktlänge passt. Die gebräuchlichsten zuerst (tsRank()), dann nach Größe der
 * Änderung.
 * @param {TimeSig} main häufigste Taktart des Songs
 * @returns {Variant[]}
 */
function allVariants(main) {
    /** @type {Variant[]} */
    const out = [];
    for (const notes of NOTE_RATIOS) {
        for (const bars of RATIOS) {
            for (const ts of timeSignatureOptions(main, lengthRatio({notes, bars, tempo: notes, denFactor: 1}))) {
                if (tsRank(ts) < 0) continue;
                if (sameRatio(notes, [1, 1]) && sameRatio(bars, [1, 1]) && ts.num === main.num && ts.den === main.den) {
                    continue;
                }
                out.push({notes, bars, ts});
            }
        }
    }
    const distance = v => Math.abs(Math.log(v.notes[0] / v.notes[1])) + Math.abs(Math.log(v.bars[0] / v.bars[1]));
    return out.sort((a, b) => tsRank(a.ts) - tsRank(b.ts) || distance(a) - distance(b));
}

/**
 * Abstand der Klicks des Metronoms in einer Taktart: bei Dreiergruppen drei Zählzeiten (6/8: punktierte Viertel), sonst
 * eine.
 * @param {TimeSig} ts Taktart
 * @returns {number} Ticks
 */
const clickLength = ts => WHOLE_TICKS / ts.den * (groupsOfThree(ts.num, ts.den) ? 3 : 1);

/**
 * Ob eine Taktart beide Gruppierungen kennt: 6/4 ist 4/4 + 2/4 oder 3/4 + 3/4.
 * @param {TimeSig} ts Taktart
 * @returns {boolean}
 */
const groupsBothWays = ts => ts.num === 6 && ts.den === 4;

/**
 * Mögliche Abstände der Klicks des Metronoms: wie clickLength(), bei 6/4 auch der Anfang jeder Dreiergruppe.
 * @param {TimeSig} ts Taktart
 * @returns {number[]} Ticks
 */
const clickLengths = ts => groupsBothWays(ts) ? [clickLength(ts), 3 * clickLength(ts)] : [clickLength(ts)];

/**
 * Wie schnell das Metronom danach klickt, verglichen mit vorher (gleich schnell, wenn eine Gruppierung passt).
 * @param {TimeSig} before Taktart vorher
 * @param {TimeSig} after Taktart danach
 * @param {Ratio} notes Faktor der Notenwerte
 * @returns {number} Klicks danach je Klick vorher
 */
function clickRate(before, after, notes) {
    const rates = clickLengths(before).flatMap(from => clickLengths(after).map(to => times(from, notes) / to));
    return rates.find(x => Math.abs(x - 1) < 1e-6) ?? rates[0];
}

/**
 * Name eines Notenwerts in der Mehrzahl nach "aus" (Dativ), z. B. "Achteln", "punktierten Vierteln", "Triolenachteln".
 * @param {string} plural Name in der Mehrzahl (valueName())
 * @returns {string}
 */
const dative = plural => plural.replace(/punktierte /, 'punktierten ').replace(/([^n])$/, '$1n');

/**
 * Wie viele Kriterien (GOALS) eine Bewertung erfüllt.
 * @param {Assessment} a Bewertung
 * @returns {number}
 */
const metCount = a => a.criteria ? GOALS.filter(goal => meets(a.criteria, goal)).length : 0;

/**
 * Empfohlene Varianten: alle, die sich anwenden lassen und jedes Kriterium erfüllen (GOALS), in der Reihenfolge der
 * Varianten. Erfüllt schon das jetzige Metrum alle, ist seine Taktart gebräuchlich (COMMON_TS) und enthält der Song
 * keine zu kurzen Schläge (tracksWithShortBeats()), gibt es keine.
 * @param {TimeSig} main häufigste Taktart des Songs
 * @param {Variant[]} variants alle Varianten
 * @param {Assessment} current Bewertung des jetzigen Metrums
 * @param {Track[]} short Spuren mit zu kurzen Schlägen
 * @param {function(Variant): NoteStats} statsOf Notenwerte je Variante
 * @param {function(Variant): Assessment} assessmentOf Bewertung je Variante
 * @returns {Map<Variant, string>} empfohlene Variante und Grund (ganze Sätze)
 */
function recommendations(main, variants, current, short, statsOf, assessmentOf) {
    /** @type {Map<Variant, string>} */
    const out = new Map();
    const uncommon = tsRank(main) < 0;
    if (metCount(current) === GOALS.length && !uncommon && !short.length) return out;
    for (const v of variants) {
        const a = assessmentOf(v);
        if (a.problem || metCount(a) < GOALS.length) continue;
        const fixed = GOALS.filter(goal => !meets(current.criteria, goal));
        const sentences = uncommon ? [`${main.num}/${main.den} ist keine gebräuchliche Taktart.`] : [];
        if (short.length) sentences.push(`Die ${shortBeatsName(short)} verschwinden.`);
        for (const {name} of fixed) {
            if (name === 'Ohne Triolen') {
                const changes = [...statsOf(v).changes].sort((x, y) => y[1] - x[1]).slice(0, 2)
                    .map(([k, n]) => `aus ${dative(k.split('|')[0])} werden ${k.split('|')[1]} (${n}-mal)`);
                sentences.push(`Die Triolen verschwinden${changes.length ? `: ${changes.join(', ')}` : ''}.`);
            } else if (name === 'Ohne Sechzehntel') {
                sentences.push('Die Anschläge liegen dann auf Achteln statt auf Sechzehnteln.');
            } else if (name === 'Pattern passt') {
                sentences.push(current.criteria.repeats >= current.criteria.spans
                    ? 'Jeder Takt enthält das Pattern dann genau einmal; bisher kam es in einem Takt mehrmals vor.'
                    : 'Das Pattern passt dann in einen Takt; bisher verteilte es sich auf mehrere.');
            } else {
                sentences.push(`Das Tempo lässt sich dann besser mitzählen: ${a.criteria.bpm} BPM.`);
            }
        }
        sentences.push(`Gezählt wird dann in ${v.ts.num}/${v.ts.den}: ${meterKind(v.ts)}.`);
        out.set(v, `Empfohlen. ${sentences.join(' ')}`);
    }
    return out;
}

/**
 * Was eine Bewertung an Kriterien verfehlt, in ganzen Sätzen.
 * @param {Assessment} a Bewertung
 * @returns {string[]}
 */
const missedCriteria = a => a.criteria ? GOALS.filter(goal => !meets(a.criteria, goal))
    .flatMap(goal => goal.bad(a.criteria)) : [];

/**
 * Hinweise zu einer Variante (Assessment), in ganzen Sätzen: verfehlte Kriterien und Akkordwechsel je Takt.
 * @param {Assessment} a Bewertung
 * @returns {string[]}
 */
function assessmentHints(a) {
    const out = missedCriteria(a);
    if (a.chordsAfter > a.chordsBefore) {
        out.push(`Der Akkord wechselt dann bis zu ${a.chordsAfter}-mal in einem Takt (bisher höchstens `
            + `${a.chordsBefore}-mal).`);
    }
    return out;
}

/**
 * Bezeichnung eines Faktors der Notenwerte, z. B. "halbieren".
 * @param {Ratio} ratio Faktor
 * @returns {string}
 */
const notesLabel = ratio => FACTORS.find(([r]) => sameRatio(r, ratio))?.[1] ?? '';

/**
 * Was beim Abspielen einer Zeile der Vorschau klingt: die Klicks des Metronoms (barClicks()) und die
 * Anschläge des Patterns.
 * @param {LaneBar[]} bars Takte der Zeile
 * @returns {{clicks: {at: number, accent: boolean}[], strokes: {at: number, token: string}[], length: number}} Stellen in
 *   Ticks vorher ab Anfang der Zeile
 */
function laneEvents(bars) {
    const clicks = [];
    const strokes = [];
    let at = 0;
    for (const bar of bars) {
        for (const beat of barClicks(bar.ts)) {
            const offset = beat.at * bar.factor;
            if (offset < bar.length - 1e-6) clicks.push({at: at + offset, accent: beat.accent});
        }
        [...bar.pattern.strokes].forEach((token, k) => {
            if (token !== '.' && k * bar.slot < bar.length - 1e-6) strokes.push({at: at + k * bar.slot, token});
        });
        at += bar.length;
    }
    return {clicks, strokes, length: at};
}

/** Pause zwischen "Jetzt" und "Danach" beim Abspielen (s). */
const PLAY_GAP = 0.8;

/** Vorlauf vor dem ersten Schlag (s), bis die Tonausgabe bereit ist. */
const PLAY_LEAD = 0.6;

/**
 * Hält die Tonausgabe wach: ein unhörbar leiser Ton, solange abgespielt wird. Sonst verschluckt sie den Anfang (viele
 * Geräte schlafen bei Stille).
 * @param {AudioContext} ctx Audio
 * @returns {void}
 */
function wakeOutput(ctx) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 60;
    gain.gain.value = .0005;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
}

/**
 * Klick des Metronoms: kurzer Ton, betonte Zählzeiten höher und lauter.
 * @param {AudioContext} ctx Audio
 * @param {number} time Zeitpunkt (s, Zeit des AudioContext)
 * @param {boolean} accent ob betont
 * @returns {void}
 */
function playClick(ctx, time, accent) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = accent ? 1700 : 900;
    gain.gain.setValueAtTime(accent ? .5 : .25, time);
    gain.gain.exponentialRampToValueAtTime(.001, time + .05);
    osc.connect(gain).connect(ctx.destination);
    osc.start(time);
    osc.stop(time + .06);
}

/**
 * Anschlag: kurzes gefiltertes Rauschen, ab tiefer als auf, betont lauter, gedämpft kürzer.
 * @param {AudioContext} ctx Audio
 * @param {AudioBuffer} noise Rauschen (0,1 s)
 * @param {number} time Zeitpunkt (s, Zeit des AudioContext)
 * @param {string} token Zeichen des Patterns (d, u, x; groß = betont)
 * @returns {void}
 */
function playStroke(ctx, noise, time, token) {
    const source = ctx.createBufferSource();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    source.buffer = noise;
    filter.type = 'bandpass';
    filter.frequency.value = token.toLowerCase() === 'u' ? 2600 : 1300;
    const peak = token === token.toUpperCase() ? .9 : .5;
    gain.gain.setValueAtTime(peak, time);
    gain.gain.exponentialRampToValueAtTime(.001, time + (token.toLowerCase() === 'x' ? .03 : .09));
    source.connect(filter).connect(gain).connect(ctx.destination);
    source.start(time);
}

/**
 * Dialog "Metrum umschreiben" eines NoteEditor.
 */
export class TimingDialog {
    /**
     * @param {import('../pages/editor.js').NoteEditor} editor Bearbeitungsseite
     */
    constructor(editor) {
        this.editor = editor;
        this.alphaTab = editor.alphaTab;

        /** Zeitgeber der Vorschau. */
        this.timer = 0;

        /** Zähler der Vorschauen: Nur die jüngste zeichnet. */
        this.run = 0;

        /** Noten vorher. @type {Score} */
        this.before = parseScore(this.alphaTab, editor.tex);

        /** Noten vorher, wie sie klingen: mit ausgeschriebenem Shuffle (sounding()); ohne Shuffle before. @type {Score} */
        this.straight = sounding(this.alphaTab, this.before);

        /** Häufigste Taktart vorher. */
        this.mainTs = mainTimeSignature(this.before);

        /** Spuren mit zu kurzen Schlägen. */
        this.short = tracksWithShortBeats(this.before);

        /** Rhythmus-Spur (Auswahlliste): An ihr werden alle Kriterien geprüft, die Vorschau zeigt ihre Rhythmen. */
        this.checked = rhythmTrack(this.before);

        /** Sortierung der Tabelle: Spalte (sortValue(); leer: Grundreihenfolge) und Richtung (1 auf-, -1 absteigend). */
        this.sort = {key: '', dir: 1};

        /** Varianten in der Reihenfolge der Tabelle. @type {Variant[]} */
        this.shown = [];

        /** Ob die gewählte Variante ohne Probleme umrechenbar ist. */
        this.valid = false;

        /** Gezeigter Rhythmus (Reiter in der Vorschau). */
        this.rhythm = 0;

        /** Zuletzt gezeigte Vorschau (für den Wechsel des Rhythmus). @type {{after: ?Score, plan: Retime}} */
        this.last = {after: this.before, plan: {notes: [1, 1], tempo: [1, 1], bars: [1, 1], denFactor: 1}};

        /** Was der gezeigte Rhythmus beim Abspielen braucht. @type {?{msPerTick: number, lanes: Object[], bars:
         * LaneBar[][], scale: number}} */
        this.playback = null;

        /** Audio für das Metronom (erst beim ersten Abspielen). @type {?AudioContext} */
        this.audio = null;

        /** Laufendes Abspielen. @type {?{start: number, frame: number}} */
        this.playing = null;
        this.analyze();
    }

    /**
     * Bewertet das jetzige Metrum und alle Varianten an der Rhythmus-Spur und wählt die beste Empfehlung.
     * @returns {void}
     */
    analyze() {
        const drops = v => dropsShuffle(this.before, this.plan(v));
        const facts = songFacts(this.before, this.checked);
        const straight = this.straight === this.before ? facts : songFacts(this.straight, this.checked);

        /** Notenwerte je Faktor (noteStats()). @type {Map<string, NoteStats>} */
        const stats = new Map();
        const statsOf = (ratio, swung) => {
            const key = `${ratio.join('/')} ${swung}`;
            if (!stats.has(key)) {
                stats.set(key, noteStats(swung ? this.straight : this.before, ratio,
                    times(clickLength(this.mainTs), ratio), this.checked));
            }
            return stats.get(key);
        };
        const variants = allVariants(this.mainTs);

        /** Bewertung je Variante (assessVariant(); das Problem kann refresh() noch ergänzen). @type {Map<Variant, Assessment>} */
        this.assessments = new Map(variants.map(v => [v, assessVariant(drops(v) ? straight : facts, this.plan(v),
            statsOf(v.notes, drops(v)), v.ts)]));

        /** Bewertung des jetzigen Metrums. */
        this.current = assessVariant(facts, {notes: [1, 1], tempo: [1, 1], bars: [1, 1], denFactor: 1},
            statsOf([1, 1], false), this.mainTs);

        /** Empfohlene Varianten mit Grund (recommendations()). */
        this.recommended = recommendations(this.mainTs, variants, this.current, this.short, v => statsOf(v.notes, drops(v)),
            v => this.assessments.get(v));

        /** Alle Varianten, die gleich klingen: empfohlene zuerst, in ihrer Reihenfolge. @type {Variant[]} */
        this.variants = [...this.recommended.keys(), ...variants.filter(v => !this.recommended.has(v))];

        /** Gewählte Variante: zuerst die beste Empfehlung. @type {?Variant} */
        this.variant = this.recommended.keys().next().value ?? null;
    }

    /**
     * Öffnet den Dialog, gleich mit fertiger Vorschau (sonst springt er beim Öffnen in der Breite).
     * @returns {void}
     */
    open() {
        const identity = {notes: [1, 1], tempo: [1, 1], bars: [1, 1], denFactor: 1};
        openOverlay(`
            <h2>Metrum umschreiben</h2>
            <div class="tm-top">
                <p class="tm-verdict" id="tmVerdict">${this.verdictHtml()}</p>
                <label class="tm-track">Rhythmus-Spur
                    <select id="tmTrack" title="An dieser Spur werden die Kriterien geprüft">${
                        this.before.tracks.map(t => t.isPercussion ? '' : `<option value="${t.index}"${
                            t.index === this.checked ? ' selected' : ''}>${escapeHtml(trackName(t))}</option>`).join('')}</select>
                </label>
            </div>
            <div class="tp tm">
                <div class="tp-inputs"><div class="tm-list" id="tmVariants"></div></div>
                <div class="tp-preview">
                    <div id="tmPreview"></div>
                    <div class="tp-warn tm-warn" id="tmWarn" aria-live="polite"></div>
                </div>
            </div>
            <div class="struct-actions">
                <button class="btn btn-primary" type="button" id="tmApply" disabled>Anwenden</button>
                <button class="btn" type="button" id="tmCancel">Abbrechen</button>
            </div>
        `);
        this.showPreview(this.before, identity);
        document.getElementById('tmTrack').addEventListener('change', e => {
            this.stop();
            this.checked = Number((/** @type {HTMLSelectElement} */ (e.target)).value);
            this.rhythm = 0;
            this.analyze();
            document.getElementById('tmVerdict').innerHTML = this.verdictHtml();
            this.renderTable();
            this.select(this.variant ? this.shown.indexOf(this.variant) : -1);
        });
        const root = /** @type {HTMLElement} */ (document.querySelector('.dialog .tm'));
        root.addEventListener('click', e => {
            const head = /** @type {?HTMLElement} */ (/** @type {HTMLElement} */ (e.target).closest('[data-tm-sort]'));
            if (head) {
                const key = head.dataset.tmSort;
                // aufsteigend → absteigend → Grundreihenfolge
                this.sort = this.sort.key !== key ? {key, dir: 1}
                    : this.sort.dir > 0 ? {key, dir: -1} : {key: '', dir: 1};
                this.renderTable();
            }
            const row = /** @type {?HTMLElement} */ (/** @type {HTMLElement} */ (e.target).closest('[data-variant]'));
            if (row) this.select(Number(row.dataset.variant));
            const rhythm = /** @type {?HTMLElement} */ (/** @type {HTMLElement} */ (e.target)
                .closest('[data-tm-rhythm]'));
            if (rhythm) {
                this.stop();
                this.rhythm = Number(rhythm.dataset.tmRhythm);
                this.showPreview(this.last.after, this.last.plan);
            }
            if (/** @type {HTMLElement} */ (e.target).closest('[data-tm-play]')) {
                if (this.playing) this.stop();
                else this.play();
            }
        });
        document.getElementById('tmCancel').addEventListener('click', () => {
            this.stop();
            closeOverlay();
        });
        document.getElementById('tmApply').addEventListener('click', () => this.apply());
        this.renderTable();
        this.select(this.variant ? this.shown.indexOf(this.variant) : -1);
    }

    /**
     * Spielt den gezeigten Rhythmus ab: erst "Jetzt", nach einer kurzen Pause "Danach", je mit Metronom (betonte
     * Zählzeiten höher) und Anschlägen; der Rasterplatz, der gerade klingt, ist markiert. Das Tempo ist das
     * des Songs an dieser Stelle (beide klingen gleich schnell).
     * @returns {void}
     */
    play() {
        if (!this.playback) return;
        this.audio ??= new AudioContext();
        const ctx = this.audio;
        void ctx.resume();
        const noise = ctx.createBuffer(1, ctx.sampleRate / 10, ctx.sampleRate);
        noise.getChannelData(0).forEach((_, i, data) => {
            data[i] = Math.random() * 2 - 1;
        });
        const {msPerTick, lanes} = this.playback;
        const seconds = ticks => ticks * msPerTick / 1000;
        const start = ctx.currentTime + PLAY_LEAD;
        wakeOutput(ctx);
        const offsets = [0, seconds(lanes[0].length) + PLAY_GAP];
        lanes.forEach((lane, n) => {
            for (const {at, accent} of lane.clicks) playClick(ctx, start + offsets[n] + seconds(at), accent);
            for (const {at, token} of lane.strokes) playStroke(ctx, noise, start + offsets[n] + seconds(at), token);
        });
        const end = offsets[1] + seconds(lanes[1].length);
        const {bars, scale} = this.playback;
        const cursors = [...document.querySelectorAll('#tmPreview .tm-cursor')];
        const button = document.querySelector('[data-tm-play]');
        if (button) button.textContent = '■ Stopp';
        this.playing = {start, frame: 0};
        const tick = () => {
            if (!this.playing || !cursors[0]?.isConnected) {
                this.stop();
                return;
            }
            const t = ctx.currentTime - start;
            if (t > end) {
                this.stop();
                return;
            }
            const n = t >= offsets[1] ? 1 : 0;
            const ticks = (t - offsets[n]) * 1000 / msPerTick;
            cursors.forEach((cursor, k) => {
                cursor.hidden = k !== n || ticks < 0 || ticks >= lanes[n].length;
            });
            if (!cursors[n].hidden) {
                let from = 0;
                let index = 0;
                while (index < bars[n].length - 1 && ticks >= from + bars[n][index].length) from += bars[n][index++].length;
                const bar = bars[n][index];
                const left = from + Math.floor((ticks - from) / bar.slot) * bar.slot;
                cursors[n].style.left = `${left * scale}px`;
                cursors[n].style.width = `${bar.slot * scale}px`;
            }
            this.playing.frame = requestAnimationFrame(tick);
        };
        this.playing.frame = requestAnimationFrame(tick);
    }

    /**
     * Hält das Abspielen an (Klänge, Markierung, Knopf).
     * @returns {void}
     */
    stop() {
        if (!this.playing) return;
        cancelAnimationFrame(this.playing.frame);
        for (const c of document.querySelectorAll('#tmPreview .tm-cursor')) c.hidden = true;
        this.playing = null;
        // Schon geplante Klänge verstummen nur mit dem Audio selbst; beim nächsten Abspielen entsteht es neu.
        void this.audio?.close();
        this.audio = null;
        const button = document.querySelector('[data-tm-play]');
        if (button) button.textContent = '▶ Metronom';
    }

    /**
     * Analyse des jetzigen Metrums (oben im Dialog): was sich verbessern ließe und womit, oder dass es schon optimal
     * ist.
     * @returns {string} HTML
     */
    verdictHtml() {
        const now = `${this.mainTs.num}/${this.mainTs.den}`;
        const missed = missedCriteria(this.current);
        if (this.short.length) missed.unshift(`Der Song beinhaltet ${shortBeatsName(this.short)} (${
            this.short.map(t => `„${trackName(t)}“`).join(', ')}), die der Editor nicht unterstützt.`);
        if (tsRank(this.mainTs) < 0) missed.unshift(`${now} ist keine gebräuchliche Taktart.`);
        const names = [...new Set([...this.recommended.keys()].map(v => `${v.ts.num}/${v.ts.den}`))];
        const better = names.length ? `Besser wäre ${[names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean)
            .join(' oder ')} (grün).` : 'Keine Variante erfüllt alle Kriterien.';
        const verdict = missed.length ? `${missed.join(' ')} ${better}`
            : `Das Metrum (${now}) ist bereits optimal und sollte nicht umgeschrieben werden.`;
        return escapeHtml(verdict);
    }

    /**
     * Sortierschlüssel einer Spalte der Tabelle.
     * @param {string} key Spalte (ts, notes, tempo, bars, criteria); leer: Grundreihenfolge
     * @param {Variant} v Variante
     * @returns {number}
     */
    sortValue(key, v) {
        const a = this.assessments.get(v);
        switch (key) {
            case 'ts':
                return v.ts.num * 100 + v.ts.den;
            case 'notes':
            case 'tempo':
                return v.notes[0] / v.notes[1];
            case 'bars':
                return a.count;
            case 'criteria':
                return -metCount(a);
            default:
                return 0;
        }
    }

    /**
     * Zeichnet die Tabelle aller Varianten: in der Grundreihenfolge (empfohlene zuerst, dann die gebräuchlichsten
     * Taktarten) oder sortiert nach der gewählten Spalte (Überschrift anklicken; noch einmal: umgekehrt, ein drittes
     * Mal: Grundreihenfolge; sie gilt auch bei Gleichstand). Die Taktart sortiert nach dem Zähler. Darüber
     * steht das jetzige Metrum. Empfohlene Varianten sind grün, nicht anwendbare rot. Die gewählte bleibt gewählt.
     * @returns {void}
     */
    renderTable() {
        const {key, dir} = this.sort;
        const base = new Map(this.variants.map((v, i) => [v, i]));
        this.shown = [...this.variants].sort((a, b) => {
            const x = this.sortValue(key, a);
            const y = this.sortValue(key, b);
            return (x === y ? 0 : x < y ? -dir : dir) || base.get(a) - base.get(b);
        });
        const tempo = tempoAt(this.before, 0);
        const triplet = r => sameRatio(r, [3, 2]) ? `, Triolenachtel → ${scaledValueName(this.alphaTab, 8, r, true)}`
            : '';
        const example = r => sameRatio(r, [1, 1]) ? '' : `Viertel → ${scaledValueName(this.alphaTab, 4, r)}${
            triplet(r)}`;
        const rows = this.shown.map((v, k) => {
            const a = this.assessments.get(v);
            return `
                <tr data-variant="${k}" class="${a.problem ? 'tm-impossible' : this.recommended.has(v) ? 'tm-best' : ''}">
                    <td><input type="radio" name="tmVariant" aria-label="Variante ${k + 1}"></td>
                    <td>${v.ts.num}/${v.ts.den}</td>
                    <td title="${escapeHtml(example(v.notes))}">${escapeHtml(notesLabel(v.notes))}</td>
                    <td class="tm-num">${scaledTempo(tempo, v.notes)} BPM</td><td class="tm-num">${a.count}</td>
                    ${goalsHtml(a)}
                </tr>
            `;
        });
        const current = `
            <tr class="tm-current">
                <td></td><td>${this.mainTs.num}/${this.mainTs.den}</td><td>Jetzt</td>
                <td class="tm-num">${scaledTempo(tempo, [1, 1])} BPM</td><td class="tm-num">${this.current.count}</td>
                ${goalsHtml(this.current)}
            </tr>
        `;
        const head = (sort, label, right = false) => {
            const active = key === sort;
            const aria = active ? ` aria-sort="${dir > 0 ? 'ascending' : 'descending'}"` : '';
            return `<th data-tm-sort="${sort}"${aria}${right ? ' class="tm-num"' : ''}>${escapeHtml(label)}${
                active ? (dir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
        };
        document.getElementById('tmVariants').innerHTML = `
            <table class="tm-summary tm-variants"><thead><tr><th></th>${head('ts', 'Taktart')}${
                head('notes', 'Notenwerte')}${head('tempo', 'Tempo', true)}${head('bars', 'Takte', true)}${
                head('criteria', 'Kriterien')}</tr></thead>
                <tbody>${current}${rows.join('')}</tbody>
            </table>
        `;
        this.mark();
        this.cutList();
    }

    /**
     * Begrenzt die Höhe der Tabelle (LIST_SHARE der Fensterhöhe) so, dass die letzte sichtbare Zeile angeschnitten ist (CUT_ROW):
     * Dann sieht man, dass sich scrollen lässt.
     * @returns {void}
     */
    cutList() {
        const list = document.getElementById('tmVariants');
        const head = list.querySelector('thead').offsetHeight;
        const row = /** @type {HTMLElement} */ (list.querySelector('tbody tr')).offsetHeight;
        const rows = Math.max(3, Math.floor((window.innerHeight * LIST_SHARE - head) / row - CUT_ROW));
        list.style.maxHeight = `${head + (rows + CUT_ROW) * row}px`;
    }

    /**
     * Markiert die gewählte Variante in der Tabelle.
     * @returns {void}
     */
    mark() {
        const index = this.variant ? this.shown.indexOf(this.variant) : -1;
        document.querySelectorAll('#tmVariants [data-variant]').forEach((row, k) => {
            row.classList.toggle('tm-chosen', k === index);
            (/** @type {HTMLInputElement} */ (row.querySelector('input'))).checked = k === index;
        });
    }

    /**
     * Wählt eine Variante (-1: keine) und rechnet die Vorschau neu.
     * @param {number} index Zeile in der Tabelle der Varianten
     * @returns {void}
     */
    select(index) {
        this.variant = this.shown[index] ?? null;
        this.mark();
        clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.refresh(), PREVIEW_MS);
    }

    /**
     * Änderung zu einer Variante: Das Tempo ändert sich mit den Notenwerten, so klingt es gleich.
     * @param {Variant} v Variante
     * @returns {Retime}
     */
    plan(v) {
        return {notes: v.notes, tempo: v.notes, bars: v.bars, denFactor: v.ts.den / this.mainTs.den};
    }

    /**
     * Rechnet die gewählte Variante an einer Kopie um und zeichnet Meldungen und Vorschau neu: Probleme (sie sperren
     * "Anwenden") rot und allein, sonst Warnungen (was automatisch angepasst wird) mit Warnsymbol, darunter die Hinweise (Empfehlung,
     * Shuffle, Betonung …).
     * @returns {void}
     */
    refresh() {
        const run = ++this.run;
        const apply = /** @type {?HTMLButtonElement} */ (document.getElementById('tmApply'));
        if (!apply) return;
        this.stop();
        const identity = {notes: [1, 1], tempo: [1, 1], bars: [1, 1], denFactor: 1};
        if (!this.variant) {
            this.valid = false;
            apply.disabled = true;
            document.getElementById('tmWarn').innerHTML = '';
            this.showPreview(this.before, identity);
            return;
        }
        const plan = this.plan(this.variant);
        const ed = this.editor;
        const copy = parseScore(this.alphaTab, ed.tex);
        const result = retime(this.alphaTab, copy, plan);

        /** @type {?Score} */
        let after = null;
        if (!result.problems.length) {
            try {
                after = parseScore(this.alphaTab, writeScore(this.alphaTab, copy));
                // Auch was retime() nicht vorhersieht: Zu kurze Schläge sperren immer.
                if (tracksWithShortBeats(after).length) {
                    after = null;
                    result.problems.push(TOO_SHORT);
                }
            } catch (err) {
                result.problems.push(`Das Ergebnis lässt sich nicht lesen: ${err.message}`);
            }
        }
        if (run !== this.run) return;
        this.valid = !!after;
        apply.disabled = !this.valid;
        // Zeigt erst die Umrechnung ein Problem, kommt es in die Tabelle.
        const assessment = this.assessments.get(this.variant);
        if (result.problems.length && !assessment.problem) {
            assessment.problem = result.problems[0].replace(/^Takt [^:]*: /, '');
            this.renderTable();
        }
        const reason = this.recommended.get(this.variant);
        // Bei einer Empfehlung sagt der Grund schon, wie gezählt wird.
        const beats = reason ? null : beatChange(this.mainTs, this.variant.ts);
        const hint = (text, kind = '') => `<div class="hint${kind ? ` ${kind}` : ''}">${escapeHtml(text)}</div>`;
        const hints = result.problems.length ? result.problems.map(p => hint(p, 'hint-warn')) : [
            ...result.warnings.map(w => `<div class="hint hint-caution">${svgIcon('warning')}<span>${
                escapeHtml(w)}</span></div>`),
            ...(reason ? [hint(reason)] : []),
            ...assessmentHints(assessment).map(h => hint(h)),
            ...(result.shuffle ? [hint(result.shuffle)] : []),
            ...(beats ? [hint(beats)] : []),
            ...(result.ties ? [hint(`${result.ties} Noten werden dabei geteilt und mit einem Haltebogen verbunden.`)]
                : []),
        ];
        document.getElementById('tmWarn').innerHTML = hints.join('');
        this.showPreview(after, plan);
    }

    /**
     * Zeichnet die Vorschau (previewHtml()), die Raster der Patterns als SVG wie überall.
     * @param {?Score} after Noten danach (frisch eingelesen); null, wenn es nicht geht
     * @param {Retime} plan Änderung
     * @returns {void}
     */
    showPreview(after, plan) {
        const box = document.getElementById('tmPreview');
        box.innerHTML = this.previewHtml(after, plan);
        for (const table of box.querySelectorAll('table.pgrid')) gridToSvg(/** @type {HTMLTableElement} */ (table));
    }

    /**
     * Vorschau: Tabelle mit Taktart, Tempo, Takten und Notenwerten jetzt und danach, darunter die häufigsten Rhythmen
     * der Rhythmus-Spur (groupUnits(), Akkorde groupChords(), ohne Auftakt) als Reiter, der gewählte mit "Jetzt" über
     * "Danach" (laneHtml(), im selben Maßstab) und dem Knopf für das Metronom (play()).
     * @param {?Score} after Noten danach (frisch eingelesen); null, wenn es nicht geht
     * @param {Retime} plan Änderung
     * @returns {string} HTML
     */
    previewHtml(after, plan) {
        this.last = {after, plan};
        this.playback = null;
        const before = this.before;
        const values = valueColumns(before.tracks[this.checked], (dropsShuffle(before, plan) ? this.straight
            : before).tracks[this.checked], after?.tracks[this.checked] ?? null, plan.notes);
        const summary = (label, score, row) => {
            if (!score) return `<tr><th>${label}</th><td colspan="${3 + values.count}">–</td></tr>`;
            const ts = timeSignatures(score).map(t => `${t.num}/${t.den}`).join(', ');
            return `
                <tr><th>${label}</th><td>${ts}</td><td>${roundTempo(tempoAt(score, 0))} BPM</td>
                    <td class="tm-num">${score.masterBars.length}</td>${values.rows[row]}
                </tr>
            `;
        };
        const table = `
            <table class="tm-summary"><thead><tr><th></th><th>Taktart</th><th>Tempo</th><th>Takte</th>
                <th colspan="${values.count}">Notenwerte der Rhythmus-Spur</th></tr></thead>
                <tbody>${summary('Jetzt', before, 0)}${summary('Danach', after, 1)}</tbody>
            </table>
        `;
        if (!after) return table;
        const toOld = t => t * plan.notes[1] / plan.notes[0];
        // Die Rhythmen so, wie sie klingen (Shuffle ausgeschrieben), damit gleichzeitig Gespieltes untereinander steht.
        const oldPatterns = barPatterns(this.straight, this.checked);
        const newPatterns = barPatterns(sounding(this.alphaTab, after), this.checked);
        const events = chordTimeline(this.straight);
        const groups = groupUnits(previewUnits(before, after, plan.notes), before, oldPatterns)
            .filter(g => !g.unit.old.some(i => before.masterBars[i].isAnacrusis));
        // 6/4 neben einer Taktart mit Dreiergruppen ist 3/4 + 3/4.
        const threes = [before, after].some(s => timeSignatures(s).some(t => groupsOfThree(t.num, t.den)));
        const shown = groups.slice(0, PREVIEW_PATTERNS).map(group => {
            const unit = group.unit;

            const lane = (score, patterns, indices, factor) => indices.map(i =>
                laneBar(score.masterBars[i], patterns.get(i) ?? null, factor, threes));
            return {
                group, oldBars: lane(before, oldPatterns, unit.old, 1), newBars: lane(after, newPatterns, unit.fresh, toOld(1)),
            };
        });
        if (!shown.length) return `${table}<p class="empty">Keine Anschläge in der Rhythmus-Spur.</p>`;
        this.rhythm = Math.min(this.rhythm, shown.length - 1);
        const {group, oldBars, newBars} = shown[this.rhythm];
        const base = Math.min(...[...oldBars, ...newBars].map(b => b.slot));
        const scale = Math.min(LANE_WIDTH / (group.unit.to - group.unit.from), SLOT_WIDTH / base);
        const lines = chordLines(groupChords(group, events), scale);
        this.playback = {
            msPerTick: 60000 / tempoAt(before, group.unit.old[0]) / (WHOLE_TICKS / 4),
            lanes: [laneEvents(oldBars), laneEvents(newBars)], bars: [oldBars, newBars], scale,
        };
        const tabs = shown.map(({group: g}, n) => `
            <button type="button" role="tab" data-tm-rhythm="${n}" aria-selected="${n === this.rhythm}">Rhythmus ${n + 1} <span class="efield-hint">${g.bars} ${
                g.bars === 1 ? 'Takt' : 'Takte'}</span></button>
        `).join('');
        const more = groups.length - PREVIEW_PATTERNS;
        return `${table}
          <div class="tm-rhythm-bar"><div class="tabs" role="tablist">${tabs}</div>
            <button type="button" class="ebtn ebtn-text" data-tm-play title="Erst Jetzt, dann Danach abspielen, mit
              Metronom (betonte Zählzeiten höher) und den Anschlägen">▶ Metronom</button></div>
          <div class="tm-lanes">${laneHtml('Jetzt', oldBars, lines, scale, base)}${
            laneHtml('Danach', newBars, lines, scale, base)}</div>
          ${more > 0 ? `<p class="efield-hint">und ${more} weitere Rhythmen</p>` : ''}`;
    }

    /**
     * Übernimmt die gewählte Variante in den Editor (ein Schritt für "Rückgängig") und schließt den Dialog.
     * @returns {void}
     */
    apply() {
        if (!this.valid || !this.variant) return;
        this.stop();
        const plan = this.plan(this.variant);
        closeOverlay();
        void this.editor.retimeSong(plan);
    }
}
