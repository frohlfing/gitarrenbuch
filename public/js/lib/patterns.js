/**
 * Strumming und Picking Patterns: Schreibweise, Raster und Zählzeiten, Ableiten aus den Noten, Schreiben in eine Spur,
 * Prüfen gegen die Akkordwechsel. Die Patterns stehen im Leadsheet des Songs (score.json, SheetPattern in
 * sheetmodel.js); api/patterns.php sammelt sie aus allen Songs für den Dialog "Patterns".
 *
 * Ein Pattern beschreibt einen Takt im Raster (Achtel oder Sechzehntel), ein Zeichen bzw. Schritt je Rasterplatz; mit
 * bars: 2 zwei Takte hintereinander (z. B. |C F C| G |), die Zeichen beider Takte in einem Feld. Die
 * Zählzeiten werden nicht eingegeben, sondern aus Taktart und Raster berechnet (countLabels()). Betont wird mit
 * Großbuchstaben: So steht alles in einem Feld und kann nicht auseinanderlaufen (üblich wäre ein ">" über dem Schlag,
 * so zeigt es das Raster).
 * - Strumming Patterns (strumming), `strokes`: d = Plektrum abwärts, u = Plektrum aufwärts, x = gedämpfter Anschlag, .
 *   = nichts (der vorige Anschlag klingt weiter, am Anfang Pause); groß (D, U, X) = betont. Beispiel Folk in 4/4,
 *   Achtel: "d.du.udu",
 *   mit Betonung auf 1 und 3 "D.duD.du".
 * - Picking Patterns (picking), `steps`, ein Schritt je Rasterplatz, durch Leerzeichen getrennt, als Fingersatz.
 *   Die Saite folgt aus dem Finger wie in Gitarrenschulen üblich: p = Daumen auf dem tiefen Bass
 *   (tiefste gegriffene Saite des Akkords), q = Daumen auf dem zweiten Bass (Wechselbass), i = g-Saite, m = b-Saite,
 *   a = hohe e-Saite. Mehrere Buchstaben ohne Leerzeichen klingen zugleich ("pa", "ima"), groß = betont, . = klingen
 *   lassen, x mit Fingern dahinter = diese Saiten abdämpfen ("xqima", mit Anschlag davor "pxima": Bass anschlagen,
 *   die übrigen dämpfen). Beispiel Travis in 4/4, Achtel:
 *   "p i q m p i q m". Mit p und q gilt ein Pattern für jeden Akkord (pickString()); einen Finger auf einer anderen
 *   Saite gibt es deshalb nicht.
 *
 * Pattern und Spur sind nicht gekoppelt: Die Spur ist die genaue Ausführung, das Pattern die verallgemeinerte Beschreibung für das Blatt.
 */

import {chordsTrack, splitTicks, timeline, WHOLE_TICKS} from './notation.js';
import {chordKey, parseGrip} from './chords.js';

/** @typedef {import('../../../types/alphatab').model.Bar} Bar */
/** @typedef {import('../../../types/alphatab').model.Beat} Beat */
/** @typedef {import('../../../types/alphatab').model.Score} Score */
/** @typedef {import('../../../types/alphatab').model.Chord} Chord */
/** @typedef {typeof import('../../../types/alphatab')} AlphaTabModule */

/**
 * Ein Pattern: ein Takt im Raster, wahlweise zwei.
 * @typedef {Object} Pattern
 * @property {'strumming'|'picking'} technique Strumming oder Picking Pattern
 * @property {string} timeSignature Taktart, z. B. "4/4"
 * @property {number} grid Raster: 8 (Achtel) oder 16 (Sechzehntel)
 * @property {number} [bars] Zahl der Takte (2); fehlt bei einem Takt
 * @property {string} [strokes] Strumming Patterns, ein Zeichen je Rasterplatz (aller Takte)
 * @property {string} [steps] Picking Patterns, ein Schritt je Rasterplatz (aller Takte)
 */

/**
 * Aus einem Takt abgeleitetes Pattern (ohne Namen).
 * @typedef {Object} DerivedPattern
 * @property {'strumming'|'picking'} technique Technik
 * @property {string} timeSignature Taktart
 * @property {number} grid Raster
 * @property {string[]} tokens Zeichen bzw. Schritte je Rasterplatz (wie patternTokens())
 */

/**
 * Ein Ton eines Zupfschritts.
 * @typedef {Object} PickNote
 * @property {string} finger p, q (Daumen auf dem zweiten Bass), i, m oder a
 * @property {string} string Saite dazu: "B" (Bass), "B2" (Wechselbass), "3", "2" oder "1"
 * @property {boolean} accent betont (Buchstabe großgeschrieben)
 */

