/**
 * Dialog "Metrum umschreiben" (Bedienung siehe README): rechnet Notenwerte, Tempo, Takte und Taktart um, ohne dass der
 * Song anders klingt (Gegenstück zu "Transponieren").
 *
 * Was nicht als ein Notenwert geht, wird angebunden; ungenau Notiertes rückt auf die nächste Sechzehntel (planVoice()).
 * Sync-Punkte, Tempowechsel und Fermaten behalten ihre Stelle in der Musik, Abschnitte, Wiederholungen und Taktstriche
 * wandern mit ihrem Takt. Was sich so nicht umrechnen lässt, sperrt "Anwenden" (RetimeResult.problems). Der Dialog
 * zeigt das jetzige Metrum und alle Varianten in einer sortierbaren Tabelle und prüft sie vorab, ohne umzurechnen
 * (assessVariant(): Taktzahl, Problem).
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
 * @property {string} [shuffle] Warnung, dass die Shuffle-Achtel ausgeschrieben sind (shuffleHint()); fehlt ohne Shuffle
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
 * Ob sich die Notenwerte mit einem Faktor umrechnen lassen, ohne etwas zu ändern.
 * @typedef {Object} NoteStats
 * @property {Set<number>} failed Takte, deren Notenwerte sich nicht umrechnen lassen
 * @property {boolean} tooShort ob das an zu kurzen Notenwerten liegt (tooShort())
 */

/**
 * Prüft die Notenwerte aller Spuren mit einem Faktor (NoteStats, planVoice()).
 * @param {Score} score Noten
 * @param {Ratio} ratio Faktor
 * @returns {NoteStats}
 */
function noteStats(score, ratio) {
    /** @type {NoteStats} */
    const stats = {failed: new Set(), tooShort: false};
    for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
        for (const voice of bar.voices) {
            if (voice.isEmpty || planVoice(voice.beats, ratio)) continue;
            stats.failed.add(bar.index);
            stats.tooShort ||= tooShort(voice.beats, ratio);
        }
    }
    return stats;
}

/**
 * Name einer Triolennote (die einzelne Note, nicht die Gruppe).
 * @param {string} name Notenwert, z. B. "Achtel"
 * @returns {string} z. B. "Triolenachtel"
 */
const tripletName = name => `Triolen${name.charAt(0).toLowerCase()}${name.slice(1)}`;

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
 * Warnung zum Shuffle, wenn sich die Notenwerte ändern (straighten()).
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
 * Prüfung einer Variante, ohne umzurechnen (für die Tabelle).
 * @typedef {Object} Assessment
 * @property {number} count neue Taktzahl
 * @property {?string} problem warum sie sich nicht anwenden lässt (kurz); null, wenn es geht
 */

/**
 * Prüft eine Variante (Assessment): neue Einteilung der Takte (layoutBars()) und Notenwerte (NoteStats).
 * @param {Object[]} info Takte vorher (barInfo())
 * @param {Retime} plan Änderung
 * @param {NoteStats} stats Notenwerte mit dem Faktor der Variante
 * @returns {Assessment}
 */
