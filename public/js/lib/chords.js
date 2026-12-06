/**
 * Akkorde und Griffe: Schlüssel und Schreibweise der Griffe, Transponieren von Akkordnamen und Tonarten,
 * Tonart-Erkennung, ein Griffbild je Akkordname (normalizeChords()).
 *
 * Der Akkord-Katalog (api/chords.php) ordnet jedem Akkordnamen (kleingeschrieben, z. B. "c", "f#m", "d/f#") seine
 * Griffe in Standard-Tuning zu. Der erste Griff ist der Standard: der in den Songs häufigste. Ein Griff ist ein
 * String von der tiefen E-Saite aus, "x" für nicht gespielt, z. B. "x32010" (C). Liegt ein Bund über 9, sind die
 * Saiten mit "-" getrennt, z. B. "x-10-12-12-12-10".
 *
 * In den Noten zeigt jede Spur je Akkordname genau ein Griffbild, und zwar das des Katalogs. Nur Akkorde, die
 * der Katalog nicht kennt (oder Spuren in anderem Tuning), behalten ihren Griff aus der Datei.
 */

import {barreOf} from './chordgrips.js';
import {parseChord} from './chordtheory.js';

/** @typedef {import('../../../types/alphatab').model.Score} Score */
/** @typedef {import('../../../types/alphatab').model.Staff} Staff */
/** @typedef {import('../../../types/alphatab').model.Chord} Chord */
/** @typedef {typeof import('../../../types/alphatab')} AlphaTabModule */

/**
 * Akkord-Katalog: Akkordname (klein) → Griffe, Standardgriff zuerst.
 * @typedef {Object<string, string[]>} ChordCatalog
 */

/** Abstände der Saiten zur tiefen E-Saite in Halbtönen bei Standard-Tuning (E A D G H E, tiefe E zuerst). */
const STANDARD_INTERVALS = [0, 5, 10, 15, 19, 24];

/** Ab so vielen gespielten Saiten gilt ein Griff als echter Griff und nicht als Bruchstück einer Melodie. */
const MIN_PLAYED_STRINGS = 3;

/** Höchster Bund, der noch ab dem 1. Bund gezeichnet wird; darüber beginnt das Griffbild beim tiefsten Bund. */
const MAX_FRET_FROM_NUT = 4;

/**
 * Schlüssel eines Akkordnamens im Katalog.
 * @param {string} name Akkordname aus den Noten, z. B. "F#m"
 * @returns {string} z. B. "f#m"
 */
export function chordKey(name) {
    return name.trim().toLowerCase();
}

/**
 * Liest einen Griff.
 * @param {string} grip z. B. "x32010" oder "x-10-12-12-12-10"
 * @returns {number[]} Bünde von der tiefen E-Saite aus, -1 = nicht gespielt
 */
export function parseGrip(grip) {
    const parts = grip.includes('-') ? grip.split('-') : [...grip];
    return parts.map(f => f === 'x' ? -1 : Number(f));
}

/**
 * Schreibt einen Griff.
 * @param {number[]} frets Bünde von der tiefen E-Saite aus, -1 = nicht gespielt
 * @returns {string} z. B. "x32010"
 */
export function formatGrip(frets) {
    const parts = frets.map(f => f < 0 ? 'x' : String(f));
    return parts.join(frets.some(f => f > 9) ? '-' : '');
}

/**
 * Griff eines alphaTab-Akkords. alphaTab zählt die Saiten von der hohen e-Saite aus.
 * @param {Chord} chord Akkord
 * @returns {string} Griff von der tiefen E-Saite aus
 */
export function gripOf(chord) {
    return formatGrip([...chord.strings].reverse());
}

/**
 * Anzahl der gespielten Saiten eines Griffs.
 * @param {string} grip Griff
 * @returns {number} gespielte Saiten
 */
export function playedStrings(grip) {
    return parseGrip(grip).filter(f => f >= 0).length;
}

/**
 * Prüft, ob ein Notensystem sechs Saiten im Standard-Tuning hat (auch eine Oktave versetzt).
 * @param {Staff} staff Notensystem
 * @returns {boolean} true, wenn der Katalog für dieses Notensystem gilt
 */