/**
 * Kopie eines Tons mit anderer Betonung.
 * @param {PickNote} note Ton
 * @param {boolean} accent betont
 * @returns {PickNote} Kopie
 */
export function withAccent(note, accent) {
    return {finger: note.finger, string: note.string, accent};
}

/** Bezeichnungen der Techniken in der Oberfläche. */
export const TECHNIQUES = {strumming: 'Strumming Pattern', picking: 'Picking Pattern'};

/** Mögliche Raster: Achtel und Sechzehntel (Zweiunddreißigstel sind fürs Gitarrenbuch zu fein). */
export const GRIDS = [8, 16];

/** Übliche Taktarten für die Auswahllisten (erweiterbar durch Eintippen). */
export const TIME_SIGNATURES = ['4/4', '3/4', '2/4', '6/8', '12/8', '2/2', '5/4', '7/8', '9/8'];

/** Buchstaben eines Zupfschritts in fester Reihenfolge (tief nach hoch): Finger → Saite. */
export const PICK_STRINGS = {p: 'B', q: 'B2', i: '3', m: '2', a: '1'};

/** Finger als alphaTab-Fingersatz (Fingers: Thumb = 0, IndexFinger = 1 …); q ist auch der Daumen. */
const FINGER_VALUES = {p: 0, q: 0, i: 1, m: 2, a: 3};

/** Ab so vielen Tönen je Anschlag im Schnitt gilt ein Takt als geschlagen, sonst als gezupft. */
const STRUM_MIN_NOTES = 3;

/**
 * Anschlagrichtung in alphaTab (PickStroke: Up = 1, Down = 2). Als Zahlen, weil
 * deriveBar() ohne das alphaTab-Modul auskommt.
 */
const UP = 1;
const DOWN = 2;

/**
 * Liest eine Taktart.
 * @param {string} text z. B. "6/8"
 * @returns {?{num: number, den: number}} null, wenn ungültig
 */
export function parseTimeSignature(text) {
    const m = /^\s*(\d{1,2})\s*\/\s*(\d{1,2})\s*$/.exec(text ?? '');
    if (!m) return null;
    const num = Number(m[1]);
    const den = Number(m[2]);
    return num > 0 && num <= 32 && [1, 2, 4, 8, 16, 32].includes(den) ? {num, den} : null;
}

/**
 * Anzahl der Rasterplätze eines Takts.
 * @param {string} timeSignature Taktart
 * @param {number} grid Raster
 * @returns {?number} null, wenn das Raster nicht aufgeht (z. B. 3/8 in Achteln geht, 3/16 in Achteln nicht)
 */
export function slotCount(timeSignature, grid) {
    const ts = parseTimeSignature(timeSignature);
    if (!ts) return null;
    const slots = ts.num * grid / ts.den;
    return Number.isInteger(slots) && slots > 0 ? slots : null;
}

/**
 * Zahl der Takte eines Patterns.
 * @param {Pattern|DerivedPattern} pattern Pattern
 * @returns {number} 1 oder mehr
 */
export function patternBars(pattern) {
    const bars = 'bars' in pattern ? pattern.bars : 1;
    return Number.isInteger(bars) && bars > 1 ? bars : 1;
}

/**
 * Anzahl der Rasterplätze eines Patterns (aller Takte).
 * @param {Pattern} pattern Pattern
 * @returns {?number} null, wenn das Raster nicht zur Taktart passt
 */
export function patternSlots(pattern) {
    const slots = slotCount(pattern.timeSignature, pattern.grid);
    return slots && slots * patternBars(pattern);
}

/**
 * Zählzeiten eines Patterns: die des Takts (countLabels()), je Takt einmal.
 * @param {Pattern|DerivedPattern} pattern Pattern
 * @returns {string[]} leer, wenn das Raster nicht passt
 */
export function patternCounts(pattern) {
    const counts = countLabels(pattern.timeSignature, pattern.grid);
    return Array.from({length: patternBars(pattern)}, () => counts).flat();
}

/**
 * Zeichen bzw. Schritte eines Patterns.
 * @param {Pattern} pattern Pattern
 * @returns {string[]} je Rasterplatz eins
 */
export function patternTokens(pattern) {
    return pattern.technique === 'strumming' ? [...(pattern.strokes ?? '')]
        : (pattern.steps ?? '').trim().split(/\s+/).filter(Boolean);
}