function assessVariant(info, plan, stats) {
    const problems = [];
    const layout = layoutBars(info, plan, problems, []);
    return {
        count: layout.length,
        problem: problems.length ? problems[0].replace(/^Takt [^:]*: /, '')
            : stats.tooShort ? TOO_SHORT : stats.failed.size ? 'Notenwerte lassen sich so nicht umrechnen.' : null,
    };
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
                // Leer im ganzen neuen Takt: Weitere Stimmen bleiben weg, die erste bekommt Pausen (kein Takt ist leer).
                if (parts.every(p => !p)) {
                    voices.push(v ? null : rests(nb.segments.reduce((sum, s) => sum + s.length, nb.pad), first.bar));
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
            for (const beats of voices) {
                if (!beats) continue;
                const voice = new alphaTab.model.Voice();
                bar.addVoice(voice);
                for (const beat of beats) voice.addBeat(beat);
            }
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
 * Klicks des Metronoms in einem Takt, wie beim Abspielen (clickLength()): auf jedem Wert des Nenners, auch bei
 * Dreiergruppen (12/8: zwölf Achtel). Betont ist nur die 1; Nebenbetonungen (3 in 4/4, 4 in 6/8) unterscheidet das
 * Gitarrenbuch nicht.
 * @param {TimeSig} ts Taktart
 * @returns {{at: number, accent: boolean}[]} Stelle in Ticks ab Taktanfang; ob betont
 */
function barClicks(ts) {
    return Array.from({length: ts.num}, (_, i) => ({at: i * clickLength(ts), accent: i === 0}));
}

/** Gebräuchliche Taktarten, die häufigsten zuerst; nur diese bietet der Dialog an. */
const COMMON_TS = ['4/4', '3/4', '2/4', '6/8', '12/8', '2/2', '9/8', '3/8', '6/4', '5/4', '7/8', '7/4', '5/8'];

/** Faktoren für die Takte. @type {Ratio[]} */
const RATIOS = BAR_FACTORS.map(([r]) => r);

/** Faktoren für die Notenwerte. @type {Ratio[]} */
const NOTE_RATIOS = FACTORS.map(([r]) => r);

/**
 * Eine Variante, die gleich klingt: Notenwerte (das Tempo ändert sich mit), Takte und Taktart; mit current das jetzige
 * Metrum (ändert nichts, lässt sich nicht anwenden).
 * @typedef {{notes: Ratio, bars: Ratio, ts: TimeSig, current?: boolean}} Variant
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
 * Abstand der Klicks des Metronoms in einer Taktart, wie alphaTab beim Abspielen klickt: ein Wert des Nenners, auch bei
 * Dreiergruppen (6/8: Achtel, nicht punktierte Viertel).
 * @param {TimeSig} ts Taktart
 * @returns {number} Ticks
 */
const clickLength = ts => WHOLE_TICKS / ts.den;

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

        /** Rhythmus-Spur (Auswahlliste über der Vorschau): Die Vorschau zeigt ihre Notenwerte und Rhythmen. */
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
     * Prüft das jetzige Metrum und alle Varianten (assessVariant()) und wählt das jetzige.
     * @returns {void}
     */
    analyze() {
        const drops = v => dropsShuffle(this.before, this.plan(v));
        const facts = barInfo(this.before);
        const straight = this.straight === this.before ? facts : barInfo(this.straight);

        /** Notenwerte je Faktor (noteStats()). @type {Map<string, NoteStats>} */
        const stats = new Map();
        const statsOf = (ratio, swung) => {
            const key = `${ratio.join('/')} ${swung}`;
            if (!stats.has(key)) stats.set(key, noteStats(swung ? this.straight : this.before, ratio));
            return stats.get(key);
        };

        /** Das jetzige Metrum als Eintrag der Tabelle. @type {Variant} */
        const current = {notes: [1, 1], bars: [1, 1], ts: this.mainTs, current: true};

        /** Das jetzige Metrum und alle Varianten, die gleich klingen. @type {Variant[]} */
        this.variants = [current, ...allVariants(this.mainTs)];

        /** Prüfung je Variante (assessVariant(); das Problem kann refresh() noch ergänzen). @type {Map<Variant, Assessment>} */
        this.assessments = new Map(this.variants.map(v => [v, assessVariant(drops(v) ? straight : facts, this.plan(v),
            statsOf(v.notes, drops(v)))]));
        // Das jetzige Metrum bleibt, wie es ist: kein Problem, nur nicht anwendbar.
        this.assessments.get(current).problem = null;

        /** Gewählte Variante: zuerst das jetzige Metrum. @type {?Variant} */
        this.variant = current;
    }

    /**
     * Öffnet den Dialog, gleich mit fertiger Vorschau (sonst springt er beim Öffnen in der Breite).
     * @returns {void}
     */
    open() {
        const identity = {notes: [1, 1], tempo: [1, 1], bars: [1, 1], denFactor: 1};
        openOverlay(`
            <h2>Metrum umschreiben</h2>
            <div class="tp tm">
                <div class="tp-inputs"><div class="tm-list" id="tmVariants"></div></div>
                <div class="tp-preview">
                    <div class="tm-head">
                        <label class="tm-track">Rhythmus-Spur
                            <select id="tmTrack" title="Die Vorschau zeigt Notenwerte und Rhythmen dieser Spur">${
                                this.before.tracks.map(t => t.isPercussion ? '' : `<option value="${t.index}"${
                                    t.index === this.checked ? ' selected' : ''}>${escapeHtml(trackName(t))}</option>`)
                                    .join('')}</select>
                        </label>
                        <button type="button" class="ebtn ebtn-text" data-tm-play title="Erst Jetzt, dann Danach
                            abspielen, mit Metronom (betonte Zählzeiten höher) und den Anschlägen">▶ Metronom</button>
                    </div>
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
            this.showPreview(this.last.after, this.last.plan);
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
                this.reveal();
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
        this.reveal();
        this.select(this.shown.indexOf(this.variant));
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
     * Sortierschlüssel einer Spalte der Tabelle.
     * @param {string} key Spalte (ts, notes, tempo, bars)
     * @param {Variant} v Variante
     * @returns {number}
     */
    sortValue(key, v) {
        switch (key) {
            case 'ts':
                return v.ts.num * 100 + v.ts.den;
            case 'notes':
            case 'tempo':
                return v.notes[0] / v.notes[1];
            case 'bars':
                return this.assessments.get(v).count;
            default:
                return 0;
        }
    }

    /**
     * Zeichnet die Tabelle: das jetzige Metrum (fett, nicht anwendbar) und alle Varianten, in der Grundreihenfolge nach
     * Taktart (Zähler, dann Nenner), Notenwerten und Tempo oder sortiert nach der gewählten Spalte (Überschrift
     * anklicken; noch einmal: umgekehrt, ein drittes Mal: Grundreihenfolge; sie gilt auch bei Gleichstand). Nicht
     * anwendbare Varianten sind rot. Die gewählte bleibt gewählt.
     * @returns {void}
     */
    renderTable() {
        const {key, dir} = this.sort;
        const base = ['ts', 'notes', 'tempo'];
        this.shown = [...this.variants].sort((a, b) => {
            const x = this.sortValue(key, a);
            const y = this.sortValue(key, b);
            return (x === y ? 0 : x < y ? -dir : dir)
                || base.reduce((d, k) => d || this.sortValue(k, a) - this.sortValue(k, b), 0);
        });
        const tempo = tempoAt(this.before, 0);
        const triplet = r => sameRatio(r, [3, 2]) ? `, Triolenachtel → ${scaledValueName(this.alphaTab, 8, r, true)}`
            : '';
        const example = r => sameRatio(r, [1, 1]) ? '' : `Viertel → ${scaledValueName(this.alphaTab, 4, r)}${
            triplet(r)}`;
        const rows = this.shown.map((v, k) => {
            const a = this.assessments.get(v);
            return `
                <tr data-variant="${k}" class="${v.current ? 'tm-current' : a.problem ? 'tm-impossible' : ''}">
                    <td><input type="radio" name="tmVariant" aria-label="${v.current ? 'Jetziges Metrum'
                        : `Variante ${k + 1}`}"></td>
                    <td>${v.ts.num}/${v.ts.den}</td>
                    <td title="${escapeHtml(example(v.notes))}">${escapeHtml(notesLabel(v.notes))}</td>
                    <td class="tm-num">${scaledTempo(tempo, v.notes)} BPM</td><td class="tm-num">${a.count}</td>
                </tr>
            `;
        });
        const head = (sort, label, right = false) => {
            const active = key === sort;
            const aria = active ? ` aria-sort="${dir > 0 ? 'ascending' : 'descending'}"` : '';
            return `<th data-tm-sort="${sort}"${aria}${right ? ' class="tm-num"' : ''}>${escapeHtml(label)}${
                active ? (dir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
        };
        document.getElementById('tmVariants').innerHTML = `
            <table class="tm-summary tm-variants"><thead><tr><th></th>${head('ts', 'Taktart')}${
                head('notes', 'Notenwerte')}${head('tempo', 'Tempo', true)}${head('bars', 'Takte', true)}</tr></thead>
                <tbody>${rows.join('')}</tbody>
            </table>
        `;
        this.mark();
        this.cutList();
    }

    /**
     * Begrenzt die Höhe der Tabelle auf die Höhe ihrer Spalte, und zwar so, dass die letzte sichtbare Zeile angeschnitten
     * ist (CUT_ROW): Dann sieht man, dass sich scrollen lässt.
     * @returns {void}
     */
    cutList() {
        const list = document.getElementById('tmVariants');
        const head = list.querySelector('thead').offsetHeight;
        const row = /** @type {HTMLElement} */ (list.querySelector('tbody tr')).offsetHeight;
        const space = /** @type {HTMLElement} */ (list.parentElement).clientHeight;
        const rows = Math.max(3, Math.floor((space - head) / row - CUT_ROW));
        list.style.maxHeight = `${head + (rows + CUT_ROW) * row}px`;
    }

    /**
     * Scrollt die gewählte Zeile in die Mitte der Tabelle, wenn sie nicht ganz zu sehen ist (unter der Überschrift):
     * beim Öffnen und nach dem Sortieren.
     * @returns {void}
     */
    reveal() {
        const list = document.getElementById('tmVariants');
        const row = list.querySelector('tr.tm-chosen');
        if (!row) return;
        const head = list.querySelector('thead').offsetHeight;
        const box = list.getBoundingClientRect();
        const r = row.getBoundingClientRect();
        if (r.top >= box.top + head && r.bottom <= box.bottom) return;
        list.scrollTop += r.top - box.top - head - (box.height - head - r.height) / 2;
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
     * "Anwenden") rot und allein, sonst Warnungen (was automatisch angepasst wird, auch der ausgeschriebene Shuffle) mit
     * Warnsymbol. Das jetzige Metrum zeigt die Vorschau unverändert, "Anwenden" bleibt gesperrt.
     * @returns {void}
     */
    refresh() {
        const run = ++this.run;
        const apply = /** @type {?HTMLButtonElement} */ (document.getElementById('tmApply'));
        if (!apply) return;
        this.stop();
        const identity = {notes: [1, 1], tempo: [1, 1], bars: [1, 1], denFactor: 1};
        if (!this.variant || this.variant.current) {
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
        const messages = result.problems.length
            ? result.problems.map(p => `<div class="hint hint-warn">${escapeHtml(p)}</div>`)
            : [...result.warnings, ...(result.shuffle ? [result.shuffle] : [])].map(w => `<div class="hint hint-caution">${
                svgIcon('warning')}<span>${escapeHtml(w)}</span></div>`);
        document.getElementById('tmWarn').innerHTML = messages.join('');
        this.showPreview(after, plan);
    }

    /**
     * Zeichnet die Vorschau (previewHtml()), die Raster der Patterns als SVG wie überall. Der Knopf für das Metronom
     * (neben der Rhythmus-Spur, play()) geht nur, wenn ein Rhythmus zu sehen ist.
     * @param {?Score} after Noten danach (frisch eingelesen); null, wenn es nicht geht
     * @param {Retime} plan Änderung
     * @returns {void}
     */
    showPreview(after, plan) {
        const box = document.getElementById('tmPreview');
        box.innerHTML = this.previewHtml(after, plan);
        gridToSvg(box.querySelectorAll('table.pgrid'));
        (/** @type {HTMLButtonElement} */ (document.querySelector('[data-tm-play]'))).disabled = !this.playback;
    }

    /**
     * Vorschau: Tabelle mit Taktart, Tempo, Takten und Notenwerten jetzt und danach, darunter die häufigsten Rhythmen
     * der Rhythmus-Spur (groupUnits(), Akkorde groupChords(), ohne Auftakt) als Reiter, der gewählte mit "Jetzt" über
     * "Danach" (laneHtml(), im selben Maßstab).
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
                <th colspan="${values.count}">Notenwerte</th></tr></thead>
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
          <div class="tabs tm-rhythms" role="tablist">${tabs}</div>
          <div class="tm-lanes">${laneHtml('Jetzt', oldBars, lines, scale, base)}${
            laneHtml('Danach', newBars, lines, scale, base)}</div>
          ${more > 0 ? `<p class="efield-hint">und ${more} ${more === 1 ? 'weiterer Rhythmus' : 'weitere Rhythmen'}</p>` : ''}`;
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