export function isStandardTuning(staff) {
    const tuning = [...staff.tuning].reverse();
    return tuning.length === STANDARD_INTERVALS.length
        && tuning.every((pitch, i) => pitch - tuning[0] === STANDARD_INTERVALS[i]);
}

/**
 * Bund, bei dem das Griffbild beginnt.
 * @param {number[]} frets Bünde von der tiefen E-Saite aus
 * @returns {number} 1 für Griffe bis zum 4. Bund, sonst der tiefste gegriffene Bund
 */
export function diagramFirstFret(frets) {
    const fretted = frets.filter(f => f > 0);
    if (!fretted.length || Math.max(...fretted) <= MAX_FRET_FROM_NUT) return 1;
    return Math.min(...fretted);
}

/**
 * Bund eines Barrés (ein Finger über mehrere Saiten), Regeln siehe barreOf() in chordgrips.js (F 133211, Bm x24432,
 * F#m xx4222). alphaTab zeichnet den Balken von der ersten bis zur letzten Saite in diesem Bund.
 * @param {number[]} frets Bünde von der tiefen E-Saite aus
 * @returns {?number} Bund, null ohne Barré
 */
export function barreFret(frets) {
    return barreOf(frets)?.fret ?? null;
}

/**
 * Wählt das Griffbild eines Akkords: den Standardgriff des Katalogs, sonst den meistgenutzten echten Griff aus
 * der Datei; mit preferOwn umgekehrt (auf der Bearbeitungsseite gesetzte Griffe gelten).
 * @param {string} name Akkordname
 * @param {Map<string, number>} ownGrips Griffe aus der Datei mit Anzahl der Schläge
 * @param {?ChordCatalog} chordCatalog Katalog, null für Notensysteme in anderem Tuning
 * @param {boolean} [preferOwn] eigener Griff vor dem des Katalogs
 * @returns {?string} Griff, null, wenn es keinen echten Griff gibt
 */
export function chooseGrip(name, ownGrips, chordCatalog, preferOwn = false) {
    const known = chordCatalog?.[chordKey(name)]?.[0];
    const own = [...ownGrips].filter(([grip]) => playedStrings(grip) >= MIN_PLAYED_STRINGS).sort((a, b) => b[1] - a[1]);
    if (preferOwn && own.length) return own[0][0];
    return known ?? own[0]?.[0] ?? null;
}

/** Tonhöhenklassen der Stammtöne (H und B für die deutsche bzw. englische Schreibweise). */
const NOTE_CLASSES = {c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11, h: 11};

/** Stufen einer Dur-Tonleiter in Halbtönen über dem Grundton. */
const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];

/** So viel besser (Anteil passender Töne, Akkorde und Noten zusammen) muss eine Tonart passen, damit sie gilt. */
const KEY_MIN_GAIN = 0.05;

/** So viel schlechter als die beste darf die Tonart des Schlussakkords passen und wird trotzdem genommen. */
const KEY_FINAL_CHORD_TOLERANCE = 0.1;

/**
 * Töne eines Akkordnamens (aus parseChord(), siehe chordtheory.js).
 * @param {string} name Akkordname, z. B. "F#m7" oder "D/F#"
 * @param {number} [transpose=0] Halbtöne nach oben, z. B. der Capo (die Namen sind dann Griffnamen)
 * @returns {?{root: number, minor: boolean, tones: number[]}} Grundton und Töne als Tonhöhenklassen (0 = C),
 *   null bei unlesbarem Namen
 */
export function chordTones(name, transpose = 0) {
    const chord = parseChord(name);
    if (!chord) return null;
    const shift = pc => (pc + transpose % 12 + 12) % 12;
    return {root: shift(chord.root), minor: chord.minor, tones: chord.tones.map(shift)};
}

/** Namen der Grundtöne beim Transponieren, wie sie der Katalog führt (C#, D#, F#, G#, aber Bb). */
const ROOT_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