/**
 * Zählzeiten je Rasterplatz, berechnet aus Taktart und Raster (nicht eingegeben): je Schlag der Taktart die Zahl,
 * dazwischen "+" (Achtel in Viertel-Takten) bzw. "e + a" (Sechzehntel). In Achtel-Taktarten (6/8, 12/8) zählt jede
 * Achtel, bei Sechzehnteln mit "+" dazwischen.
 * @param {string} timeSignature Taktart
 * @param {number} grid Raster
 * @returns {string[]} z. B. ["1", "+", "2", "+", "3", "+", "4", "+"]; leer, wenn das Raster nicht passt
 */
export function countLabels(timeSignature, grid) {
    const ts = parseTimeSignature(timeSignature);
    const slots = slotCount(timeSignature, grid);
    if (!ts || !slots) return [];
    const per = grid / ts.den;
    const between = per >= 4 ? ['e', '+', 'a'] : per === 2 ? ['+'] : [];
    const step = per >= 4 ? per / 4 : 1;
    return Array.from({length: slots}, (_, i) => {
        if (per < 1) return String(i + 1);
        const beat = Math.floor(i / per);
        const pos = i % per;
        if (!pos) return String(beat + 1);
        return pos % step ? '' : between[pos / step - 1] ?? '';
    });
}

/**
 * Teilt einen Zupfschritt in angeschlagene Finger (vor dem x) und abgedämpfte (dahinter, nur klein).
 * @param {string} step Schritt, z. B. "pxima"
 * @returns {?{struck: string[], damped: string[]}} Buchstaben; null, wenn ungültig (unbekannter Buchstabe, ein Finger
 *   doppelt, mehr als ein x, ein x ohne Finger dahinter, ein großer Finger hinter dem x)
 */
function splitStep(step) {
    if (step === '.') return {struck: [], damped: []};
    const [head, tail, ...rest] = step.split('x');
    if (rest.length || tail === '' || (!head && tail === undefined)) return null;
    const struck = [...head];
    const damped = [...(tail ?? '')];
    const fingers = [...struck.map(c => c.toLowerCase()), ...damped];
    if (fingers.some(c => !PICK_STRINGS[c]) || new Set(fingers).size !== fingers.length) return null;
    return {struck, damped};
}

/**
 * Angeschlagene Töne eines Zupfschritts.
 * @param {string} step Schritt, z. B. "pa"; "." = klingen lassen, "xima" bzw. "pxima" = diese Saiten abdämpfen
 * @returns {?PickNote[]} leer bei "." und ohne Anschlag vor dem x; null, wenn der Schritt ungültig ist (splitStep())
 */
export function parseStep(step) {
    const parts = splitStep(step);
    if (!parts) return null;
    return parts.struck.map(c => {
        const finger = c.toLowerCase();
        return {finger, string: PICK_STRINGS[finger], accent: c !== finger};
    });
}

/**
 * Abgedämpfte Saiten je Schritt, als Finger: die hinter dem x.
 * @param {string[]} tokens Schritte des Patterns
 * @returns {string[][]} je Schritt die Finger
 */
export function dampedFingers(tokens) {
    return tokens.map(t => splitStep(t)?.damped ?? []);
}

/**
 * Finger, die ein Picking Pattern benutzt: angeschlagen oder abgedämpft, betonte (groß) wie unbetonte.
 * @param {string} [steps] Schritte des Patterns
 * @returns {Set<string>} Finger (p, q, i, m, a)
 */
export function pickFingers(steps) {
    return new Set((steps ?? '').trim().split(/\s+/).filter(Boolean).flatMap(t => {
        const parts = splitStep(t);
        return parts ? [...parts.struck.map(c => c.toLowerCase()), ...parts.damped] : [];
    }));
}

/**
 * Ob ein Pattern beide Bässe benutzt (p und q, angeschlagen oder abgedämpft): Sein Raster hat dann zwei Bass-Zeilen.
 * @param {Pattern} pattern Pattern
 * @returns {boolean} nur bei Picking Patterns möglich
 */
export function usesBothBasses(pattern) {
    const fingers = pickFingers(pattern.steps);
    return pattern.technique === 'picking' && fingers.has('p') && fingers.has('q');
}

/**
 * Schritt in fester Schreibweise: Buchstaben von tief nach hoch (p q i m a), betonte groß, abgedämpfte hinter dem x.
 * @param {PickNote[]} notes angeschlagene Töne
 * @param {string[]} [damped] abgedämpfte Saiten als Finger
 * @returns {string} z. B. "pa", "pxima"; ohne beides "."
 */
export function formatStep(notes, damped = []) {
    const order = Object.keys(PICK_STRINGS);
    const sorted = list => [...list].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const struck = [...notes].sort((a, b) => order.indexOf(a.finger) - order.indexOf(b.finger))
        .map(n => n.accent ? n.finger.toUpperCase() : n.finger).join('');
    return `${struck}${damped.length ? `x${sorted(damped).join('')}` : ''}` || '.';
}

/**
 * Betonungen je Rasterplatz: Strumming Patterns großes Zeichen, Picking Patterns ein großer Finger im Schritt.
 * @param {Pattern|DerivedPattern} pattern Pattern
 * @returns {boolean[]}
 */
export function patternAccents(pattern) {
    const tokens = 'tokens' in pattern ? pattern.tokens : patternTokens(pattern);
    return tokens.map(t => pattern.technique === 'strumming' ? t !== '.' && t === t.toUpperCase()
        : !!parseStep(t)?.some(n => n.accent));
}

/**
 * Prüft ein Pattern (beim Eintippen; der Server prüft nur Felder und Typen).
 * @param {Pattern} pattern Pattern
 * @returns {string} Fehlermeldung, leer, wenn es passt
 */
export function patternError(pattern) {
    if (!TECHNIQUES[pattern.technique]) return 'Technik fehlt (Strumming oder Picking Pattern).';
    if (!parseTimeSignature(pattern.timeSignature)) return 'Taktart ungültig, z. B. 4/4.';
    const slots = patternSlots(pattern);
    if (!GRIDS.includes(pattern.grid) || !slots) return 'Raster passt nicht zur Taktart.';
    const tokens = patternTokens(pattern);
    if (tokens.length !== slots) return `${slots} Rasterplätze nötig, ${tokens.length} angegeben.`;
    if (pattern.technique === 'strumming') {
        if (tokens.some(t => !'duxDUX.'.includes(t))) return 'Strumming Patterns nur aus d, u, x (groß = betont) und Punkt.';
    } else {
        const bad = tokens.find(t => !parseStep(t));
        if (bad) return `„${bad}“: nur p, q, i, m, a (groß = betont, ohne Leerzeichen zugleich), . oder x mit den `
            + 'abgedämpften Saiten dahinter (xqima).';
    }
    return '';
}

/**
 * Kurzschreibweise eines Patterns, z. B. "D.DU.UDU" bzw. "B 3 B2 2 …".
 * @param {Pattern|DerivedPattern} pattern Pattern
 * @returns {string}
 */
export function patternNotation(pattern) {
    const tokens = 'tokens' in pattern ? pattern.tokens : patternTokens(pattern);
    return pattern.technique === 'strumming' ? tokens.join('') : tokens.join(' ');
}

/**
 * Zeichen im gröbsten Raster, das sie tragen: Sechzehntel, deren Plätze zwischen den Achteln alle leer sind ("."),
 * werden Achtel.
 * @param {string[]} tokens Zeichen
 * @param {number} grid Raster
 * @returns {{tokens: string[], grid: number}}
 */
function coarsest(tokens, grid) {
    return grid === 16 && tokens.every((t, i) => i % 2 === 0 || t === '.')
        ? {tokens: tokens.filter((_, i) => i % 2 === 0), grid: 8} : {tokens, grid};
}

/**
 * Wie gut zwei Plätze übereinstimmen. Strumming: gleich oder nicht. Picking: Anteil gemeinsamer Finger an allen
 * Fingern der beiden Schritte ("qim" gegen "qima" ¾); ohne Finger ("." klingen lassen, "x" Pause) zählt nur dasselbe
 * Zeichen.
 * @param {string} a Zeichen bzw. Schritt (klein)
 * @param {string} b Zeichen bzw. Schritt (klein)
 * @param {boolean} picking Picking Pattern
 * @returns {number} 0 … 1
 */
function slotSimilarity(a, b, picking) {
    if (a === b) return 1;
    if (!picking) return 0;
    const x = new Set((parseStep(a) ?? []).map(n => n.finger));
    const y = new Set((parseStep(b) ?? []).map(n => n.finger));
    const both = [...x].filter(f => y.has(f)).length;
    const all = new Set([...x, ...y]).size;
    return all ? both / all : 0;
}

/**
 * Wie gut zwei Patterns übereinstimmen: Mittel der Plätze (slotSimilarity(), ohne Betonung) im gröbsten gemeinsamen
 * Raster. So zählen bei zwei Achtel-Patterns nur die acht echten Plätze, nicht die leeren Sechzehntel dazwischen;
 * nur wenn eins Sechzehntel braucht, wird das andere darauf gebracht. Andere Technik, Taktart oder Zahl der Takte
 * ergibt 0.
 * @param {Pattern|DerivedPattern} a Pattern
 * @param {Pattern|DerivedPattern} b Pattern
 * @returns {number} 0 … 1
 */