/**
 * Transponiert einen Akkordnamen, samt Basston ("D/F#" um 2 → "E/G#").
 * @param {string} name Akkordname, z. B. "F#m7"
 * @param {number} semitones Halbtöne nach oben (negativ nach unten)
 * @returns {string} transponierter Name; unlesbare Namen und 0 Halbtöne unverändert
 */
export function transposeChordName(name, semitones) {
    if (!(semitones % 12)) return name;
    const shift = (letter, sign) => {
        const pc = NOTE_CLASSES[letter.toLowerCase()] + (sign === '#' ? 1 : sign === 'b' ? -1 : 0);
        return ROOT_NAMES[((pc + semitones) % 12 + 24) % 12];
    };
    return name.replace(/^(\s*)([A-Ha-h])([#b]?)([^/]*)(?:\/([A-Ha-h])([#b]?))?/,
        (all, space, root, sign, quality, bass, bassSign) => space + shift(root, sign) + quality
            + (bass ? '/' + shift(bass, bassSign) : ''));
}

/**
 * Grundton der Dur-Tonart zu einer Vorzeichenzahl.
 * @param {number} keySignature Kreuze positiv, Bes negativ (wie bar.keySignature)
 * @returns {number} Tonhöhenklasse
 */
function majorTonic(keySignature) {
    return ((keySignature * 7) % 12 + 12) % 12;
}

/**
 * Verschiebt Vorzeichen um Halbtöne (D-Dur mit 2 Kreuzen um 2 nach oben: E-Dur mit 4). Dur und Moll verschieben sich
 * gleich, die Zahl gilt für die Dur-Tonart gleicher Vorzeichen.
 * @param {number} keySignature Kreuze positiv, Bes negativ (wie bar.keySignature)
 * @param {number} semitones Halbtöne nach oben (negativ nach unten)
 * @returns {number} neue Vorzeichenzahl mit möglichst wenigen Vorzeichen
 */
export function transposeKeySignature(keySignature, semitones) {
    return keySignatureOf(((majorTonic(keySignature) + semitones) % 12 + 12) % 12, false);
}

/**
 * Vorzeichenzahl einer Tonart, möglichst wenige Vorzeichen (Fis-Dur statt Ges-Dur nur bei Gleichstand nicht).
 * @param {number} tonic Grundton als Tonhöhenklasse
 * @param {boolean} minor Moll
 * @returns {number} -6 bis 6
 */
function keySignatureOf(tonic, minor) {
    const major = minor ? (tonic + 3) % 12 : tonic;
    for (let s = 0; s <= 6; s++) {
        if (majorTonic(s) === major) return s;
        if (majorTonic(-s) === major) return -s;
    }
    return 0;
}

/**
 * Dur- und Moll-Profil nach Krumhansl und Kessler: wie stark jede Stufe (Index = Halbtöne über dem Grundton) eine
 * Tonart bestätigt, gemessen an Hörern. Grundlage der Gegenprobe in analyzeKey().
 */
const KEY_PROFILES = {
    major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
    minor: [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
};

/**
 * Gewicht der Hinweise aus den Akkorden auf Dur oder Moll (siehe analyzeKey()): Schluss und Abschnittsanfänge zählen
 * doppelt, weil ein Song dort fast immer auf der Tonika steht.
 * @type {Object<KeyClueKind, number>}
 */
const KEY_CLUE_WEIGHTS = {last: 2, sections: 2, first: 1, time: 1, dominant: 1};

/** Sicher ist Dur oder Moll erst ab diesem Überhang der gewichteten Hinweise (höchstens 7). */
const KEY_CERTAIN_VOTE = 3;

/** Sicher ist die Gegenprobe erst, wenn ein Profil um so viel besser passt als das andere (Korrelation). */
const KEY_CERTAIN_MARGIN = 0.1;

/** Sicher sind andere Vorzeichen erst, wenn sie um so viel besser passen (Anteil Akkordtöne und Noten zusammen). */
const KEY_CERTAIN_GAIN = 0.1;

/**
 * Art eines Hinweises auf Dur oder Moll: Schlussakkord, erster Akkord, Akkorde an den Abschnittsanfängen, Spielzeit
 * der beiden Tonika-Akkorde, Dur-Dominante der Molltonart (z. B. E in a-Moll, mit dem Leitton Gis).
 * @typedef {'last'|'first'|'sections'|'time'|'dominant'} KeyClueKind
 */

/**
 * Ein Hinweis aus den Akkorden auf Dur oder Moll.
 * @typedef {Object} KeyClue
 * @property {KeyClueKind} kind Art
 * @property {?boolean} minor wofür er spricht: true Moll, false Dur, null keins von beiden (z. B. Schluss auf der
 *   Dominante)
 * @property {number} weight Gewicht (KEY_CLUE_WEIGHTS)
 */

/**
 * Ergebnis von analyzeKey().
 * @typedef {Object} KeyAnalysis
 * @property {{keySignature: number, minor: boolean}} current eingetragene Tonart (erster Takt)
 * @property {?{keySignature: number, minor: boolean}} suggested erkannte Tonart; null, wenn die Vorzeichen im Song
 *   wechseln oder es weder Akkorde noch Noten gibt
 * @property {boolean} certain ob die erkannte Tonart sicher ist und die eingetragene, wenn sie abweicht, nicht vertretbar
 */

/**
 * Terz eines Akkords.
 * @param {{root: number, tones: number[]}} chord Akkord (chordTones())
 * @returns {?boolean} true kleine, false große Terz, null ohne Terz (Powerchord, sus)
 */
function minorThird(chord) {
    if (chord.tones.includes((chord.root + 4) % 12)) return false;
    return chord.tones.includes((chord.root + 3) % 12) ? true : null;
}

/**
 * Korrelation (Pearson) zweier gleich langer Zahlenreihen.
 * @param {number[]} a Reihe
 * @param {number[]} b Reihe
 * @returns {number} -1 bis 1; 0, wenn eine Reihe konstant ist
 */
function correlation(a, b) {
    const mean = v => v.reduce((s, x) => s + x, 0) / v.length;
    const ma = mean(a), mb = mean(b);
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < a.length; i++) {
        num += (a[i] - ma) * (b[i] - mb);
        da += (a[i] - ma) ** 2;
        db += (b[i] - mb) ** 2;
    }
    return da && db ? num / Math.sqrt(da * db) : 0;
}

/**
 * Erkennt die Tonart eines Songs in zwei Schritten und prüft das Ergebnis gegen.
 *
 * 1. Vorzeichen: die Tonleiter, in die Akkorde (klingend, also mit Capo gerechnet) und Töne am besten passen. Grundton
 *    ist der des Schlussakkords, wenn seine Tonleiter kaum schlechter passt (A-Dur mit G-Akkord, also A-Mixolydisch,
 *    wird A-Dur, nicht D-Dur). Die eingetragenen Vorzeichen bleiben, wenn die erkannten nicht deutlich besser passen.
 * 2. Dur oder Moll (C-Dur oder a-Moll haben dieselben Vorzeichen): Hinweise aus den Akkorden, gewichtet
 *    (KEY_CLUE_WEIGHTS): Schlussakkord, erster Akkord, Akkorde an den Abschnittsanfängen, Spielzeit der beiden
 *    Tonika-Akkorde, Dur-Dominante der Molltonart. Ein Akkord ohne Terz (A5) zählt für die Tonika seines Grundtons.
 *    Stehen die Hinweise unentschieden oder gibt es keine Akkorde, entscheidet die Gegenprobe.
 * 3. Gegenprobe aus den Noten allein, ohne Akkordnamen: Die Verteilung der Töne (nach Dauer) wird mit dem Dur- und
 *    dem Moll-Profil verglichen (KEY_PROFILES).
 *
 * Sicher (certain) ist das Ergebnis nur, wenn nichts für die eingetragene Tonart spricht: Die Hinweise der Akkorde
 * sind deutlich (KEY_CERTAIN_VOTE), keiner der doppelt zählenden (Schluss, Abschnittsanfänge) spricht dagegen, die
 * Gegenprobe sagt deutlich dasselbe (KEY_CERTAIN_MARGIN) und andere Vorzeichen passen deutlich besser
 * (KEY_CERTAIN_GAIN). Eine Abweichung ist trotzdem nicht immer ein Fehler: Blues, modale Songs und entlehnte Akkorde
 * passen zu keiner Tonart ganz.
 * @param {Score} score Noten
 * @returns {KeyAnalysis}
 */
export function analyzeKey(score) {
    /** @type {Staff[]} */
    const staves = score.tracks.flatMap(t => t.staves);
    const first = staves[0].bars[0];
    const current = {keySignature: first.keySignature, minor: first.keySignatureType === 1};
    const result = {current, suggested: null, certain: false};
    const signatures = new Set(staves.flatMap(st => st.bars.map(bar => `${bar.keySignature}/${bar.keySignatureType}`)));
    if (signatures.size !== 1) return result;

    // Akkorde der Spur mit den meisten Akkorden, in ihrer Reihenfolge, mit Anfang und Spielzeit.
    const chordCount = st => st.bars.reduce((n, bar) => n + bar.voices.reduce((m, v) => m + v.beats.filter(b => b.chordId).length, 0), 0);
    const chordStaff = staves.map(st => ({st, n: chordCount(st)})).reduce((a, b) => b.n > a.n ? b : a).st;
    const songEnd = score.masterBars.at(-1).start + score.masterBars.at(-1).calculateDuration();
    const chords = [];
    for (const bar of chordStaff.bars) for (const beat of bar.voices[0]?.beats ?? []) {
        const chord = beat.chordId ? chordStaff.chords?.get(beat.chordId) : null;
        const tones = chord ? chordTones(chord.name, chordStaff.capo) : null;
        if (tones) chords.push({...tones, start: bar.masterBar.start + beat.playbackStart});
    }
    chords.forEach((c, i) => {
        c.length = (chords[i + 1]?.start ?? songEnd) - c.start;
    });
    const notes = Array(12).fill(0);
    for (const staff of staves) for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
        for (const note of beat.notes) if (!note.isDead) notes[note.realValue % 12] += beat.playbackDuration;
    }
    const allNotes = notes.reduce((a, b) => a + b, 0);
    if (!chords.length && !allNotes) return result;

    // 1. Vorzeichen.
    const chordFit = s => chords.length ? chords.reduce((sum, c) => sum + c.tones.filter(pc => inScale(pc, s)).length
        / c.tones.length, 0) / chords.length : 0;
    const noteFit = s => allNotes ? notes.reduce((sum, d, pc) => sum + (inScale(pc, s) ? d : 0), 0) / allNotes : 0;
    const fit = s => chordFit(s) + noteFit(s);
    let best = current.keySignature;
    for (let s = -6; s <= 6; s++) if (fit(s) > fit(best) + 1e-9) best = s;
    const last = chords.at(-1);
    const final = last ? keySignatureOf(last.root, minorThird(last) === true) : best;
    const chosen = fit(final) >= fit(best) - KEY_FINAL_CHORD_TOLERANCE ? final : best;
    const gain = fit(chosen) - fit(current.keySignature);
    const keySignature = gain >= KEY_MIN_GAIN ? chosen : current.keySignature;

    // 2. Dur oder Moll: Tonika-Akkorde der beiden Tonarten mit diesen Vorzeichen.
    const majorRoot = majorTonic(keySignature), minorRoot = (majorRoot + 9) % 12;
    /** @returns {?boolean} true Moll-Tonika, false Dur-Tonika, null keine */
    const tonic = c => {
        const third = minorThird(c);
        if (c.root === majorRoot && third !== true) return false;
        return c.root === minorRoot && third !== false ? true : null;
    };
    /** @type {KeyClue[]} */
    const clues = [];
    const clue = (kind, minor) => clues.push({kind, minor, weight: KEY_CLUE_WEIGHTS[kind]});
    if (last) {
        clue('last', tonic(last));
        clue('first', tonic(chords[0]));
        // Akkord, der am Anfang jedes Abschnitts klingt.
        const starts = score.masterBars.filter(mb => mb.section).map(mb => chords.findLast(c => c.start <= mb.start))
            .filter(Boolean);
        const onMajor = starts.filter(c => tonic(c) === false).length, onMinor = starts.filter(c => tonic(c) === true).length;
        if (starts.length) clue('sections', onMajor === onMinor ? null : onMinor > onMajor);
        const time = minor => chords.filter(c => tonic(c) === minor).reduce((s, c) => s + c.length, 0);
        const timeMajor = time(false), timeMinor = time(true);
        clue('time', timeMajor === timeMinor ? null : timeMinor > timeMajor);
        if (chords.some(c => c.root === (minorRoot + 7) % 12 && minorThird(c) === false)) clue('dominant', true);
    }
    const vote = clues.reduce((s, c) => s + (c.minor === null ? 0 : c.minor ? c.weight : -c.weight), 0);

    // 3. Gegenprobe aus den Noten: Korrelation mit dem Moll- minus der mit dem Dur-Profil.
    const rotate = (profile, root) => notes.map((_, pc) => profile[(pc - root + 12) % 12]);
    const check = allNotes ? correlation(notes, rotate(KEY_PROFILES.minor, minorRoot))
        - correlation(notes, rotate(KEY_PROFILES.major, majorRoot)) : 0;
    const minor = vote ? vote > 0 : check > 0;
    result.suggested = {keySignature, minor};
    result.certain = Math.abs(vote) >= KEY_CERTAIN_VOTE
        && !clues.some(c => c.weight > 1 && c.minor !== null && c.minor !== minor)
        && (minor ? check : -check) >= KEY_CERTAIN_MARGIN
        && (keySignature === current.keySignature || gain >= KEY_CERTAIN_GAIN);
    return result;
}

/**
 * Ob ein Ton in der Dur-Tonleiter zu Vorzeichen liegt (und damit auch in der parallelen Molltonleiter).
 * @param {number} pc Tonhöhenklasse
 * @param {number} keySignature Kreuze positiv, Bes negativ
 * @returns {boolean}
 */
function inScale(pc, keySignature) {
    return MAJOR_SCALE.includes((pc - majorTonic(keySignature) + 12) % 12);
}

/**
 * Vereinheitlicht die Griffbilder: Jede Spur bekommt je angeschlagenem Akkordnamen genau einen Akkord mit
 * sichtbarem Griffbild (siehe chooseGrip()), samt Barré (siehe barreFret()); ungenutzte Akkorde fallen weg. Aus GP
 * kommen oft mehrere Akkorde gleichen Namens, teils Bruchstücke oder ausgeblendet; alphaTex unterscheidet sie ohnehin
 * nur nach dem Namen.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @param {ChordCatalog} chordCatalog Akkord-Katalog
 * @param {boolean} [preferOwn] eigene Griffe vor denen des Katalogs (Bearbeitungsseite, siehe chooseGrip())
 * @returns {void}
 */
export function normalizeChords(alphaTab, score, chordCatalog, preferOwn = false) {
    for (const track of score.tracks) for (const staff of track.staves) {
        /** @type {Map<string, Map<string, number>>} */
        const used = new Map();
        const beats = [];
        for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
            const chord = beat.chordId ? staff.chords?.get(beat.chordId) : null;
            if (!chord) continue;
            const grips = used.get(chord.name) ?? new Map();
            used.set(chord.name, grips);
            if (chord.strings.length) grips.set(gripOf(chord), (grips.get(gripOf(chord)) ?? 0) + 1);
            beats.push([beat, chord.name]);
        }
        staff.chords = new Map();
        for (const [name, grips] of used) {
            const chord = new alphaTab.model.Chord();
            chord.name = name;
            const grip = chooseGrip(name, grips, isStandardTuning(staff) ? chordCatalog : null, preferOwn);
            const frets = grip ? parseGrip(grip) : [];
            chord.strings = [...frets].reverse();
            chord.firstFret = diagramFirstFret(frets);
            const barre = barreFret(frets);
            chord.barreFrets = barre === null ? [] : [barre];
            chord.showDiagram = frets.length > 0;
            chord.showFingering = false;
            staff.addChord(name, chord);
        }
        for (const [beat, name] of beats) beat.chordId = name;
    }
}