export function similarity(a, b) {
    if (a.technique !== b.technique || a.timeSignature !== b.timeSignature || patternBars(a) !== patternBars(b)) return 0;
    // Ohne Betonung verglichen: Sie ist Ausdruck, kein anderes Pattern.
    const plain = p => coarsest(('tokens' in p ? p.tokens : patternTokens(p)).map(t => t.toLowerCase()), p.grid);
    const pa = plain(a);
    const pb = plain(b);
    const grid = Math.max(pa.grid, pb.grid);
    const spread = p => p.grid === grid ? p.tokens : p.tokens.flatMap(t => [t, '.']);
    const x = spread(pa);
    const y = spread(pb);
    if (!x.length || x.length !== y.length) return 0;
    const picking = a.technique === 'picking';
    return x.reduce((sum, t, i) => sum + slotSimilarity(t, y[i], picking), 0) / x.length;
}

/**
 * Ob ein Rasterplatz nach seiner Lage ein Aufschlag ist: jeder zweite, wenn das Raster feiner als die Zählzeit ist. Sonst
 * liegt jeder Platz auf einer Zählzeit (Achtel in 6/8) und ist ein Abschlag.
 * @param {number} slot Rasterplatz
 * @param {number} grid Raster (8 oder 16)
 * @param {number} den Nenner der Taktart
 * @returns {boolean}
 */
export function isUpSlot(slot, grid, den) {
    return grid > den && slot % 2 === 1;
}

/**
 * Leitet aus einem Takt das Pattern ab: Rasterplatz je Anschlag, Richtung aus dem Anschlagzeichen (sd/su; ein Brush
 * zählt nicht), ohne Zeichen nach der Lage (isUpSlot()); betonte Noten ergeben Großbuchstaben.
 * Gezupft: Finger nach der festen Regel aus der Saite (Basssaiten 4–6 Daumen, die tiefste im Takt p, andere q;
 * g-Saite i, b-Saite m, e-Saite a), Pausen auf einem Rasterplatz als x.
 * @param {Bar} bar Takt (aus frisch eingelesenen Noten)
 * @param {'strumming'|'picking'} [technique] Technik; ohne Angabe nach der Zahl der Töne je Anschlag
 * @param {boolean} [onGrid] nur die Anschläge auf dem Sechzehntelraster, die anderen (32tel, Triolennoten,
 *   Verzierungen) fallen weg
 * @returns {?DerivedPattern} null bei leerem Takt oder Anschlägen außerhalb des Rasters (z. B. Triolennoten)
 */
export function deriveBar(bar, technique, onGrid = false) {
    const voice = bar.voices[0];
    if (!voice) return null;
    const hits = timeline(voice).filter(e => e.end > e.start && !e.beat.isRest && e.beat.notes.length
        && !e.beat.notes.every(n => n.isTieDestination) && (!onGrid || e.start % (WHOLE_TICKS / 16) === 0));
    if (!hits.length) return null;
    const strings = bar.staff.tuning.length;
    technique ??= hits.reduce((sum, e) => sum + e.beat.notes.length, 0) / hits.length >= STRUM_MIN_NOTES
        ? 'strumming' : 'picking';
    const mb = bar.masterBar;
    const timeSignature = `${mb.timeSignatureNumerator}/${mb.timeSignatureDenominator}`;
    const grid = GRIDS.find(g => slotCount(timeSignature, g) && hits.every(e => e.start % (WHOLE_TICKS / g) === 0));
    if (!grid) return null;
    const slotTicks = WHOLE_TICKS / grid;
    const slots = slotCount(timeSignature, grid);
    const tokens = Array(slots).fill('.');
    // Gitarristische Saitennummer (1 = hohe e-Saite); alphaTab zählt von der tiefsten Saite aus.
    const guitarString = note => strings - note.string + 1;
    const bass = Math.max(...hits.flatMap(e => e.beat.notes.map(guitarString)));
    for (const {beat, start} of hits) {
        const slot = start / slotTicks;
        if (slot >= slots) continue;
        const accent = beat.notes.some(n => n.accentuated);
        if (technique === 'strumming') {
            // Richtung nur aus dem Anschlagzeichen (sd/su): Ein Brush (Arpeggio) sagt, wie der Akkord aufgefächert
            // klingt, nicht, wohin die Schlaghand geht (Guitar-Pro-Transkriptionen haben z. B. Brush ab auf einem
            // "und").
            const sign = beat.notes.every(n => n.isDead) ? 'x' : beat.pickStroke === DOWN ? 'd' : beat.pickStroke === UP ? 'u'
                : isUpSlot(slot, grid, mb.timeSignatureDenominator) ? 'u' : 'd';
            tokens[slot] = accent ? sign.toUpperCase() : sign;
        } else {
            // Finger nach der festen Regel: Basssaiten (4–6) Daumen, tiefste im Takt p, andere q; g i, b m, e a.

            /** @type {Map<string, PickNote>} */
            const notes = new Map();
            for (const note of beat.notes) {
                const g = guitarString(note);
                const finger = g >= 4 ? (g === bass ? 'p' : 'q') : ['a', 'm', 'i'][g - 1];
                const known = notes.get(finger);
                notes.set(finger, {
                    finger,
                    string: PICK_STRINGS[finger],
                    accent: !!note.accentuated || !!known?.accent
                });
            }
            tokens[slot] = formatStep([...notes.values()]);
        }
    }
    // Gezupft: eine Pause, die auf einem Rasterplatz beginnt und vor dem nächsten Anschlag liegt, dämpft die Saiten, die
    // zuletzt angeschlagen wurden (ohne Anschlag davor den Bass), sonst klingt der Ton weiter (".").
    if (technique === 'picking') {
        for (const {beat, start, end} of timeline(voice)) {
            const slot = start / slotTicks;
            if (!(end > start && beat.isRest && Number.isInteger(slot) && slot < slots && tokens[slot] === '.')) continue;
            const before = tokens.slice(0, slot).map(t => parseStep(t) ?? []).findLast(notes => notes.length);
            tokens[slot] = formatStep([], before ? before.map(n => n.finger) : ['p']);
        }
    }
    return {technique, timeSignature, grid, tokens};
}

/**
 * Strumming Pattern eines Takts mit eigener Unterteilung je Zählzeit (nur zum Ansehen, "Metrum umschreiben").
 * @typedef {Object} BeatPattern
 * @property {'strumming'} technique Technik
 * @property {string} timeSignature Taktart
 * @property {number} grid Raster, fein genug für alle Zählzeiten (z. B. 12 bei 4/4 nur mit Triolen)
 * @property {string} strokes ein Zeichen je Rasterplatz
 * @property {string[]} counts Zählzeiten je Rasterplatz (leer: nichts), ternär "1 + +"
 * @property {{slot: number, span: number}[]} triplets ternär gespielte Zählzeiten: Anfang und Länge in Rasterplätzen
 */

/**
 * Woraus die gebräuchlichen Taktarten zusammengesetzt sind (docs/Musiktheorie.md): Zählzeiten je Gruppe. Bei mehreren
 * Möglichkeiten die erste der Tabelle.
 * @type {Object<string, number[]>}
 */
const METER_GROUPS = {
    '2/2': [2], '2/4': [2], '3/4': [3], '4/4': [2, 2], '5/4': [3, 2], '6/4': [2, 2, 2], '7/4': [2, 2, 3], '3/8': [3],
    '5/8': [3, 2], '6/8': [3, 3], '7/8': [2, 2, 3], '9/8': [3, 3, 3], '12/8': [3, 3, 3, 3],
};

/**
 * Betonungsmuster einer Taktart: Jede Gruppe (METER_GROUPS) beginnt betont.
 * @param {string} timeSignature Taktart, z. B. "6/4"
 * @param {boolean} [threes] 6/4 als 3/4 + 3/4 statt 4/4 + 2/4
 * @returns {string} je Zählzeit S (Haupt-), M (Nebenbetonung) oder L (unbetont); bei einer ungebräuchlichen Taktart nur
 *   die 1
 */
export function meterAccents(timeSignature, threes = false) {
    const groups = threes && timeSignature === '6/4' ? [3, 3] : METER_GROUPS[timeSignature] ?? [1];
    return groups.map((size, i) => (i ? 'M' : 'S') + 'L'.repeat(size - 1)).join('');
}

/** Unterteilungen einer Zählzeit, die gröbsten zuerst, mit den Zählzeiten ('#': die Zahl). @type {[number, string[]][]} */
const DIVISIONS = [[1, ['#']], [2, ['#', '+']], [3, ['#', '+', '+']], [4, ['#', 'e', '+', 'a']],
    [6, ['#', '', '+', '', '+', '']]];

/** Anschlagrichtung je Platz einer Unterteilung einer Zählzeit; Triole ab, auf, auf. @type {Object<number, string>} */
const DIVISION_STROKES = {1: 'd', 2: 'du', 3: 'duu', 4: 'dudu', 6: 'dududu'};

/**
 * Pattern eines Takts mit eigener Unterteilung je Zählzeit (BeatPattern): so grob, wie die Anschläge es erlauben. Feinere
 * Anschläge (32tel) fallen weg. Zählzeiten ohne Unterteilung zählen ternär, wenn es die anderen alle sind.
 * @param {Bar} bar Takt (aus frisch eingelesenen Noten)
 * @returns {?BeatPattern} null ohne ternäre Zählzeit oder ohne Anschlag
 */
export function beatPattern(bar) {
    const mb = bar.masterBar;
    const {timeSignatureNumerator: num, timeSignatureDenominator: den} = mb;
    const beatTicks = WHOLE_TICKS / den;
    const near = x => Math.abs(x - Math.round(x)) < 1e-3;
    const voice = bar.voices[0];
    const hits = voice ? timeline(voice).filter(e => e.end > e.start && !e.beat.isRest && e.beat.notes.length
        && !e.beat.notes.every(n => n.isTieDestination)) : [];
    if (!hits.length) return null;
    const beats = Array.from({length: num}, (_, i) => {
        const inside = hits.filter(e => e.start > i * beatTicks - 0.5 && e.start < (i + 1) * beatTicks - 0.5)
            .map(e => ({at: e.start / beatTicks - i, beat: e.beat}));
        const division = DIVISIONS.find(([d]) => inside.every(h => near(h.at * d)))?.[0] ?? 4;
        return {division, hits: inside.filter(h => near(h.at * division))};
    });
    const ternary = b => b.division % 3 === 0;
    if (!beats.some(ternary)) return null;
    const plain = beats.every(b => b.division === 1 || ternary(b)) ? 3 : 2;
    for (const b of beats) if (b.division === 1) Object.assign(b, {division: plain, hit: false});
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    const per = beats.reduce((all, b) => all * b.division / gcd(all, b.division), 1);
    const strokes = Array(num * per).fill('.');
    const counts = Array(num * per).fill('');
    const triplets = [];
    beats.forEach((b, i) => {
        const labels = DIVISIONS.find(([d]) => d === b.division)[1];
        labels.forEach((label, k) => {
            counts[i * per + k * per / b.division] = label === '#' ? String(i + 1) : label;
        });
        if (ternary(b) && b.hit !== false) triplets.push({slot: i * per, span: per});
        for (const {at, beat} of b.hits) {
            const k = Math.round(at * b.division);
            const sign = beat.notes.every(n => n.isDead) ? 'x' : DIVISION_STROKES[b.division][k];
            strokes[i * per + k * per / b.division] = beat.notes.some(n => n.accentuated) ? sign.toUpperCase() : sign;
        }
    });
    return {technique: 'strumming', timeSignature: `${num}/${den}`, grid: den * per, strokes: strokes.join(''), counts, triplets};
}

/**
 * Akkordwechsel des Songs in zeitlicher Folge, aus der Akkordspur (chordsTrack()).
 * @param {Score} score Noten (frisch eingelesen, mit Abspielzeiten)
 * @returns {{tick: number, name: string, chord: Chord}[]}
 */
export function chordTimeline(score) {
    const track = chordsTrack(score);
    if (!track) return [];

    /** @type {{tick: number, name: string, chord: Chord}[]} */
    const events = [];
    for (const staff of track.staves) for (const bar of staff.bars) for (const voice of bar.voices) {
        for (const beat of voice.beats) {
            const chord = /** @type {?Chord} */ (beat.chordId ? staff.chords?.get(beat.chordId) ?? null : null);
            if (chord) events.push({tick: bar.masterBar.start + beat.playbackStart, name: chord.name, chord});
        }
    }
    return events.sort((a, b) => a.tick - b.tick);
}

/**
 * Griff für einen Akkordwechsel: der Griff aus den Noten, sonst der Standardgriff des Katalogs.
 * @param {{name: string, chord: Chord}} event Akkordwechsel
 * @param {Object<string, string[]>} chordCatalog Akkord-Katalog
 * @returns {?number[]} Bünde von der tiefen E-Saite aus (-1 = nicht gespielt); null ohne sechssaitigen Griff
 */
export function gripFor(event, chordCatalog) {
    const own = event.chord.strings;
    if (own.length === 6 && own.some(f => f >= 0)) return [...own].reverse();
    const grip = chordCatalog?.[chordKey(event.name)]?.[0];
    const frets = grip ? parseGrip(grip) : null;
    return frets?.length === 6 ? frets : null;
}

/**
 * Saite (gitarristisch, 1 = hohe e-Saite) eines Tons im Picking Pattern für einen Griff.
 * @param {string} string "1", "2", "3", "B" oder "B2"
 * @param {number[]} frets Griff von der tiefen E-Saite aus
 * @returns {?number} null, wenn die Saite im Griff nicht gespielt wird
 */
function pickString(string, frets) {
    const plays = g => frets[6 - g] >= 0;
    const bass = [6, 5, 4, 3].find(plays) ?? 6;
    // Wechselbass: bei Bass auf der 6. Saite die 4. (wie beim Travis-Picking), sonst die nächsthöhere gegriffene.
    const alternate = (bass === 6 && plays(4) ? 4 : [bass - 1, bass - 2].find(g => g >= 3 && plays(g))) ?? bass;
    const g = string === 'B' ? bass : string === 'B2' ? alternate : Number(string);
    return plays(g) ? g : null;
}

/**
 * Schreibt ein Pattern in einen Takt (erste Stimme, weitere fallen weg): je Anschlag ein Schlag mit dem Griff des dann
 * klingenden Akkords, so lange bis zum nächsten Anschlag (bei krummen Längen angebunden). Ohne Akkord Pausen.
 * Betonte Anschläge bekommen einen Akzent, Zupftöne ihren Finger als Fingersatz. Beginnt der Takt ohne Anschlag und
 * klingt der letzte Anschlag des Takts davor noch (ringing), wird er bis zum ersten Anschlag übergebunden statt Pause.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Bar} bar Takt einer sechssaitigen Spur
 * @param {Pattern} pattern Pattern (Taktart wie der Takt)
 * @param {function(number): ?number[]} gripAt Griff zum Tick im Takt
 * @param {?Beat} [ringing] letzter Schlag des Takts davor (nur Töne, die nicht gedämpft sind, klingen weiter)
 * @returns {void}
 */
export function fillBar(alphaTab, bar, pattern, gripAt, ringing = null) {
    const {model} = alphaTab;
    const tokens = patternTokens(pattern);
    const strum = pattern.technique === 'strumming';
    const slotTicks = WHOLE_TICKS / pattern.grid;
    const strings = bar.staff.tuning.length;
    const voice = new model.Voice();
    const starts = tokens.map((t, i) => t === '.' ? -1 : i).filter(i => i >= 0);

    /** @type {{from: number, to: number, slot: number}[]} Abschnitte des Takts in Rasterplätzen, slot -1 = Pause */
    const spans = [];
    if (!starts.length || starts[0] > 0) spans.push({from: 0, to: starts[0] ?? tokens.length, slot: -1});
    starts.forEach((slot, k) => spans.push({from: slot, to: starts[k + 1] ?? tokens.length, slot}));
    const held = ringing?.isRest === false ? ringing.notes.filter(n => !n.isDead) : [];
    for (const {from, to, slot} of spans) {
        if (slot < 0 && from === 0 && held.length) {
            for (const {duration, dots} of splitTicks(to * slotTicks) ?? [{duration: pattern.grid, dots: 0}]) {
                const beat = new model.Beat();
                beat.duration = duration;
                beat.dots = dots;
                for (const {string, fret} of held) {
                    const note = new model.Note();
                    note.string = string;
                    note.fret = fret;
                    note.isTieDestination = true;
                    beat.addNote(note);
                }
                voice.addBeat(beat);
            }
            continue;
        }
        const frets = slot >= 0 ? gripAt(from * slotTicks) : null;
        const token = tokens[slot] ?? '.';
        const sign = token.toLowerCase();

        /** @type {{g: number, finger: number, accent: boolean}[]} */
        let played = [];
        if (frets && strum) {
            played = [6, 5, 4, 3, 2, 1].filter(g => frets[6 - g] >= 0)
                .map(g => ({g, finger: -1, accent: token !== sign}));
        } else if (frets) {
            played = (parseStep(token) ?? []).map(n => ({
                g: pickString(n.string, frets), finger: FINGER_VALUES[n.finger],
                accent: n.accent
            })).filter(n => n.g !== null);
        }
        const parts = splitTicks((to - from) * slotTicks) ?? [{duration: pattern.grid, dots: 0}];
        parts.forEach(({duration, dots}, k) => {
            const beat = new model.Beat();
            beat.duration = duration;
            beat.dots = dots;
            for (const {g, finger, accent} of played) {
                const note = new model.Note();
                note.string = strings - g + 1;
                note.fret = sign === 'x' ? 0 : frets[6 - g];
                note.isDead = sign === 'x';
                if (k) {
                    note.isTieDestination = true;
                } else {
                    if (accent) note.accentuated = model.AccentuationType.Normal;
                    if (finger >= 0) note.rightHandFinger = finger;
                }
                beat.addNote(note);
            }
            if (!k && played.length && strum) {
                const up = sign === 'u' || (sign === 'x' && isUpSlot(slot, pattern.grid, bar.masterBar.timeSignatureDenominator));
                beat.pickStroke = up ? model.PickStroke.Up : model.PickStroke.Down;
            }
            voice.addBeat(beat);
        });
    }
    bar.voices.splice(0);
    bar.addVoice(voice);
}
