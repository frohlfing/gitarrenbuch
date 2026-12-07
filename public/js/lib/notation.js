/**
 * Noten lesen und schreiben, Bearbeiten, Transponieren
 */

import {chordKey, gripOf, normalizeChords, parseGrip, transposeChordName, transposeKeySignature,} from './chords.js';
import {escapeHtml} from './format.js';
import {loadChordCatalogOrEmpty, WIP_MARK} from './api.js';
import {findGrips} from './chordgrips.js';
import {resolveConflicts} from './conflicts.js';

/** @typedef {import('../../../types/alphatab').model.Score} Score */
/** @typedef {import('../../../types/alphatab').model.Staff} Staff */
/** @typedef {import('../../../types/alphatab').model.Track} Track */
/** @typedef {import('../../../types/alphatab').model.Beat} Beat */
/** @typedef {import('../../../types/alphatab').model.Chord} Chord */
/** @typedef {typeof import('../../../types/alphatab')} AlphaTabModule */
/** @typedef {import('../../../types/alphatab').model.FlatSyncPoint} FlatSyncPoint */
/** @typedef {import('../../../types/alphatab').synth.BackingTrackSyncPoint} BackingTrackSyncPoint */
/** @typedef {import('../../../types/alphatab').midi.MidiFile} MidiFile */
/** @typedef {import('../../../types/alphatab').midi.TempoChangeEvent} TempoChangeEvent */
/** @typedef {import('./chords.js').ChordCatalog} ChordCatalog */
/** @typedef {import('../../../types/alphatab').model.Bar} Bar */
/** @typedef {import('../../../types/alphatab').model.Note} Note */
/** @typedef {import('../../../types/alphatab').model.Voice} Voice */
/** @typedef {import('../../../types/alphatab').model.MasterBar} MasterBar */
/** @typedef {import('../../../types/alphatab').model.Automation} Automation */


// --------------------------------------------------------------------------------------------------------------------
// Abspielreihenfolge
// --------------------------------------------------------------------------------------------------------------------
//
// Spielfolge der Takte: In welcher Reihenfolge die Takte eines Songs gespielt werden, mit Wiederholungen,
// Volta-Klammern und (wenn gewünscht) Sprungzeichen.
//
// --------------------------------------------------------------------------------------------------------------------

/** Schutz gegen Endlosschleifen bei widersprüchlichen Wiederholungs- und Sprungzeichen: höchstens so viele Takte. */
const PLAY_ORDER_MAX = 10000;

/**
 * Höchste Volta-Klammer in der Wiederholung um einen Takt (zwischen zwei Wiederholungsanfängen); nach einem Sprung
 * wird nur sie gespielt.
 * @param {Score} score Noten
 * @param {number} index Takt mit Volta-Klammer
 * @returns {number} Nummer der Klammer (1 = erste)
 */
function lastEnding(score, index) {
    const bars = score.masterBars;
    let from = index;
    while (from > 0 && !bars[from].isRepeatStart) from--;
    let to = index + 1;
    while (to < bars.length && !bars[to].isRepeatStart) to++;
    const mask = bars.slice(from, to).reduce((m, mb) => m | mb.alternateEndings, 0);
    return 32 - Math.clz32(mask);
}

/**
 * Spielfolge der Takte mit Wiederholungen, Volta-Klammern und Sprungzeichen ausgeschrieben. Ein Sprung (D.C., D.S.,
 * D.S.S.) gilt nach dem letzten Durchgang seines Takts und nur einmal; danach werden Wiederholungen nicht mehr
 * wiederholt, von Volta-Klammern gilt die letzte (wie üblich). "al Coda" springt am "To Coda" zur Coda, "al Fine"
 * endet nach dem Takt mit "Fine".
 *
 * Ohne Direction (die Aufzählung der Sprungzeichen aus alphaTab) gelten nur Wiederholungen und Volta-Klammern: So
 * rechnet die Ansicht "Text & Akkorde" (textview.js), die ohne das alphaTab-Modul auskommt.
 * @param {Score} score Noten
 * @param {?typeof import('../../../types/alphatab').model.Direction} [Direction] alphaTab.model.Direction, null ohne
 *   Sprungzeichen
 * @returns {{bar: number, pass: number, seen: number}[]} je gespielter Takt: Index, Durchgang der Wiederholung (ab 1;
 *   nach einem Sprung die letzte Klammer) und wie oft der Takt davor schon gespielt wurde (ab 0)
 */
export function playOrder(score, Direction = null) {
    const D = Direction;
    const bars = score.masterBars;
    const has = (mb, direction) => D !== null && (mb.directions?.has(direction) ?? false);
    const find = direction => bars.findIndex(mb => has(mb, direction));
    const start0 = () => 0;
    const segno = () => find(D.TargetSegno);
    const segnoSegno = () => find(D.TargetSegnoSegno);

    /** @type {Map<number, [function(): number, ?string]>} Sprung → Ziel und Ende (coda, doubleCoda, fine) */
    const jumps = D === null ? new Map() : new Map([
        [D.JumpDaCapo, [start0, null]], [D.JumpDaCapoAlCoda, [start0, 'coda']],
        [D.JumpDaCapoAlDoubleCoda, [start0, 'doubleCoda']], [D.JumpDaCapoAlFine, [start0, 'fine']],
        [D.JumpDalSegno, [segno, null]], [D.JumpDalSegnoAlCoda, [segno, 'coda']],
        [D.JumpDalSegnoAlDoubleCoda, [segno, 'doubleCoda']], [D.JumpDalSegnoAlFine, [segno, 'fine']],
        [D.JumpDalSegnoSegno, [segnoSegno, null]], [D.JumpDalSegnoSegnoAlCoda, [segnoSegno, 'coda']],
        [D.JumpDalSegnoSegnoAlDoubleCoda, [segnoSegno, 'doubleCoda']], [D.JumpDalSegnoSegnoAlFine, [segnoSegno, 'fine']],
    ]);
    const order = [];
    const passes = new Map();
    const used = new Set();
    let start = 0;
    let pass = 1;
    let jumped = false;

    /** @type {?string} */
    let ending = null;
    for (let i = 0; i < bars.length && order.length < PLAY_ORDER_MAX;) {
        const mb = bars[i];
        if (mb.isRepeatStart && start !== i && !jumped) {
            start = i;
            pass = 1;
        }
        const wanted = jumped ? lastEnding(score, i) : pass;
        if (mb.alternateEndings && !(mb.alternateEndings & (1 << (wanted - 1)))) {
            i++;
            continue;
        }
        const seen = passes.get(i) ?? 0;
        passes.set(i, seen + 1);
        order.push({bar: i, pass: wanted, seen});
        if (!jumped && mb.repeatCount > 0 && pass < mb.repeatCount) {
            pass++;
            i = start;
            continue;
        }
        if (mb.repeatCount > 0) {
            // Wiederholung fertig: Danach beginnt ein neuer Abschnitt ohne Durchgänge.
            start = i + 1;
            pass = 1;
        }
        if (ending === 'fine' && has(mb, D.TargetFine)) break;
        const coda = ending === 'coda' && has(mb, D.JumpDaCoda) ? find(D.TargetCoda)
            : ending === 'doubleCoda' && has(mb, D.JumpDaDoubleCoda) ? find(D.TargetDoubleCoda) : -1;
        if (coda >= 0) {
            ending = null;
            i = coda;
            continue;
        }
        const jump = D === null ? undefined : [...mb.directions ?? []].find(d => jumps.has(d));
        if (jump !== undefined && !used.has(i)) {
            used.add(i);
            const [target, end] = jumps.get(jump);
            const to = target();
            if (to >= 0) {
                jumped = true;
                ending = end;
                i = to;
                continue;
            }
        }
        i++;
    }
    return order;
}


// --------------------------------------------------------------------------------------------------------------------
// Spuren
// --------------------------------------------------------------------------------------------------------------------
//
// Spuren eines Songs: Namen, Herkunft von Text und Akkorden, ein Capo für alle Spuren.
//
// Spuren haben keine Rollen. Welche Spur die Akkorde und welche den Text trägt, steht in den Noten selbst: Es
// ist die Spur, in der sie stehen (chordsTrack(), lyricsTrack()). Eine zweite Angabe dafür (Rolle, Name, Feld in
// song.json) könnte den Noten widersprechen; so gibt es nur eine Quelle. Geändert wird die Zuordnung im Editor, indem
// Akkorde bzw. Text in eine andere Spur umziehen (moveContent() in notation.js). Die Reihenfolge der Spuren ist die
// der Datei, man legt sie im Editor fest (Dialog "Spuren", ↑/↓).
//
// Spurnamen sind frei und werden nicht übersetzt. TRACK_NAMES schlägt die üblichen vor. "voice" wäre missverständlich:
// So heißen in alphaTab die Stimmen eines Takts (bar.voices). Der Capo gilt für den ganzen Song; Akkorde sind
// Griffnamen relativ zum Capo, nur die Noten klingen.
//
// --------------------------------------------------------------------------------------------------------------------

/**
 * Vorgeschlagene Spurnamen (Auswahlliste im Editor, dazu die Namen aus der Bibliothek): die Spuren der Konvention
 * (README, "Konventionen / Spuren"). "percussion" ist für Perkussion: Klopfen auf die Gitarre, Händeklatschen usw.,
 * als Schlagzeugspur (\instrument percussion).
 */
export const TRACK_NAMES = ['Melodie', 'Rhythmus', 'Picking', 'Lead', 'Fingerstyle', 'percussion'];

/** Höchster Bund, der sich eingeben lässt und auf den der Capo-Abgleich und das Transponieren eine Note legen. */
export const MAX_FRET = 24;

/**
 * Name einer Spur zum Anzeigen.
 * @param {Track} track Spur
 * @returns {string} der Name aus den Noten, unübersetzt; ohne Namen "Spur 1", "Spur 2" …
 */
export function trackName(track) {
    return track.name.trim() || `Spur ${track.index + 1}`;
}

/**
 * Vorgaben des Songs je Spur (Feld trackDefaults in song.json, gesetzt im Dialog "Spuren" des Editors), in der
 * Reihenfolge der Spuren.
 * @typedef {Object} TrackDefault
 * @property {boolean} show in den Noten angezeigt (Auge)
 * @property {boolean} mute stumm (Lautsprecher)
 */


/** Spuren, die Baustelle sind (markWip()). */
const WIP_TRACKS = new WeakSet();

/**
 * Merkt sich, welche Spuren Baustelle sind (Namen aus Sheet.wip); nach jedem Einlesen nötig.
 * @param {Score} score Noten
 * @param {?string[]} [names] Namen der Spuren, die Baustelle sind
 * @returns {void}
 */
export function markWip(score, names) {
    for (const track of score.tracks) {
        if (names?.includes(track.name)) WIP_TRACKS.add(track);
        else WIP_TRACKS.delete(track);
    }
}

/**
 * Ob eine Spur Baustelle ist (markWip()).
 * @param {?Track} [track] Spur
 * @returns {boolean}
 */
function isWip(track) {
    return !!track && WIP_TRACKS.has(track);
}

/**
 * Takte, mit denen eine neue Zeile der Noten beginnt: jeder Abschnitt, mit Takten pro Zeile auch alle max Takte ab dem
 * Abschnittsanfang. Ein Auftakt zählt nicht mit und steht vorn in der ersten Zeile, auch wenn mit dem Takt danach ein
 * Abschnitt beginnt (passt die Zeile nicht, trennt halveRows() ihn wieder ab).
 * @param {Score} score Noten
 * @param {number} max Takte pro Zeile; 0 nur an den Abschnitten
 * @returns {Set<number>} Indizes der Takte
 */
export function rowBreaks(score, max) {
    /** @type {Set<number>} */
    const breaks = new Set();
    const pickup = score.masterBars[0]?.isAnacrusis ? 1 : 0;
    let start = pickup;
    for (const mb of score.masterBars) {
        if (mb.section && mb.index >= pickup) start = mb.index;
        if (mb.index > pickup && (mb.index === start || max > 0 && (mb.index - start) % max === 0)) breaks.add(mb.index);
    }
    return breaks;
}

/**
 * Teilt Zeilen, die nicht passen, in der Mitte (4 → 2 + 2, 5 → 3 + 2): eine Zeile, in der alphaTab selbst umbrechen
 * musste. Passt die erste Zeile mit dem Auftakt nicht, steht er zuerst wieder allein (rowBreaks()).
 * @param {Set<number>} breaks gesetzte Umbrüche (Indizes der Takte, mit denen eine Zeile beginnt)
 * @param {number[]} starts Takte, mit denen die gezeichneten Zeilen beginnen
 * @param {number} total Anzahl der Takte
 * @param {boolean} [pickup] der erste Takt ist ein Auftakt
 * @returns {number[]} zusätzliche Umbrüche
 */
export function halveRows(breaks, starts, total, pickup = false) {
    const sorted = [0, ...[...breaks].sort((a, b) => a - b)];
    const halves = new Set();
    for (const start of starts) {
        if (breaks.has(start) || !start) continue;
        const from = sorted.filter(i => i < start).pop();
        const to = sorted.find(i => i > start) ?? total;
        halves.add(from === 0 && pickup && !breaks.has(1) ? 1 : from + Math.max(1, Math.ceil((to - from) / 2)));
    }
    return [...halves].filter(i => !breaks.has(i));
}

/**
 * Setzt die Zeilenumbrüche aller Spuren (alphaTab bricht nur um, wo alle gezeigten Spuren einen haben). In alphaTex
 * stehen sie nicht, sie gelten nur für die Ansicht.
 * @param {Score} score Noten, werden geändert
 * @param {Set<number>} breaks Indizes der Takte, mit denen eine Zeile beginnt (rowBreaks())
 * @returns {void}
 */
export function setRowBreaks(score, breaks) {
    for (const track of score.tracks) track.lineBreaks = new Set(breaks);
}

/**
 * Name einer Spur zum Anzeigen (trackName()), bei einer Baustelle mit WIP_MARK dahinter.
 * @param {Track} track Spur
 * @returns {string}
 */
export function markedTrackName(track) {
    return isWip(track) ? `${trackName(track)} ${WIP_MARK}` : trackName(track);
}

/**
 * Ob ein Notensystem Saiten hat (Gitarre, Bass, Ukulele …): Nur dort gibt es Capo, Tuning, Tabs und Griffe. Gesang,
 * Klavier und Schlagzeug haben keine.
 * @param {?import('../../../types/alphatab').model.Staff} [staff] Notensystem
 * @returns {boolean}
 */
export function hasStrings(staff) {
    return !!staff?.isStringed && staff.tuning.length > 0;
}

/**
 * Alle Notensysteme mit Saiten, in der Reihenfolge der Spuren.
 * @param {import('../../../types/alphatab').model.Score} score Noten
 * @returns {import('../../../types/alphatab').model.Staff[]}
 */
export function stringedStaves(score) {
    return score.tracks.flatMap(t => t.staves).filter(hasStrings);
}

/**
 * Notensysteme, für die das Tuning des Songs gilt. Eine Spur mit anderer Saitenzahl (Bass, Ukulele) kann nicht
 * dasselbe Tuning haben und zählt nicht mit.
 * @param {import('../../../types/alphatab').model.Score} score Noten
 * @returns {import('../../../types/alphatab').model.Staff[]} leer ohne Spur mit Saiten
 */
export function tuningStaves(score) {
    const all = stringedStaves(score);
    const first = chordsTrack(score)?.staves.find(hasStrings) ?? all[0];
    return first ? [first, ...all.filter(st => st !== first && st.tuning.length === first.tuning.length)] : [];
}

/**
 * Ob das Tuning in allen Spuren von tuningStaves() gleich ist.
 * @param {import('../../../types/alphatab').model.Score} score Noten
 * @returns {boolean}
 */
export function sameTuning(score) {
    return new Set(tuningStaves(score).map(st => st.tuning.join(','))).size <= 1;
}

/**
 * Zählt die Schläge einer Spur, die eine Bedingung erfüllen.
 * @param {Track} track Spur
 * @param {function(Beat): boolean} test Bedingung
 * @returns {number} Anzahl
 */
export function countBeats(track, test) {
    let n = 0;
    for (const staff of track.staves) for (const bar of staff.bars) for (const voice of bar.voices) {
        for (const beat of voice.beats) if (test(beat)) n++;
    }
    return n;
}

/**
 * Ob ein Schlag eine Silbe hat.
 * @param {Beat} beat Schlag
 * @returns {boolean}
 */
export function hasLyrics(beat) {
    return beat.lyrics?.some(s => s?.trim()) ?? false;
}

/**
 * Zeilenumbruch im Liedtext: steht am Ende der letzten Silbe einer Zeile (beat.lyrics), im alphaTex als "\n" in der
 * Silbe, z. B. lyrics "friend,\n". alphaTab zeichnet ihn nicht (Änderung in alphaTab.core.mjs, README "Setup").
 */
export const LYRICS_BREAK = '\n';

/**
 * Ob eine Silbe eine Zeile des Liedtexts beendet (LYRICS_BREAK am Ende).
 * @param {?string} syllable Silbe aus beat.lyrics
 * @returns {boolean}
 */
export function endsLyricsLine(syllable) {
    return /\S\s*\n\s*$/.test(syllable ?? '');
}

/**
 * Nachlauf: Endet der Text eines Abschnitts erst im nächsten (z. B. "wie wert-voll Le-ben | ist." am Ende eines
 * Chorus, "ist." auf der Eins des nächsten Abschnitts), steht an seiner letzten Silbe ein zweiter Zeilenumbruch. So
 * gehört die Zeile zum Abschnitt davor; ohne ihn ist sie ein Auftakt des nächsten (splitPhrases() in textmodel.js).
 * An den Noten allein ist das nicht zu erkennen: "A ve-ry mer-ry | Christ-mas" ist ein Auftakt. Setzt setLyricsText().
 */
export const LYRICS_TAIL = LYRICS_BREAK + LYRICS_BREAK;

/**
 * Ob eine Silbe einen Nachlauf beendet (LYRICS_TAIL am Ende).
 * @param {?string} syllable Silbe aus beat.lyrics
 * @returns {boolean}
 */
export function endsSectionTail(syllable) {
    return /\S\s*\n\s*\n\s*$/.test(syllable ?? '');
}

/**
 * Umbruch am Ende einer Silbe, wie er beim Ändern der Silbe bleiben soll.
 * @param {?string} syllable Silbe aus beat.lyrics
 * @returns {string} LYRICS_TAIL, LYRICS_BREAK oder ''
 */
export function lyricsBreakOf(syllable) {
    return endsSectionTail(syllable) ? LYRICS_TAIL : endsLyricsLine(syllable) ? LYRICS_BREAK : '';
}

/**
 * Spur, die die meisten Schläge mit einer Eigenschaft hat; bei Gleichstand die vordere.
 * @param {Score} score Noten
 * @param {function(Beat): boolean} test Eigenschaft
 * @returns {?Track} null, wenn keine Spur einen solchen Schlag hat
 */
function trackWithMost(score, test) {
    let best = null;
    let bestCount = 0;
    for (const track of score.tracks) {
        const n = countBeats(track, test);
        if (n > bestCount) {
            best = track;
            bestCount = n;
        }
    }
    return best;
}

/**
 * Ob ein Schlag einen Akkord hat.
 * @param {Beat} beat Schlag
 * @returns {boolean}
 */
export function hasChord(beat) {
    return !!beat.chordId;
}

/**
 * Spur, die den Text trägt: die mit dem meisten Text. Normalerweise hat nur eine Spur Text (der Editor zieht ihn
 * beim Umstellen ganz um); in importierten Songs steht er oft mehrfach oder in einer anderen Spur als "Vocal".
 * @param {Score} score Noten
 * @returns {?Track} null, wenn der Song keinen Text hat
 */
export function lyricsTrack(score) {
    return trackWithMost(score, hasLyrics);
}

/**
 * Spur, die die Akkorde trägt: die mit den meisten Akkorden (bei Gleichstand die vordere). Wie bei lyricsTrack() wird
 * die Wahl (Dialog "Spuren") nicht eigens gespeichert: Eine zweite Angabe, etwa in song.json, könnte den Noten
 * widersprechen.
 * @param {Score} score Noten
 * @returns {?Track} null, wenn der Song keine Akkorde hat
 */
export function chordsTrack(score) {
    return trackWithMost(score, hasChord);
}

/**
 * Ein Akkord des Songs mit seiner Lage, zusammengetragen aus allen Spuren (siehe mergeChords()).
 * @typedef {Object} MergedChord
 * @property {number} tick Anfang des Schlags in MIDI-Ticks (Takt einmal gespielt, ohne Wiederholungen)
 * @property {Chord} chord Akkord samt Griff, aus der Spur, die gewonnen hat
 * @property {Beat} beat Schlag, an dem er in dieser Spur steht
 */

/**
 * Trägt die Akkorde aller Spuren zusammen: je Stelle (Tick) ein Akkord. Steht an einer Stelle in mehreren Spuren
 * ein Akkord, gewinnt die Akkordspur (chordsTrack()), danach die Spuren in ihrer Reihenfolge. So schreibt der
 * Editor die Akkorde in die Akkordspur (moveContent() in notation.js); bis dahin zeigt der Player sie nach dieser
 * Regel einmal über den Noten.
 * @param {Score} score Noten
 * @param {?Track} [first] Spur, die gewinnt; ohne Angabe die Akkordspur (chordsTrack())
 * @returns {MergedChord[]} nach Tick sortiert
 */
export function mergeChords(score, first = chordsTrack(score)) {
    const order = first ? [first, ...score.tracks.filter(t => t !== first)] : score.tracks;

    /** @type {Map<number, MergedChord>} */
    const merged = new Map();
    for (const track of order) for (const staff of track.staves) for (const bar of staff.bars) {
        for (const voice of bar.voices) for (const beat of voice.beats) {
            // Typ ausdrücklich: Map.get() aus den alphaTab-Typen liefert der IDE sonst "unknown".
            const chord = /** @type {?Chord} */ (beat.chordId ? staff.chords?.get(beat.chordId) ?? null : null);
            const tick = bar.masterBar.start + beat.playbackStart;
            if (chord && !merged.has(tick)) merged.set(tick, {tick, chord, beat});
        }
    }
    return [...merged.values()].sort((a, b) => a.tick - b.tick);
}

/**
 * Leere Saite eines Notensystems.
 * @param {Staff} staff Notensystem
 * @param {number} string Saite wie in alphaTab (1 = tiefste)
 * @returns {number} MIDI-Tonhöhe
 */
export function openString(staff, string) {
    return staff.tuning[staff.tuning.length - string];
}

/**
 * Setzt ein Notensystem auf einen anderen Capo, ohne dass sich der Klang ändert: Die Bünde verschieben sich um die
 * Differenz. Landet eine Note unter dem Capo oder zu hoch, kommt sie auf eine andere freie Saite; geht das auch
 * nicht (z. B. die leere tiefe E-Saite bei Capo 2), eine Oktave höher. Gebundene Noten folgen ihrer Ausgangsnote.
 * Akkordnamen werden mitverschoben (Griffnamen relativ zum neuen Capo), ihre Griffe gelten nur, solange sie
 * spielbar bleiben; die Griffbilder setzt danach normalizeChords().
 * @param {Staff} staff Notensystem mit Saiten, wird geändert
 * @param {number} capo neuer Capo
 * @returns {number} Anzahl der Noten, die eine Oktave höher gelegt wurden
 */
export function moveToCapo(staff, capo) {
    const delta = staff.capo - capo;
    if (!delta) return 0;
    let octaves = 0;
    for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
        /** @type {Set<number>} */
        const used = new Set();
        const pending = [];
        for (const note of beat.notes) {
            if (note.isTieDestination && note.tieOrigin) {
                note.string = note.tieOrigin.string;
                note.fret = note.tieOrigin.fret;
                used.add(note.string);
            } else if (note.fret + delta >= 0 && note.fret + delta <= MAX_FRET && !used.has(note.string)) {
                note.fret += delta;
                used.add(note.string);
            } else {
                pending.push(note);
            }
        }
        for (const note of pending) {
            const pitch = openString(staff, note.string) + staff.capo + note.fret;
            let placed = false;
            for (let octave = 0; octave <= 24 && !placed; octave += 12) {
                for (let string = 1; string <= staff.tuning.length && !placed; string++) {
                    const fret = pitch + octave - openString(staff, string) - capo;
                    if (used.has(string) || fret < 0 || fret > MAX_FRET) continue;
                    note.string = string;
                    note.fret = fret;
                    placed = true;
                    if (octave) octaves++;
                }
            }
            used.add(note.string);
        }
    }
    for (const chord of staff.chords?.values() ?? []) {
        chord.name = transposeChordName(chord.name, delta);
        const frets = chord.strings.map(f => f < 0 ? -1 : f + delta);
        chord.strings = frets.some(f => f < -1 || f > MAX_FRET) || frets.every(f => f < 0) ? [] : frets;
    }
    staff.capo = capo;
    return octaves;
}


// --------------------------------------------------------------------------------------------------------------------
// Noten lesen, wandeln und schreiben
// --------------------------------------------------------------------------------------------------------------------
//
// Notenformat des Gitarrenbuchs: Gespeichert wird alphaTex (score.atex), das Textformat von alphaTab. Hier
// steckt alles, was zwischen alphaTex und Guitar Pro übersetzt: GP-Datei beim Import umwandeln und prüfen, Gerüst
// für einen neuen Song anlegen, GP-Datei für den Download erzeugen, Eckdaten (Tonart, Capo, …) aus den Noten lesen.
//
// Titel, Interpret und die übrigen Angaben stehen nur in song.json. Im alphaTex fehlen sie; zum Anzeigen und beim
// GP-Export werden sie ins Modell eingesetzt.
//
// --------------------------------------------------------------------------------------------------------------------

/**
 * Ladevorgang des alphaTab-Moduls, null bis zum ersten Aufruf von loadAlphaTab().
 * @type {?Promise<AlphaTabModule>}
 */
let alphaTabPromise = null;

/**
 * Lädt das alphaTab-Modul (rund 1 MB) beim ersten Aufruf (Lazy Loading).
 * @returns {Promise<AlphaTabModule>} das Modul
 */
export function loadAlphaTab() {
    alphaTabPromise ??= import('../../vendor/alphatab/alphaTab.mjs');
    return alphaTabPromise;
}

/** Dur-Tonarten nach Vorzeichen, Index = Anzahl Kreuze + 7 (wie bar.keySignature + 7). */
const MAJOR_KEYS = ['Cb', 'Gb', 'Db', 'Ab', 'Eb', 'Bb', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];

/** Moll-Tonarten nach Vorzeichen, Index wie bei MAJOR_KEYS. */
const MINOR_KEYS = ['Abm', 'Ebm', 'Bbm', 'Fm', 'Cm', 'Gm', 'Dm', 'Am', 'Em', 'Bm', 'F#m', 'C#m', 'G#m', 'D#m', 'A#m'];

/**
 * Dur-Tonarten der Griffe je Tonhöhenklasse (Grundton mod 12), in der üblichen Schreibweise mit den wenigsten
 * Vorzeichen (Db statt C#, Bb statt A#).
 */
const SHAPE_MAJOR_KEYS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Moll-Tonarten der Griffe je Tonhöhenklasse, wie bei SHAPE_MAJOR_KEYS (C#m statt Dbm, Bbm statt A#m). */
const SHAPE_MINOR_KEYS = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'];

/** Standard-Tuning als MIDI-Noten, tiefe bis hohe Saite (E2 A2 D3 G3 B3 E4). */
const STANDARD_TUNING = [40, 45, 50, 55, 59, 64];

/** Notennamen je Tonhöhenklasse (MIDI-Note mod 12), wie alphaTex sie erwartet. */
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** Tonhöhenklasse je Notenname (ohne Oktave, Groß-/Kleinschreibung egal, H wie B). */
const PITCH_CLASSES = {
    C: 0, 'C#': 1, DB: 1, D: 2, 'D#': 3, EB: 3, E: 4, F: 5, 'F#': 6, GB: 6, G: 7, 'G#': 8, AB: 8, A: 9, 'A#': 10,
    BB: 10, B: 11, H: 11,
};

/** Anzahl der Takte (je eine Ganztaktpause) im Gerüst eines neuen Songs. */
const NEW_SCORE_BARS = 4;

/**
 * Weitere Angaben aus Guitar Pro, die als eigene Felder in song.json stehen: Feld in song.json => Eigenschaft im
 * Modell von alphaTab (Liste wie SONG_INFO_FIELDS in api/lib/crud.php).
 * @type {Object<string, string>}
 */
const INFO_FIELDS = {
    subtitle: 'subTitle', album: 'album', words: 'words', music: 'music', copyright: 'copyright', tab: 'tab',
    instructions: 'instructions',
};

/**
 * Eckdaten eines Songs, gelesen aus den Noten (erste Spur, die kein Schlagzeug ist, erster Takt).
 * @typedef {Object} ScoreInfo
 * @property {string} key Tonart, wie notiert (\ks), z. B. "A" oder "Em". Das ist die klingende Tonart: alphaTab
 *   notiert mit Capo klingend (die Saiten klingen um capo Halbtöne höher), wie Guitar Pro.
 * @property {number} capo Bund des Kapodasters, 0 ohne
 * @property {string} shapeKey Tonart der Griffe (key um capo Halbtöne tiefer, siehe shapeKey()); ohne Capo gleich
 *   key
 * @property {string} tuning Tuning von der tiefen zur hohen Saite, z. B. "E A D G B E"; leer ohne Saiten
 * @property {boolean} standardTuning ob es das Standard-Tuning ist, genau in dieser Lage (E2 bis E4 bei sechs
 *   Saiten); true ohne Saiten
 * @property {{name: string, changed: boolean}[]} tuningStrings Saiten von tief nach hoch: Ton ("D") und ob er von der
 *   Standard-Tuning abweicht; mit Oktave ("E3"), wenn sich nur die Oktaven unterscheiden
 * @property {string} timeSignature Taktart des ersten Takts, z. B. "3/4"
 * @property {number} tempo Anfangstempo in BPM
 * @property {number} tempoMin niedrigstes Tempo im Song (Anfangstempo und alle Tempowechsel), in BPM
 * @property {number} tempoMax höchstes Tempo im Song, in BPM
 * @property {?number} recordedTempo Anfangstempo, wie es in der Audiospur klingt (siehe recordingTempoRegion()),
 *   auf eine ganze Zahl gerundet; null ohne Sync-Punkte
 */

/**
 * Abschnitt ohne Tempowechsel mit dem Tempo der Audiospur.
 * @typedef {Object} TempoRegion
 * @property {number} start erster Takt des Abschnitts
 * @property {number} end erster Takt des nächsten Abschnitts (bzw. Anzahl der Takte)
 * @property {number} tempo notiertes Tempo
 * @property {number} factor Faktor, > 1: Die Audiospur ist schneller als notiert
 * @property {number} recorded Tempo in der Audiospur (ganzzahlig)
 * @property {boolean} fits ob das notierte Tempo zur Audiospur passt (höchstens TEMPO_TOLERANCE daneben)
 */

/**
 * So weit (in BPM) darf das notierte Tempo vom Tempo der Audiospur abweichen und passt noch: Ganzzahlig gerundet
 * liegt es bis zu 0,5 daneben. Dazu etwas Spielraum, denn gemessen wird mit den Zeiten der Wiedergabe, und die hängen
 * minimal vom notierten Tempo ab. Ohne ihn kippt ein Tempo um x,5 beim Korrigieren hin und her (96,50 → 97, mit 97
 * gemessen 96,49 → 96).
 * @type {number}
 */
const TEMPO_TOLERANCE = 0.6;

/**
 * Tempo der Audiospur im Abschnitt ohne Tempowechsel um einen Takt: Faktor zwischen Audiospur und Noten, also
 * notierte Dauer geteilt durch die Dauer in der Audiospur, vom ersten bis zum letzten Sync-Punkt des Abschnitts. Die
 * Sync-Punkte dazwischen zählen nicht, so mitteln sich die natürlichen Schwankungen einer Audiospur heraus. Der
 * Abschnitt reicht vom letzten Tempowechsel bis zum nächsten (der Takt davor ist der letzte, sein Sync-Punkt gehört
 * noch dazu).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {number} [bar] Takt im Abschnitt (0 = erster Abschnitt)
 * @returns {?TempoRegion} null mit weniger als zwei Sync-Punkten im Abschnitt
 */
export function recordingTempoRegion(alphaTab, score, bar = 0) {
    if (!score.masterBars.some(mb => mb.syncPoints?.length)) return null;
    const bars = score.masterBars;
    let start = Math.min(Math.max(bar, 0), bars.length - 1);
    while (start > 0 && !bars[start].tempoAutomations.length) start--;
    let end = start + 1;
    while (end < bars.length && !bars[end].tempoAutomations.length) end++;
    const points = alphaTab.midi.MidiFileGenerator.generateSyncPoints(score)
        .filter(p => p.masterBarIndex >= start && p.masterBarIndex <= end).sort((a, b) => a.synthTick - b.synthTick);
    if (points.length < 2) return null;
    const first = points[0];
    const last = points[points.length - 1];
    const recorded = last.syncTime - first.syncTime;
    const factor = recorded > 0 ? (last.synthTime - first.synthTime) / recorded : 0;
    if (!factor) return null;
    const tempo = tempoAt(score, start);
    return {
        start, end, tempo, factor, recorded: roundTempo(tempo * factor),
        fits: Math.abs(tempo * factor - tempo) <= TEMPO_TOLERANCE,
    };
}

/**
 * Liest Tonart, Capo, Tuning und Tempo aus den Noten.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @returns {ScoreInfo}
 */
export function readScoreInfo(alphaTab, score) {
    const track = score.tracks.find(t => !t.isPercussion) ?? score.tracks[0];
    const staff = track?.staves[0];
    const bar = staff?.bars[0];
    const keys = bar?.keySignatureType === alphaTab.model.KeySignatureType.Minor ? MINOR_KEYS : MAJOR_KEYS;
    // alphaTab führt die Saiten von der höchsten zur tiefsten, üblich ist die Schreibweise von tief nach hoch.
    const stringed = Boolean(staff?.isStringed && staff.tuning.length);

    /** @type {number[]} Tonhöhen der Saiten (MIDI), höchste zuerst; leer ohne Saiten */
    const pitches = stringed ? staff.tuning : [];
    const tuning = pitches.slice().reverse().map(p => alphaTab.model.Tuning.getTextForTuning(p, false)).join(' ');
    const preset = stringed ? alphaTab.model.Tuning.findTuning(pitches) : null;
    const tuningStrings = stringed ? compareTuning(alphaTab, pitches) : [];
    // Das Tempo steht immer in Vierteln: alphaTab rechnet beim GP-Import andere Bezugsnoten (Achtel, punktierte
    // Viertel, …) um, und alphaTex kennt nur Viertel.
    const tempos = [score.tempo, ...score.masterBars.flatMap(mb => mb.tempoAutomations.map(a => a.value))];
    const region = recordingTempoRegion(alphaTab, score);
    const key = bar ? (keys[bar.keySignature + 7] ?? '') : '';
    const capo = staff?.capo || 0;
    return {
        key,
        capo,
        shapeKey: shapeKey(key, capo),
        tuning,
        standardTuning: !stringed || Boolean(preset?.isStandard),
        tuningStrings,
        timeSignature: score.masterBars[0]
            ? `${score.masterBars[0].timeSignatureNumerator}/${score.masterBars[0].timeSignatureDenominator}` : '',
        tempo: score.tempo,
        tempoMin: Math.min(...tempos),
        tempoMax: Math.max(...tempos),
        recordedTempo: region?.recorded ?? null,
    };
}

/**
 * Vergleicht ein Tuning mit dem Standard-Tuning für ebenso viele Saiten.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {number[]} tuning MIDI-Tonhöhen wie in alphaTab (höchste Saite zuerst)
 * @returns {{name: string, changed: boolean}[]} Saiten von tief nach hoch (siehe ScoreInfo.tuningStrings)
 */
export function compareTuning(alphaTab, tuning) {
    const standard = alphaTab.model.Tuning.getDefaultTuningFor(tuning.length)?.tunings ?? [];
    const name = (p, octave) => alphaTab.model.Tuning.getTextForTuning(p, octave);
    // Nur die Oktaven anders (z. B. alles eine Oktave höher): Ohne Oktave sähe es wie das Standard-Tuning aus.
    const octaves = tuning.every((p, i) => standard[i] !== undefined && (p - standard[i]) % 12 === 0);
    return tuning.map((p, i) => ({name: name(p, octaves), changed: p !== standard[i]})).reverse();
}

/**
 * Tonart der Griffe mit Kapodaster: Jeder Bund hebt um einen Halbton, die Griffe liegen also um capo Halbtöne tiefer
 * als die klingende Tonart.
 * @param {string} key klingende (notierte) Tonart, z. B. "Db" oder "Bbm"
 * @param {number} capo Bund des Kapodasters, 0 ohne
 * @returns {string} z. B. "C" für Db mit Capo 1; ohne Capo oder bei unbekannter Tonart unverändert key
 */
export function shapeKey(key, capo) {
    const minor = key.endsWith('m');
    const pitchClass = PITCH_CLASSES[(minor ? key.slice(0, -1) : key).toUpperCase()];
    if (!capo || pitchClass === undefined) return key;
    return (minor ? SHAPE_MINOR_KEYS : SHAPE_MAJOR_KEYS)[((pitchClass - capo) % 12 + 12) % 12];
}

/**
 * Eckdaten eines Songs für den Kopf der Playerseite als eine Zeile, wie im Kopf des Leadsheets ("Tonart Db · Taktart
 * 3/4 · 78 BPM · Capo 1 · Tuning E A D G B D"; die Taktart nur, wenn sie nicht 4/4 ist, Capo und Tuning siehe
 * capoTuningParts()). Kurz (wenn die Zeile nicht passt, z. B. auf dem Handy) ohne die Wörter "Tonart", "Taktart" und
 * "Tuning": "Db · 3/4 · 78 BPM · Capo 1 · E A D G B D".
 * @param {ScoreInfo} info Eckdaten aus den Noten
 * @param {boolean} [short] kurze Form
 * @returns {string[]} Teile der Zeile als HTML
 */
export function describeScoreInfo(info, short = false) {
    const min = roundTempo(info.tempoMin);
    const max = roundTempo(info.tempoMax);
    return [
        info.key && escapeHtml(short ? info.key : `Tonart ${info.key}`),
        info.timeSignature && info.timeSignature !== '4/4'
            ? escapeHtml(short ? info.timeSignature : `Taktart ${info.timeSignature}`) : null,
        info.tempo ? (min === max ? `${min} BPM` : `${min}–${max} BPM`) : null,
        ...capoTuningParts(info, short),
    ].filter(Boolean);
}

/**
 * Capo und Tuning für die Zeile mit den Eckdaten (Player-Kopf und Leiste der Bearbeitungsseite).
 * @param {ScoreInfo} info Eckdaten (readScoreInfo())
 * @param {boolean} [short] Tuning ohne das Wort "Tuning"
 * @returns {string[]} HTML; leer ohne Capo und im Standard-Tuning: Den Capo übersieht man leicht, deshalb fett; das
 *   Tuning ("Tuning D A D G B E", abweichende Saiten fett) nur, wenn es nicht das Standard-Tuning ist
 */
export function capoTuningParts(info, short = false) {
    return [
        info.capo ? `<strong>Capo ${info.capo}</strong>` : null,
        info.tuningStrings.some(s => s.changed) ? info.tuningStrings.map(s => {
            // Ohne Oktave ("E2" → "E"): In der Zeile zählt, wie die Saiten heißen.
            const name = escapeHtml(s.name.replace(/\d+$/, ''));
            return s.changed ? `<strong>${name}</strong>` : name;
        }).join(' ').replace(/^/, short ? '' : 'Tuning ') : null,
    ].filter(Boolean);
}

/**
 * Spieldauer der Noten im eigenen Tempo, mit Wiederholungen und Tempowechseln, ohne Sync-Punkte.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @returns {number} Millisekunden
 */
export function scoreDuration(alphaTab, score) {
    // Mit createNew = true setzt alphaTab einen Sync-Punkt an Anfang und Ende und rechnet nur nach dem Tempo.
    return alphaTab.midi.MidiFileGenerator.generateSyncPoints(score, true).at(-1)?.synthTime ?? 0;
}

/** Lautstärke jeder Spur (playbackInfo.volume, 0–16); wie laut etwas klingt, regelt der Mixer. */
export const TRACK_VOLUME = 12;

/** Panorama jeder Spur (playbackInfo.balance, 0–16): Mitte. */
export const TRACK_BALANCE = 8;

/**
 * Gleiche Lautstärke für alle: jede Spur TRACK_VOLUME und TRACK_BALANCE, jeder Schlag forte, ohne Lautstärke- und
 * Panorama-Automationen. Akzente und Ghost Notes bleiben (Spielweise). Wie laut etwas klingt, regelt allein der Mixer;
 * bei gleicher Einstellung sind alle Songs und Spuren gleich laut. Dynamikzeichen werden deshalb nirgends gezeigt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @returns {void}
 */
export function normalizeLevels(alphaTab, score) {
    const {AutomationType, DynamicValue} = alphaTab.model;
    const levels = [AutomationType.Volume, AutomationType.Balance];
    for (const track of score.tracks) {
        track.playbackInfo.volume = TRACK_VOLUME;
        track.playbackInfo.balance = TRACK_BALANCE;
        for (const staff of track.staves) for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
            beat.dynamics = DynamicValue.F;
            if (beat.automations.some(a => levels.includes(a.type))) {
                beat.automations = beat.automations.filter(a => !levels.includes(a.type));
            }
        }
    }
}

/**
 * Liest alphaTex in ein Modell von alphaTab, mit gleicher Lautstärke für alle (normalizeLevels()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {string} tex Inhalt von score.atex
 * @param {*} [settings] Einstellungen von alphaTab (z. B. die der Notenansicht)
 * @returns {Score} Noten
 */
export function parseScore(alphaTab, tex, settings) {
    const score = alphaTab.importer.ScoreLoader.loadAlphaTex(tex, settings);
    normalizeLevels(alphaTab, score);
    return score;
}

/**
 * Schreibt ein Modell als alphaTex, ungeprüft (die Bearbeitungsseite nach jeder Änderung; gespeichert wird mit
 * writeScoreChecked()). Vorher werden eingesetzte Schläge verkettet (linkBeats()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, Takte mit eingesetzten Schlägen werden neu berechnet
 * @returns {string} alphaTex
 */
export function writeScore(alphaTab, score) {
    linkBeats(alphaTab, score);
    return new alphaTab.exporter.AlphaTexExporter().exportToString(score, new alphaTab.Settings());
}

/**
 * Verkettet eingesetzte Schläge wie alphaTab beim Einlesen: Index, Schlag davor und danach (auch über die Taktgrenze:
 * letzter Schlag einer Stimme ↔ erster derselben Stimme im nächsten Takt), Haltebögen zur Note davor (chain()), dann
 * rechnet alphaTab den Takt neu (finish()). Der Exporter schreibt Angaben wie Dynamik und Instrument nur, wo sie sich
 * gegenüber dem Schlag davor ändern; einem neuen Schlag ohne Verkettung schriebe er sie jedes Mal dazu ("dy f" an
 * jeder Pause), dem ersten Schlag der Spur fehlte das Instrument. Richtig verkettete Takte bleiben unberührt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @returns {number} neu verkettete Takte
 */
export function linkBeats(alphaTab, score) {
    /** @type {?Settings} */
    let settings = null;
    let count = 0;
    for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
        // Letzter Schlag derselben Stimme im Takt davor (null: keiner, dann bleibt die Verkettung, wie sie ist).
        const before = (/** @type {Voice} */ voice) => bar.previousBar?.voices[voice.index]?.beats.at(-1) ?? null;
        const inner = bar.voices.some(voice => voice.beats.some((beat, i, beats) => beat.index !== i
            || beat.voice !== voice || (i > 0 && beat.previousBeat !== beats[i - 1])
            || (i < beats.length - 1 && beat.nextBeat !== beats[i + 1])));
        const across = bar.voices.some(voice => {
            const last = before(voice);
            const first = voice.beats[0];
            return last && first && (first.previousBeat !== last || last.nextBeat !== first);
        });
        // Gefüllter leerer Takt (fillEmptyBar()): Ist er schon verkettet (vom Takt davor aus), gilt er bis finish()
        // weiter als leer, und der Exporter ließe ihn aus.
        const stale = bar.isEmpty && bar.voices.some(voice => !voice.isEmpty);
        if (!inner && !across && !stale) continue;
        for (const voice of bar.voices) {
            const last = before(voice);
            voice.beats.forEach((beat, i, beats) => {
                beat.index = i;
                beat.voice = voice;
                if (i > 0) beat.previousBeat = beats[i - 1];
                else if (last) beat.previousBeat = last;
                if (i < beats.length - 1) beat.nextBeat = beats[i + 1];
            });
            if (last && voice.beats[0]) last.nextBeat = voice.beats[0];
        }
        // Haltebögen: Die Note davor sucht alphaTab nur mit Datenablage (wie beim Einlesen), sonst bleibt sie leer.
        const bag = new Map();
        for (const voice of bar.voices) for (const beat of voice.beats) beat.chain(bag);
        bar.finish(settings ??= new alphaTab.Settings());
        count++;
    }
    return count;
}

/** Höchstens so viele Takte nennt describeScoreLoss(), danach "…". */
const LOSS_BARS_SHOWN = 10;

/**
 * Takte, in denen beim Schreiben als alphaTex etwas verloren ging (siehe exportScore()).
 * @typedef {Object} ScoreLoss
 * @property {number[]} bars betroffene Takte, ab 1 gezählt, aufsteigend
 */

/**
 * Takt einer Zeile aus fingerprint().
 * @param {string} line Zeile ("<Spur> <Takt> …" bzw. "T<Takt> …")
 * @returns {number} Takt ab 0
 */
function fingerprintBar(line) {
    return line.startsWith('T') ? Number(line.slice(1).split(' ')[0]) : Number(line.split(' ')[1]);
}

/**
 * Fasst die Zeilen aus fingerprint() je Takt zusammen.
 * @param {string[]} lines Zeilen
 * @returns {Map<number, string>} Takt ab 0 → seine Zeilen
 */
function fingerprintByBar(lines) {
    /** @type {Map<number, string>} */
    const bars = new Map();
    for (const line of lines) {
        const bar = fingerprintBar(line);
        bars.set(bar, (bars.get(bar) ?? '') + line + '\n');
    }
    return bars;
}

/**
 * Schreibt ein Modell als alphaTex und prüft das Ergebnis: Es wird wieder eingelesen und Takt für Takt mit dem Modell
 * verglichen (siehe fingerprint()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @returns {{tex: string, loss: ?ScoreLoss}} alphaTex; loss null, wenn nichts verloren ging
 * @throws {Error} wenn alphaTab das Ergebnis nicht lesen kann
 */
export function exportScore(alphaTab, score) {
    // Der Exporter schreibt "\staff { score tabs }" auch für die Vorgabe; die Angabe braucht es nicht.
    const tex = writeScore(alphaTab, score).replace(/^( *\\staff) \{\n(?: *\S.*\n)*? *}\n/gm, '$1\n');
    let actual;
    try {
        actual = fingerprintByBar(fingerprint(parseScore(alphaTab, tex)));
    } catch (err) {
        throw new Error('Die Noten lassen sich nicht übernehmen: alphaTab kann das Ergebnis nicht lesen.');
    }
    const expected = fingerprintByBar(fingerprint(score));
    const bars = [...new Set([...expected.keys(), ...actual.keys()])]
        .filter(bar => expected.get(bar) !== actual.get(bar))
        .sort((a, b) => a - b)
        .map(bar => bar + 1);
    return {tex, loss: bars.length ? {bars} : null};
}

/**
 * Beschreibt einen Verlust beim Schreiben für den Benutzer.
 * @param {ScoreLoss} loss Verlust
 * @returns {string} z. B. "Abweichungen in 2 Takten (Takt 12, 30)."
 */
export function describeScoreLoss(loss) {
    const shown = loss.bars.slice(0, LOSS_BARS_SHOWN).join(', ') + (loss.bars.length > LOSS_BARS_SHOWN ? ', …' : '');
    return `Abweichungen in ${loss.bars.length === 1 ? '1 Takt' : `${loss.bars.length} Takten`} (Takt ${shown}).`;
}

/**
 * Schreibt ein Modell als alphaTex und lässt nur ein verlustfreies Ergebnis zu (siehe exportScore()). Für den Editor,
 * der das ganze alphaTex neu schreibt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @returns {string} alphaTex
 * @throws {Error} wenn dabei etwas verloren geht oder alphaTab das Ergebnis nicht lesen kann
 */
export function writeScoreChecked(alphaTab, score) {
    const {tex, loss} = exportScore(alphaTab, score);
    if (loss) throw new Error('Die Noten lassen sich nicht verlustfrei schreiben. ' + describeScoreLoss(loss));
    return tex;
}

/**
 * Name einer Tonart.
 * @param {number} keySignature Vorzeichen: Kreuze positiv, Bes negativ (wie bar.keySignature)
 * @param {boolean} minor Moll
 * @returns {string} z. B. "A", "F#m"; leer außerhalb von -7 bis 7
 */
export function keyName(keySignature, minor) {
    return (minor ? MINOR_KEYS : MAJOR_KEYS)[keySignature + 7] ?? '';
}

/** Alle Tonarten für die Auswahl: Dur von Cb bis C#, dann Moll von Abm bis A#m. */
export const KEY_NAMES = [false, true].flatMap(minor => Array.from({length: 15}, (_, i) => keyName(i - 7, minor)));

/**
 * Triolen-Feeling wie in Guitar Pro, in der Reihenfolge von alphaTab (TripletFeel): Wert → Name.
 * @type {string[]}
 */
export const TRIPLET_FEELS = ['kein', 'Sechzehntel-Triolen', 'Shuffle', 'punktierte Sechzehntel',
    'punktierte Achtel', 'Scottish Sechzehntel', 'Scottish Achtel'];

/**
 * Fingerabdruck des musikalischen Inhalts, um die Umwandlung nach alphaTex zu prüfen: je Schlag mit Inhalt Dauer,
 * Akkord, Text, Silben und je Note Bund, Saite und die wichtigsten Effekte; dazu Abschnitte, Tempowechsel und
 * Sync-Punkte. Leere Stimmen und ganz leere Takte am Ende zählen nicht (alphaTex lässt beides weg).
 * @param {Score} score Noten
 * @returns {string[]} eine Zeile je Eintrag
 */
function fingerprint(score) {
    const lines = [];

    /** Index des letzten Takts mit Inhalt (Noten, Pausen, Abschnitt, Tempowechsel oder Sync-Punkt). */
    let lastBar = -1;
    for (const [ti, track] of score.tracks.entries()) for (const staff of track.staves) for (const bar of staff.bars) {
        for (const [vi, voice] of bar.voices.entries()) {
            if (voice.isEmpty) continue;
            lastBar = Math.max(lastBar, bar.index);
            for (const beat of voice.beats) {
                const notes = beat.notes.map(n => [
                    n.fret, n.string, n.isTieDestination, n.slideOutType, n.hasBend, n.vibrato, n.isDead, n.isGhost,
                    n.harmonicType, n.isHammerPullOrigin, n.isPalmMute,
                ].join(',')).join(';');
                lines.push([ti, bar.index, vi, beat.duration, beat.dots, beat.isRest, beat.chordId ? beat.chord?.name : '',
                    beat.text ?? '', (beat.lyrics ?? []).join('|'), notes].join(' '));
            }
        }
    }
    for (const mb of score.masterBars) {
        if (mb.section || mb.tempoAutomations.length || mb.syncPoints?.length) lastBar = Math.max(lastBar, mb.index);
    }
    for (const mb of score.masterBars.slice(0, lastBar + 1)) {
        lines.push(`T${mb.index} ${mb.section?.text ?? ''} ${mb.tempoAutomations.map(a => a.value).join(',')}`
            + ` ${(mb.syncPoints ?? []).map(p => Math.round(p.syncPointValue.millisecondOffset)).join(',')}`);
    }
    return lines;
}

/**
 * Schläge mit Noten in einem Takt, über alle Spuren (Pausen zählen nicht).
 * @param {Score} score Noten
 * @param {number} index Index des Takts
 * @returns {Beat[]}
 */
export function beatsWithNotes(score, index) {
    /** @type {Beat[]} */
    const beats = [];
    for (const track of score.tracks) for (const staff of track.staves) for (const voice of staff.bars[index]?.voices ?? []) {
        for (const beat of voice.beats) if (!beat.isRest && beat.notes.length > 0) beats.push(beat);
    }
    return beats;
}

/**
 * Stelle eines Sync-Punkts im Takt (Anteil der Taktlänge, wie FlatSyncPoint.barPosition): der Taktanfang. Ausnahme
 * Auftakt (Takt 1): der erste Schlag mit Noten, denn Pausen davor sind in der Aufnahme nicht zu hören, und der
 * Taktanfang läge oft vor ihrem Anfang.
 * @param {Score} score Noten
 * @param {number} index Index des Takts
 * @param {number} [occurrence] Durchgang (ab 0); ein Auftakt hat nur den ersten
 * @returns {number} 0 bis unter 1
 */
export function syncPosition(score, index, occurrence = 0) {
    const mb = score.masterBars[index];
    if (index !== 0 || occurrence !== 0 || !mb?.isAnacrusis) return 0;
    const first = Math.min(...beatsWithNotes(score, 0).map(b => b.playbackStart));
    return Number.isFinite(first) && first > 0 ? first / mb.calculateDuration() : 0;
}

/**
 * Versetzt Sync-Punkte, die nicht am Anfang ihres Takts liegen (aus GP-Dateien, z. B. am Ende des letzten Takts), an
 * den Anfang des Takts (beim Auftakt an die erste Note, syncPosition()). Der Sync-Editor setzt und verschiebt nur
 * solche Punkte; andere könnte man dort nicht bearbeiten. Die neue Stelle in der Audiospur ist die, an der die
 * Wiedergabe mit allen Punkten den Taktanfang spielt (syncedAudioMs()); bis dorthin klingt also alles gleich. Hat der
 * Takt dort schon einen Punkt oder läge die Stelle vor der Audiospur, fällt der Punkt weg.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten (Sync-Punkte werden geändert)
 * @returns {number} Anzahl der versetzten bzw. entfernten Sync-Punkte
 */
export function moveSyncPointsToBarStart(alphaTab, score) {
    const points = score.exportFlatSyncPoints();
    const regular = p => p.barPosition === syncPosition(score, p.barIndex, p.barOccurence);
    const moving = points.filter(p => !regular(p));
    if (!moving.length) return 0;
    const synced = playbackSyncPoints(alphaTab, score);
    const bars = playedBars(alphaTab, score);
    const kept = points.filter(regular);
    for (const p of moving) {
        const same = q => q.barIndex === p.barIndex && q.barOccurence === p.barOccurence;
        const bar = bars.find(b => b.masterBar.index === p.barIndex && b.occurrence === p.barOccurence);
        if (!bar || kept.some(same)) continue;
        const position = syncPosition(score, p.barIndex, p.barOccurence);
        const ms = Math.round(syncedAudioMs(synced, bar.start + position * bar.masterBar.calculateDuration()));
        if (ms >= 0) kept.push({...p, barPosition: position, millisecondOffset: ms});
    }
    score.applyFlatSyncPoints(sortSyncPoints(kept));
    return moving.length;
}

/**
 * Sortiert Sync-Punkte wie alphaTab: nach Takt, Wiederholung und Position im Takt.
 * @param {FlatSyncPoint[]} points Sync-Punkte (werden nicht verändert)
 * @returns {FlatSyncPoint[]} sortierte Kopie
 */
export function sortSyncPoints(points) {
    return points.slice().sort((a, b) =>
        a.barIndex - b.barIndex || a.barOccurence - b.barOccurence || a.barPosition - b.barPosition);
}

/** alphaTab: MIDI-Ticks pro Viertelnote. */
export const QUARTER_TICKS = 960;

/**
 * Sync-Punkte der Noten so, wie die Wiedergabe sie braucht: je Abschnitt Startposition (MIDI-Tick) mit notiertem
 * Tempo (synthBpm) und Tempo der Audiospur (syncBpm). alphaTab fügt an jedem Tempowechsel einen Punkt ein.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @returns {BackingTrackSyncPoint[]} aufsteigend nach Tick; leer, wenn die Noten keine Sync-Punkte haben
 */
export function playbackSyncPoints(alphaTab, score) {
    if (!score.masterBars.some(mb => mb.syncPoints?.length)) return [];
    const points = alphaTab.midi.MidiFileGenerator.generateSyncPoints(score).sort((a, b) => a.synthTick - b.synthTick);
    for (const [i, p] of points.entries()) {
        const next = points[i + 1];
        // Das Tempo aus Ticks und Zeit bis zum nächsten Punkt: Das von alphaTab weicht leicht ab (bei "Geiler is schon"
        // kam der Synth so 13 ms zu spät am nächsten Sync-Punkt an, die Audiospur sprang dort hörbar).
        if (next && next.syncTime > p.syncTime && next.synthTick > p.synthTick) {
            p.syncBpm = (next.synthTick - p.synthTick) / QUARTER_TICKS * 60000 / (next.syncTime - p.syncTime);
        }
        // Der letzte Sync-Punkt (Ende der Noten) hat kein Tempo mehr: das des vorigen Abschnitts weiterverwenden.
        else if (i > 0 && !next) p.syncBpm = points[i - 1].syncBpm;
    }
    return points;
}

/**
 * Ein Sync-Punkt für den Sync-Optimierer: Stelle in den Noten und in der Audiospur.
 * @typedef {Object} SyncSample
 * @property {number} tick MIDI-Tick in Abspielreihenfolge
 * @property {number} ms Stelle in der Audiospur
 */

/**
 * Notierte Zeit an einem Tick, aus den Tempowechseln in Abspielreihenfolge.
 * @param {{tick: number, bpm: number}[]} tempos Tempowechsel, aufsteigend nach Tick; der erste bei Tick 0
 * @param {number} tick MIDI-Tick
 * @returns {number} ms ab Tick 0
 */
export function notatedMs(tempos, tick) {
    let ms = 0;
    for (const [i, t] of tempos.entries()) {
        if (t.tick >= tick) break;
        const end = Math.min(tick, tempos[i + 1]?.tick ?? Infinity);
        ms += (end - t.tick) / QUARTER_TICKS * 60000 / t.bpm;
    }
    return ms;
}

/**
 * Wählt die Sync-Punkte, die bleiben müssen: Zwischen zwei Sync-Punkten verteilt die Wiedergabe die Zeit nach dem
 * notierten Tempo; ein Punkt dazwischen fällt weg, wenn er dort höchstens um die Toleranz neben seiner Stelle in der
 * Audiospur landet. Erster und letzter Punkt bleiben immer.
 * @param {SyncSample[]} samples Sync-Punkte in Abspielreihenfolge
 * @param {(tick: number) => number} timeAt notierte Zeit an einem Tick (notatedMs())
 * @param {number} tolerance Toleranz in ms
 * @returns {number[]} Indizes der Punkte, die bleiben, aufsteigend
 */
export function thinSyncPoints(samples, timeAt, tolerance) {
    if (samples.length < 3) return samples.map((_, i) => i);
    const times = samples.map(p => timeAt(p.tick));

    /** @type {(a: number, b: number) => boolean} ob alle Punkte zwischen a und b wegfallen können */
    const fits = (a, b) => {
        const span = times[b] - times[a];
        for (let x = a + 1; x < b; x++) {
            const ms = samples[a].ms + (samples[b].ms - samples[a].ms) * (span ? (times[x] - times[a]) / span : 0);
            if (Math.abs(ms - samples[x].ms) > tolerance) return false;
        }
        return true;
    };
    const kept = [0];
    let a = 0;
    while (a < samples.length - 1) {
        let best = a + 1;
        for (let b = a + 2; b < samples.length; b++) if (fits(a, b)) best = b;
        kept.push(best);
        a = best;
    }
    return kept;
}

/**
 * Ein gespielter Takt (aus der Tick-Tabelle von alphaTab, siehe playedBars()).
 * @typedef {Object} PlayedBar
 * @property {MasterBar} masterBar Takt
 * @property {number} occurrence wievielte Wiederholung des Takts (ab 0)
 * @property {number} start erster MIDI-Tick
 * @property {number} end MIDI-Tick nach dem Takt
 */

/**
 * Tempoangabe in der Partitur korrigieren: setzt jedes notierte Tempo (je Abschnitt zwischen zwei Tempowechseln) auf
 * das Tempo der Audiospur (recordingTempoRegion()); Abschnitte mit weniger als zwei Sync-Punkten bleiben. Neue
 * Tempowechsel setzt es nicht. Wechsel, die danach nichts mehr ändern, fallen weg (removeRedundantTempos()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten (Tempi werden geändert)
 * @returns {number} Anzahl der geänderten Tempoangaben
 */
export function fitRecordedTempos(alphaTab, score) {
    // Erst alle messen, dann ändern: Das Messen liest die Tempi.
    const bars = score.masterBars;
    const regions = [];
    for (let bar = 0; bar < bars.length;) {
        const region = recordingTempoRegion(alphaTab, score, bar);
        if (region) regions.push(region);
        bar = region ? region.end : bar + 1;
        while (!region && bar < bars.length && !bars[bar].tempoAutomations.length) bar++;
    }
    let adjusted = 0;
    for (const region of regions) {
        if (region.fits) continue;
        adjusted++;
        for (const a of bars[region.start].tempoAutomations) a.value = roundTempo(a.value * region.factor);
    }
    removeRedundantTempos(score);
    return adjusted;
}

/**
 * Unnötige Sync-Punkte entfernen: lässt die Sync-Punkte weg, die die Wiedergabe mit den notierten Tempi auch so
 * höchstens um die Toleranz verfehlt (thinSyncPoints()). Erster und letzter bleiben. Zum Schluss rechnet es mit der
 * Wiedergabe von alphaTab nach und behält Punkte, solange einer daneben liegt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten (Sync-Punkte werden geändert)
 * @param {FlatSyncPoint[]} points Sync-Punkte in Abspielreihenfolge
 * @param {PlayedBar[]} order gespielte Takte in Abspielreihenfolge
 * @param {number} tolerance Toleranz in ms
 * @returns {?{points: FlatSyncPoint[], worst: number}} Sync-Punkte, die bleiben, und die größte Abweichung eines
 *   weggelassenen in ms; null mit weniger als drei Sync-Punkten (die Noten bleiben dann unverändert)
 */
export function removeSyncPoints(alphaTab, score, points, order, tolerance) {
    /** @type {(p: FlatSyncPoint) => number} */
    const indexOf = p => order.findIndex(e => e.masterBar.index === p.barIndex && e.occurrence === p.barOccurence);
    const placed = points.filter(p => indexOf(p) >= 0);
    const other = points.filter(p => !placed.includes(p));
    if (placed.length < 3) return null;
    const samples = placed.map(p => {
        const e = order[indexOf(p)];
        return {tick: e.start + p.barPosition * (e.end - e.start), ms: p.millisecondOffset};
    });

    // Notiertes Tempo in Abspielreihenfolge, daraus die Sync-Punkte, die bleiben müssen.
    const tempos = order.flatMap(e => e.masterBar.tempoAutomations.map(a => ({
        tick: e.start + a.ratioPosition * (e.end - e.start), bpm: a.value,
    })));
    if (!tempos.length || tempos[0].tick > 0) tempos.unshift({tick: 0, bpm: score.tempo});
    const kept = new Set(thinSyncPoints(samples, tick => notatedMs(tempos, tick), tolerance));

    // Nachrechnen mit der Wiedergabe von alphaTab; der Punkt, der am weitesten daneben liegt, bleibt.
    let worst = 0;
    for (; ;) {
        score.applyFlatSyncPoints(sortSyncPoints([...placed.filter((_, i) => kept.has(i)), ...other]));
        const synced = playbackSyncPoints(alphaTab, score);
        let miss = -1;
        worst = 0;
        for (const [i, s] of samples.entries()) {
            const error = kept.has(i) ? 0 : Math.abs(syncedAudioMs(synced, s.tick) - s.ms);
            if (error > worst) {
                worst = error;
                miss = i;
            }
        }
        if (worst <= tolerance || miss < 0) break;
        kept.add(miss);
    }
    return {points: [...placed.filter((_, i) => kept.has(i)), ...other], worst};
}

/**
 * Sync-Punkt am Anfang des Abschnitts, in dem ein Tick liegt (vor dem ersten Sync-Punkt: der erste).
 * @param {BackingTrackSyncPoint[]} points Sync-Punkte aus playbackSyncPoints()
 * @param {number} tick MIDI-Tick
 * @returns {?BackingTrackSyncPoint} null ohne Sync-Punkte
 */
export function syncSegmentAt(points, tick) {
    let sp = points[0] ?? null;
    for (const p of points) {
        if (p.synthTick <= tick) sp = p;
        else break;
    }
    return sp;
}

/**
 * Stelle in der Audiospur zu einem Tick, linear zwischen den Sync-Punkten.
 * @param {BackingTrackSyncPoint[]} points Sync-Punkte aus playbackSyncPoints() (nicht leer)
 * @param {number} tick MIDI-Tick
 * @returns {number} ms (negativ, solange die Audiospur noch nicht eingesetzt hat)
 */
export function syncedAudioMs(points, tick) {
    const sp = syncSegmentAt(points, tick);
    return sp.syncTime + (tick - sp.synthTick) / QUARTER_TICKS * 60000 / sp.syncBpm;
}

/**
 * Faktor, um den die Audiospur an einer Stelle schneller ist als notiert.
 * @param {BackingTrackSyncPoint[]} points Sync-Punkte aus playbackSyncPoints()
 * @param {number} tick MIDI-Tick
 * @returns {number} Tempo der Audiospur geteilt durch das notierte Tempo; 1 ohne Sync-Punkte
 */
export function recordingTempoAt(points, tick) {
    const sp = syncSegmentAt(points, tick);
    return sp && sp.synthBpm > 0 && sp.syncBpm > 0 ? sp.syncBpm / sp.synthBpm : 1;
}

/**
 * Schreibt das Tempo der Audiospur in das MIDI des Synths (Ereignis midiLoad von alphaTab, vor dem Laden in den
 * Synth). So folgt der Synth der Audiospur von selbst, und das Abspieltempo von alphaTab muss sich während der
 * Wiedergabe nicht ändern: Jede Änderung setzt den Synth neu an die Position, das ist als Aussetzer hörbar.
 * Zwischen erstem und letztem Sync-Punkt ersetzt je Abschnitt eine Tempoangabe mit dem Tempo der Audiospur die
 * notierten; davor und danach werden die notierten mit dem Faktor des ersten bzw. letzten Abschnitts multipliziert.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {MidiFile} midi MIDI von alphaTab (wird verändert)
 * @param {BackingTrackSyncPoint[]} points Sync-Punkte aus playbackSyncPoints()
 * @returns {void}
 */
export function applyRecordingTempo(alphaTab, midi, points) {
    if (!points.length) return;
    const tempoType = alphaTab.midi.MidiEventType.TempoChange;
    const first = points[0].synthTick;
    const last = points[points.length - 1].synthTick;
    for (const track of midi.tracks) {
        // events ist schreibgeschützt (readonly): die Liste an Ort und Stelle ersetzen.
        const kept = track.events.filter(e => {
            if (e.type !== tempoType) return true;
            const tick = e.tick - midi.tickShift;
            if (tick >= first && tick < last) return false;
            const tempo = /** @type {TempoChangeEvent} */ (e);
            tempo.beatsPerMinute *= recordingTempoAt(points, tick);
            return true;
        });
        track.events.length = 0;
        for (const e of kept) track.events.push(e);
    }
    for (const p of points.slice(0, -1)) {
        const tempo = new alphaTab.midi.TempoChangeEvent(p.synthTick + midi.tickShift, 0);
        tempo.beatsPerMinute = p.syncBpm;
        midi.tracks[0].addEvent(tempo);
    }
}

/**
 * Entfernt alle Grace Notes: Der Editor kann sie nicht eingeben, und für Anfänger sind sie zu schwer.
 * Sie nehmen keine Zeit im Takt ein, der Rhythmus bleibt. Akkord, Text, Silben und Automationen (z. B. Instrument)
 * einer Grace Note gehen an den Schlag danach, wenn der keine eigenen hat; Haltebögen von einer Grace Note entfallen.
 * Die Schläge verkettet writeScore() neu (linkBeats()).
 * @param {Score} score Noten, werden geändert
 * @returns {number} entfernte Grace Notes
 */
export function removeGraceNotes(score) {
    let count = 0;
    for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
        for (const voice of bar.voices) {
            if (!voice.beats.some(b => b.graceType)) continue;
            const kept = voice.beats.filter(b => !b.graceType);
            // Ein Takt nur aus Grace Notes kommt nicht vor (sie hängen am Schlag danach); dann bleibt er.
            if (!kept.length) continue;
            voice.beats.forEach((beat, i) => {
                if (!beat.graceType) return;
                count++;
                const next = voice.beats.slice(i + 1).find(b => !b.graceType) ?? null;
                if (!next) return;
                if (beat.chordId && !next.chordId) next.chordId = beat.chordId;
                if (beat.text && !next.text) next.text = beat.text;
                if (beat.lyrics?.some(l => l.trim()) && !next.lyrics?.some(l => l.trim())) next.lyrics = beat.lyrics;
                next.automations.push(...beat.automations.filter(a => !next.automations.some(b => b.type === a.type)));
                for (const note of next.notes) {
                    if (note.isTieDestination && note.tieOrigin?.beat === beat) note.isTieDestination = false;
                }
            });
            voice.beats.splice(0, voice.beats.length, ...kept);
        }
    }
    return count;
}

/**
 * Bereinigt Noten aus Guitar Pro für das Gitarrenbuch, ohne Rückfrage:
 * - keine Grace Notes (removeGraceNotes())
 * - je Spur und Akkordname ein Griffbild aus dem Katalog (normalizeChords()), keine Griffbilder in den Noten
 * - keine Rhythmus-Schrägstriche (alphaTab 1.8.4 stürzt bei nur Tabs daran ab), keine Anzeige-Angaben je Spur, keine
 *   Zeilenaufteilung (rowBreaks()), kein Systemtrenner, keine Fingerangaben, nur einfache Betonungen
 * - Abschnittsnamen ohne eckige Klammern
 * - Balken nach der Taktart: keine eigene Gruppierung je Takt oder Schlag (Vorgabe von alphaTab)
 * - Name des Tunings nur das Tuning selbst (GP-Dateien haben dort oft Notizen), doppelte Taktstriche nur vor
 *   Abschnitten
 * - ein notierter Auftakt (kurzer Takt oder Pausen am Anfang) wird Auftakt in der Taktart des Songs (setAnacrusis())
 * - Sync-Punkte nur am Anfang eines Takts (moveSyncPointsToBarStart()), mit Audiospur einer in Takt 1 und an jedem
 *   Tempowechsel (completeSyncPoints()); Tempi ganzzahlig, sichtbar und ohne Wechsel auf dasselbe Tempo
 * Tonart, Vorzeichen, Spurnamen und Capo je Spur bleiben; Abweichungen von der Konvention löst danach
 * resolveConflicts() in conflicts.js.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @param {ChordCatalog} chordCatalog Akkord-Katalog
 * @returns {void}
 */
function cleanImportedScore(alphaTab, score, chordCatalog) {
    removeGraceNotes(score);
    normalizeChords(alphaTab, score, chordCatalog);
    for (const mb of score.masterBars) {
        if (!mb.section) continue;
        mb.section.text = (mb.section.text || mb.section.marker).replace(/^\s*\[|]\s*$/g, '').trim();
        mb.section.marker = '';
    }
    applySectionBars(alphaTab, score);
    for (const mb of score.masterBars) mb.beamingRules = null;
    if (score.stylesheet) {
        score.stylesheet.useSystemSignSeparator = false;
        score.stylesheet.globalDisplayChordDiagramsInScore = false;
    }
    for (const layout of [score, ...score.tracks]) {
        // 3 ist die Vorgabe von alphaTab, sie kommt nicht in die Datei.
        layout.defaultSystemsLayout = 3;
        layout.systemsLayout = [];
    }
    for (const track of score.tracks) for (const staff of track.staves) {
        staff.showStandardNotation = true;
        staff.showTablature = staff.isStringed;
        staff.showSlash = false;
        staff.showNumbered = false;
        // Name des bekannten Tunings zu den Tonhöhen ("Guitar Standard Tuning"), sonst keiner.
        if (staff.stringTuning) staff.stringTuning.name = alphaTab.model.Tuning.findTuning(staff.tuning)?.name ?? '';
        for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
            beat.slashed = false;
            beat.beamingMode = alphaTab.model.BeatBeamingMode.Auto;
            // Nur eine Art Betonung: eine starke wird zur einfachen.
            for (const note of beat.notes) {
                if (note.accentuated === alphaTab.model.AccentuationType.Heavy) note.accentuated = alphaTab.model.AccentuationType.Normal;
                note.leftHandFinger = alphaTab.model.Fingers.Unknown;
                note.rightHandFinger = alphaTab.model.Fingers.Unknown;
            }
        }
    }
    if (isImplicitAnacrusis(score)) setAnacrusis(alphaTab, score, true);
    moveSyncPointsToBarStart(alphaTab, score);
    // Erst die Sync-Punkte ergänzen, dann runden: Mit einem Sync-Punkt an jedem Tempowechsel ändert das Runden die
    // Wiedergabe mit Audiospur nicht mehr.
    completeSyncPoints(alphaTab, score);
    // Tempi sind im Gitarrenbuch ganzzahlig und immer zu sehen: Ein verstecktes Tempo (alphaTex "hide") gilt trotzdem,
    // in der Partitur sähe man es nur nicht (der Sync-Editor nennt es "in der Partitur angegeben"). Score.tempo liest
    // alphaTab aus dem ersten Tempo von Takt 1 (nur Getter), es wird hier mitgerundet.
    for (const mb of score.masterBars) {
        for (const a of mb.tempoAutomations) {
            a.value = roundTempo(a.value);
            a.isVisible = true;
        }
    }
    const tempoType = alphaTab.model.AutomationType.Tempo;
    for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
        for (const voice of bar.voices) for (const beat of voice.beats) {
            for (const a of beat.automations) if (a.type === tempoType) a.value = roundTempo(a.value);
        }
    }
    removeRedundantTempos(score);
}

/**
 * Liest eine GP-Datei für den Import: Die Angaben (Titel, Interpret, Beschreibung usw.) kommen nach song.json,
 * die Noten werden ohne diese Angaben zu alphaTex, bereinigt mit cleanImportedScore() und ohne Konflikte
 * (resolveConflicts() in conflicts.js, ohne Rückfrage). Geht beim Umwandeln etwas verloren, meldet das Ergebnis die
 * betroffenen Takte (siehe exportScore()); ob trotzdem übernommen wird, entscheidet der Benutzer. Die Audiospur löst
 * der Server aus der Originaldatei, ihre Sync-Punkte stehen im alphaTex.
 * @param {File} file Guitar-Pro-Datei (GP3 bis GP8)
 * @returns {Promise<{meta: Object<string, string>, tex: string, loss: ?ScoreLoss, changes:
 *   import('./conflicts.js').Change[], lyrics: import('./conflicts.js').LeftoverLyrics[], shortBeats:
 *   ?{name: string, wip: {reason: string, tracks: string[]}}}>} Angaben (title, artist, die
 *   Felder aus INFO_FIELDS, notes;
 *   leere Texte, wenn die Datei sie nicht enthält), Noten als alphaTex, was beim Umwandeln verloren ging (null:
 *   nichts),
 *   was der Konfliktlöser geändert hat, nicht übernommener Liedtext (für Chord-Dateien im Upload-Ordner) und zu kurze
 *   Schläge (64tel …, die der Editor nicht unterstützt) mit Name und Baustelle der Spuren (null: keine)
 * @throws {Error} wenn die Datei nicht lesbar ist oder alphaTab das Ergebnis nicht lesen kann
 */
export async function readGpFile(file) {
    const alphaTab = await loadAlphaTab();

    /** @type {Score} */
    let score;
    try {
        score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(await file.arrayBuffer()));
    } catch (err) {
        throw new Error('Die Datei konnte nicht als Guitar-Pro-Datei gelesen werden.');
    }
    const meta = {
        title: score.title.trim(),
        artist: score.artist.trim(),
        ...Object.fromEntries(Object.entries(INFO_FIELDS).map(([field, prop]) => [field, score[prop].trim()])),
        notes: score.notices.trim(),
    };
    for (const prop of ['title', 'artist', 'notices', ...Object.values(INFO_FIELDS)]) score[prop] = '';
    // Ohne Katalog (Netzfehler) behalten die Akkorde ihren eigenen meistgenutzten Griff.
    const chordCatalog = await loadChordCatalogOrEmpty();
    cleanImportedScore(alphaTab, score, chordCatalog);
    const resolved = resolveConflicts(alphaTab, writeScore(alphaTab, score), chordCatalog);
    const result = parseScore(alphaTab, resolved.tex);
    const short = tracksWithShortBeats(result);
    return {
        meta, changes: resolved.changes, lyrics: resolved.lyrics,
        // Der Grund einer Baustelle ist auf dem Server auf 5000 Zeichen begrenzt.
        shortBeats: short.length ? {
            name: shortBeatsName(short),
            wip: {reason: describeShortBeats(short).slice(0, 5000), tracks: short.map(t => t.name)},
        } : null,
        ...exportScore(alphaTab, result)
    };
}

/**
 * Begrenzt eine Zahl aus dem Formular auf einen Bereich.
 * @param {*} value Eingabe
 * @param {number} min kleinster Wert
 * @param {number} max größter Wert
 * @param {number} fallback Wert bei leerer oder ungültiger Eingabe
 * @returns {number} ganze Zahl
 */
function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) && String(value).trim() !== '' ? Math.min(max, Math.max(min, n)) : fallback;
}

/**
 * Liest ein Tuning wie "D A D G B E" (tiefe bis hohe Saite, ohne Oktave). Die Oktave jeder Saite ist die, die der
 * Standard-Tuning am nächsten liegt.
 * @param {?string} tuning Tuning, ein Ton je Saite
 * @param {number[]} [standard] Standard-Tuning als MIDI-Tonhöhen, tiefste Saite zuerst (bei sechs Saiten E A D G B E)
 * @returns {?number[]} MIDI-Tonhöhen, tiefste Saite zuerst; null, wenn es nicht so viele gültige Töne sind wie standard
 */
export function parseTuningText(tuning, standard = STANDARD_TUNING) {
    const notes = (tuning ?? '').trim().split(/\s+/);
    if (notes.length !== standard.length || notes.some(n => PITCH_CLASSES[n.toUpperCase()] === undefined)) {
        return null;
    }
    return notes.map((n, i) => {
        const below = (standard[i] - PITCH_CLASSES[n.toUpperCase()]) % 12;
        return standard[i] - below + (below > 6 ? 12 : 0);
    });
}

/**
 * Bringt die Eingabe eines Tuning-Felds in die Form "D A D G B E": Großbuchstaben, Töne durch Leerzeichen getrennt
 * (fehlen sie, wird jedes Zeichen ein Ton, mit # für Kreuz), zu viele Töne fallen weg, fehlende und ungültige werden
 * durch die der Standard-Stimmung ersetzt. Eingabe leer oder "Standard" ergibt die Standard-Stimmung.
 * @param {?string} text Eingabe
 * @param {string[]} standard Töne der Standard-Stimmung von tief nach hoch, z. B. ["E", "A", "D", "G", "B", "E"]
 * @returns {string} genau so viele Töne wie standard, mit Leerzeichen getrennt, Kreuze statt Bs
 */
export function normalizeTuningText(text, standard) {
    const raw = (text ?? '').trim().toUpperCase();
    const tokens = raw === 'STANDARD' ? [] : /\s/.test(raw) ? raw.split(/\s+/) : raw.match(/[A-H]#?|./g) ?? [];
    return standard.map((name, i) => {
        const pitchClass = PITCH_CLASSES[tokens[i]];
        return pitchClass === undefined ? name : NOTE_NAMES[pitchClass];
    }).join(' ');
}

/**
 * Wandelt ein Tuning wie "D A D G B E" (tiefe bis hohe Saite, ohne Oktave) in die Schreibweise von alphaTex um
 * (siehe parseTuningText()). Alles außer sechs gültigen Tönen ergibt das Standard-Tuning.
 * @param {?string} tuning Tuning aus dem Formular
 * @returns {string} hohe bis tiefe Saite mit Oktave, z. B. "E4 B3 G3 D3 A2 D2"
 */
function tuningToAlphaTex(tuning) {
    const midi = parseTuningText(tuning) ?? STANDARD_TUNING;
    return midi.slice().reverse().map(m => NOTE_NAMES[m % 12] + (Math.floor(m / 12) - 1)).join(' ');
}

/**
 * Erzeugt die Noten für einen manuell angelegten Song (jeder Song hat Noten): eine Gitarrenspur (Instrument
 * Akustikgitarre, docs/Instrumente.md) mit NEW_SCORE_BARS Takten im 4/4 mit je einer Ganztaktpause, dazu Tempo,
 * Tuning, Kapodaster und Tonart aus dem Formular.
 * @param {{tempo?: (number|string), tuning?: string, capo?: (number|string), key?: string}} music Angaben aus dem
 *   Formular; leer oder ungültig ergibt Tempo 120, Standard-Tuning, ohne Capo und C-Dur
 * @returns {Promise<string>} alphaTex
 */
export async function createScore(music) {
    const alphaTab = await loadAlphaTab();
    const capo = clampInt(music.capo, 0, 24, 0);
    const tex = `\\tempo ${clampInt(music.tempo, 1, 400, 120)}\n\\track "Gitarre"\n`
        + `\\tuning (${tuningToAlphaTex(music.tuning)})\n` + (capo ? `\\capo ${capo}\n` : '')
        + Array(NEW_SCORE_BARS).fill('r.1').join(' | ');
    const score = parseScore(alphaTab, tex);
    setInstrument(alphaTab, score.tracks[0], instrumentByKey('guitar'));
    // Tonart direkt im Modell setzen: Der Exporter schreibt sie dann in der Form, die alphaTex selbst erwartet.
    const key = (music.key ?? '').trim();
    const isMinor = MINOR_KEYS.includes(key);
    const keyIndex = (isMinor ? MINOR_KEYS : MAJOR_KEYS).indexOf(key);
    if (keyIndex >= 0) {
        for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
            bar.keySignature = keyIndex - 7;
            bar.keySignatureType = isMinor ? alphaTab.model.KeySignatureType.Minor : alphaTab.model.KeySignatureType.Major;
        }
    }
    return writeScore(alphaTab, score);
}

/**
 * Setzt Titel und Interpret aus song.json ins Modell (im alphaTex stehen sie nicht).
 * @param {Score} score Noten
 * @param {import('./api.js').Song} song Song
 * @returns {void}
 */
export function applySongMeta(score, song) {
    score.title = song.title;
    score.artist = song.artist ?? '';
}

/**
 * Erzeugt eine vollständige Guitar-Pro-Datei für den Download: Noten aus alphaTex, Titel, Interpret, Beschreibung
 * (notes) und die weiteren Angaben aus song.json, dazu die Audiospur mit den Sync-Punkten. Geschrieben wird das
 * aktuelle .gp-Format (Guitar Pro 7 und 8).
 * @param {import('./api.js').Song} song Song
 * @param {string} tex Inhalt von score.atex
 * @param {?Uint8Array} audio Inhalt von audio.mp3, null ohne Audiospur
 * @returns {Promise<File>} GP-Datei, benannt "Interpret - Titel.gp"
 */
export async function exportGpFile(song, tex, audio) {
    const alphaTab = await loadAlphaTab();
    const score = parseScore(alphaTab, tex);
    applySongMeta(score, song);
    score.notices = song.notes ?? '';
    for (const [field, prop] of Object.entries(INFO_FIELDS)) score[prop] = song[field] ?? '';
    if (audio) {
        const backingTrack = new alphaTab.model.BackingTrack();
        backingTrack.rawAudioFile = audio;
        score.backingTrack = backingTrack;
    }
    const bytes = new alphaTab.exporter.Gp7Exporter().export(score);
    const name = [song.artist, song.title].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|]/g, '') || 'Song';
    return new File([bytes], `${name}.gp`, {type: 'application/octet-stream'});
}


// --------------------------------------------------------------------------------------------------------------------
// Noten ändern
// --------------------------------------------------------------------------------------------------------------------
//
// Bearbeitungsschritte am Modell von alphaTab für die Bearbeitungsseite (editor.js): Bünde setzen und löschen,
// Dauer, Pausen, Haltebögen, Effekte, Schläge und Takte einfügen und löschen. Jede Funktion ändert nur das Modell;
// danach schreibt der Editor es als alphaTex und liest es neu ein (so stimmen alle abgeleiteten Werte wie Indizes,
// Verkettungen und Abspielzeiten wieder).
//
// Saiten zählen wie in alphaTab: 1 = tiefste Saite. Bearbeitet wird nur die erste Stimme eines Takts (kein Song des
// Gitarrenbuchs nutzt mehrere Stimmen, deshalb gibt es dafür kein Bedienelement).
//
// --------------------------------------------------------------------------------------------------------------------

/** Notenwerte von lang nach kurz, wie alphaTab sie zählt (1 = Ganze, 32 = Zweiunddreißigstel). */
export const DURATIONS = [1, 2, 4, 8, 16, 32];

/**
 * Position des Cursors: Spur, Takt, Schlag (in der ersten Stimme) und Saite. Alles als Index bzw. Nummer, damit sie
 * das Neueinlesen nach jeder Änderung übersteht.
 * @typedef {Object} EditPosition
 * @property {number} track Index der Spur
 * @property {number} bar Index des Takts
 * @property {number} beat Index des Schlags in der ersten Stimme
 * @property {number} string Saite (1 = tiefste)
 */

/**
 * Notensystem einer Spur, das bearbeitet wird (das erste).
 * @param {Score} score Noten
 * @param {number} track Index der Spur
 * @returns {?Staff}
 */
export function editStaff(score, track) {
    return score.tracks[track]?.staves[0] ?? null;
}

/**
 * Schlag an einer Position.
 * @param {Score} score Noten
 * @param {EditPosition} pos Position
 * @returns {?Beat} null, wenn es ihn nicht gibt
 */
export function beatAt(score, pos) {
    return editStaff(score, pos.track)?.bars[pos.bar]?.voices[0]?.beats[pos.beat] ?? null;
}

/**
 * Note eines Schlags auf einer Saite.
 * @param {Beat} beat Schlag
 * @param {number} string Saite
 * @returns {?Note}
 */
export function noteOn(beat, string) {
    return beat.notes.find(n => n.string === string) ?? null;
}

/**
 * Bringt eine Position in gültige Grenzen (z. B. nach dem Löschen eines Takts).
 * @param {Score} score Noten
 * @param {EditPosition} pos Position
 * @returns {EditPosition} gültige Position
 */
export function clampPosition(score, pos) {
    const staff = editStaff(score, pos.track) ?? editStaff(score, 0);
    const track = staff.track.index;
    const bar = Math.max(0, Math.min(pos.bar, staff.bars.length - 1));
    const beats = staff.bars[bar].voices[0]?.beats.length ?? 1;
    const beat = Math.max(0, Math.min(pos.beat, beats - 1));
    const strings = staff.tuning.length || 1;
    const string = Math.max(1, Math.min(pos.string, strings));
    return {track, bar, beat, string};
}

/**
 * Nächster bzw. voriger Schlag, über Taktgrenzen hinweg.
 * @param {Score} score Noten
 * @param {EditPosition} pos Position
 * @param {number} step +1 oder -1
 * @returns {EditPosition} neue Position (am Anfang bzw. Ende bleibt sie stehen)
 */
export function stepBeat(score, pos, step) {
    const staff = editStaff(score, pos.track);
    let {bar, beat} = pos;
    beat += step;
    if (beat < 0) {
        if (bar === 0) return pos;
        bar--;
        beat = staff.bars[bar].voices[0].beats.length - 1;
    } else if (beat >= staff.bars[bar].voices[0].beats.length) {
        if (bar === staff.bars.length - 1) return pos;
        bar++;
        beat = 0;
    }
    return {...pos, bar, beat};
}

/**
 * Setzt den Bund auf einer Saite: ändert die Note dort oder legt sie an. Aus einer Pause wird dabei eine Note; ein
 * Haltebogen zur Note fällt weg, weil sie jetzt anders klingt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {number} string Saite
 * @param {number} fret Bund
 * @returns {void}
 */
export function setFret(alphaTab, beat, string, fret) {
    let note = noteOn(beat, string);
    if (!note) {
        note = new alphaTab.model.Note();
        note.string = string;
        beat.addNote(note);
    }
    note.fret = fret;
    note.isTieDestination = false;
    // Eine leere Stimme (weitere Stimmen ohne Inhalt) hat nur einen Platzhalter, den der Exporter übergeht; finish()
    // berechnet das neu.
    if (beat.isEmpty || beat.voice.isEmpty) {
        beat.isEmpty = false;
        beat.voice.bar.finish(new alphaTab.Settings());
    }
}

/**
 * Löscht die Note auf einer Saite; war es die letzte, wird der Schlag zur Pause.
 * @param {Beat} beat Schlag
 * @param {number} string Saite
 * @returns {boolean} ob es dort eine Note gab
 */
export function deleteNote(beat, string) {
    const note = noteOn(beat, string);
    if (note) beat.removeNote(note);
    return !!note;
}

/**
 * Macht einen Schlag zur Pause (alle Noten weg). Eine Pause bleibt Pause.
 * @param {Beat} beat Schlag
 * @returns {void}
 */
export function makeRest(beat) {
    for (const note of [...beat.notes]) beat.removeNote(note);
}

/**
 * Setzt die Dauer eines Schlags.
 * @param {Beat} beat Schlag
 * @param {number} duration Notenwert (siehe DURATIONS)
 * @returns {void}
 */
export function setDuration(beat, duration) {
    beat.duration = duration;
}

/**
 * Verlängert bzw. verkürzt einen Schlag um eine Stufe (ein Fähnchen weniger bzw. mehr, wie "+" und "-" in Guitar Pro).
 * @param {Beat} beat Schlag
 * @param {number} step +1 = kürzer, -1 = länger
 * @returns {boolean} ob es noch eine Stufe gab
 */
export function stepDuration(beat, step) {
    const index = DURATIONS.indexOf(beat.duration) + step;
    if (index < 0 || index >= DURATIONS.length) return false;
    beat.duration = DURATIONS[index];
    return true;
}

/**
 * Schaltet die Punktierung um: gesetzt wird die gewählte Zahl von Punkten, ist sie schon gesetzt, keine.
 * @param {Beat} beat Schlag
 * @param {number} dots 1 oder 2
 * @returns {void}
 */
export function toggleDots(beat, dots) {
    setDots(beat, beat.dots === dots ? 0 : dots);
}

/**
 * Setzt die Punktierung eines Schlags.
 * @param {Beat} beat Schlag
 * @param {number} dots 0, 1 oder 2
 * @returns {void}
 */
export function setDots(beat, dots) {
    beat.dots = dots;
}

/**
 * Schaltet die Triolennote um (drei davon in der Zeit von zweien).
 * @param {Beat} beat Schlag
 * @returns {void}
 */
export function toggleTriplet(beat) {
    setTriplet(beat, !isTriplet(beat));
}

/**
 * Ob ein Schlag eine Triolennote ist (drei davon in der Zeit von zweien).
 * @param {Beat} beat Schlag
 * @returns {boolean}
 */
export function isTriplet(beat) {
    return beat.tupletNumerator === 3 && beat.tupletDenominator === 2;
}

/**
 * Macht einen Schlag zur Triolennote oder wieder zur normalen Note.
 * @param {Beat} beat Schlag
 * @param {boolean} on Triolennote an
 * @returns {void}
 */
export function setTriplet(beat, on) {
    beat.tupletNumerator = on ? 3 : -1;
    beat.tupletDenominator = on ? 2 : -1;
}

/**
 * Schaltet den Haltebogen der Note auf einer Saite um. Gehalten wird die Note des vorigen Schlags auf derselben
 * Saite: Fehlt sie dort, legt der Bogen sie an (mit deren Bund).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {?Beat} previous voriger Schlag derselben Spur (auch im Takt davor)
 * @param {number} string Saite
 * @returns {boolean} ob sich etwas geändert hat (ohne Note davor gibt es keinen Bogen)
 */
export function toggleTie(alphaTab, beat, previous, string) {
    const note = noteOn(beat, string);
    if (note?.isTieDestination) {
        note.isTieDestination = false;
        return true;
    }
    const origin = previous ? noteOn(previous, string) : null;
    if (!origin) return false;
    setFret(alphaTab, beat, string, origin.fret);
    noteOn(beat, string).isTieDestination = true;
    return true;
}

/**
 * Schaltet eine Eigenschaft der Note auf einer Saite um, z. B. Dead Note oder Vibrato.
 * @param {?Note} note Note (ohne Note passiert nichts)
 * @param {string} prop Eigenschaft von Note (isDead, vibrato, slideOutType, isHammerPullOrigin, accidentalMode)
 * @param {*} on Wert für "an"
 * @param {*} off Wert für "aus"
 * @returns {boolean} ob es eine Note gab
 */
export function toggleNoteProp(note, prop, on, off) {
    if (!note) return false;
    note[prop] = note[prop] === on ? off : on;
    return true;
}

/**
 * Setzt bzw. entfernt die Betonung (Akzent) an allen Noten eines Schlags.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {boolean} on betont
 * @returns {void}
 */
export function setAccent(alphaTab, beat, on) {
    for (const note of beat.notes) {
        note.accentuated = on ? alphaTab.model.AccentuationType.Normal : alphaTab.model.AccentuationType.None;
    }
}

/**
 * Verschiebt die Note auf einer Saite um Halbtöne (Bund ±1), solange sie auf der Saite bleibt. Steht dort noch keine,
 * legt "höher" eine an (Bund 0); steht dort die 0, entfernt "tiefer" sie.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {number} string Saite
 * @param {number} delta +1 oder -1
 * @returns {boolean} ob sich etwas geändert hat
 */
export function shiftSemitone(alphaTab, beat, string, delta) {
    const note = noteOn(beat, string);
    if (!note) {
        if (delta < 0) return false;
        setFret(alphaTab, beat, string, 0);
        return true;
    }
    if (note.fret === 0 && delta < 0) {
        beat.removeNote(note);
        return true;
    }
    if (note.fret + delta < 0 || note.fret + delta > MAX_FRET) return false;
    note.fret += delta;
    note.isTieDestination = false;
    return true;
}

/**
 * Töne der Tonleiter zu einer Vorzeichnung als Tonhöhenklassen (0 = C): Dur und die parallele Moll haben dieselben.
 * @param {number} sharps Vorzeichnung: Kreuze positiv, Be negativ (KeySignature in alphaTab)
 * @returns {Set<number>}
 */
export function scalePitchClasses(sharps) {
    return /** @type {Set<number>} */ (new Set([0, 2, 4, 5, 7, 9, 11].map(p => (((p + 7 * sharps) % 12) + 12) % 12)));
}

/**
 * Schiebt die Note auf einer Saite zum nächsten höheren bzw. tieferen Ton, dessen Tonhöhenklasse in einer Menge liegt
 * (Tonleiter, Akkord); die Note bleibt auf der Saite.
 * @param {Beat} beat Schlag
 * @param {number} string Saite
 * @param {Set<number>} classes erlaubte Tonhöhenklassen (0 = C)
 * @param {1|-1} direction höher oder tiefer
 * @returns {boolean} false ohne Note, ohne passenden Ton innerhalb einer Oktave oder wenn der Bund nicht geht
 */
export function shiftToPitch(beat, string, classes, direction) {
    const note = noteOn(beat, string);
    if (!note) return false;
    let step = direction;
    while (Math.abs(step) <= 12 && !classes.has((((note.realValue + step) % 12) + 12) % 12)) step += direction;
    if (Math.abs(step) > 12 || note.fret + step < 0 || note.fret + step > MAX_FRET) return false;
    note.fret += step;
    note.isTieDestination = false;
    return true;
}

/**
 * Fügt links neben einem Schlag einen neuen ein: eine Pause mit derselben Dauer.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag, links von dem eingefügt wird
 * @returns {void}
 */
export function insertBeat(alphaTab, beat) {
    const voice = beat.voice;
    const added = new alphaTab.model.Beat();
    added.duration = beat.duration;
    added.voice = voice;
    voice.beats.splice(voice.beats.indexOf(beat), 0, added);
}

/**
 * Fügt rechts neben einem Schlag einen neuen ein: eine Pause mit derselben Dauer (auch am Ende des Takts).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag, rechts von dem eingefügt wird
 * @returns {void}
 */
export function insertBeatAfter(alphaTab, beat) {
    const voice = beat.voice;
    const added = new alphaTab.model.Beat();
    added.duration = beat.duration;
    added.voice = voice;
    voice.beats.splice(voice.beats.indexOf(beat) + 1, 0, added);
}

/**
 * Löscht einen Schlag. Der letzte Schlag eines Takts bleibt und wird zur Pause.
 * @param {Beat} beat Schlag
 * @returns {void}
 */
export function deleteBeat(beat) {
    const beats = beat.voice.beats;
    if (beats.length === 1) makeRest(beat);
    else beats.splice(beats.indexOf(beat), 1);
}

/** Eigenschaften einer Note, die die Pipette mit den Tönen überträgt (Betonung gehört zum Anschlag). */
const BRUSH_NOTE_PROPS = ['string', 'fret', 'isDead', 'isGhost', 'isPalmMute', 'isTieDestination',
    'isHammerPullOrigin', 'slideOutType', 'vibrato', 'accidentalMode'];

/**
 * Notenwerte und Töne eines Schlags für die Pipette.
 * @typedef {Object} BrushNotes
 * @property {number} duration Notenwert
 * @property {number} dots Punkte
 * @property {boolean} triplet Triolennote
 * @property {Object<string, *>[]} notes je Note die Werte aus BRUSH_NOTE_PROPS, dazu bend ([Stelle, Wert][] oder null)
 */

/**
 * Liest Notenwert und Töne eines Schlags (Pipette).
 * @param {Beat} beat Schlag
 * @returns {BrushNotes}
 */
export function brushNotes(beat) {
    return {
        duration: beat.duration, dots: beat.dots, triplet: isTriplet(beat), notes: beat.notes.map(note => ({
            ...Object.fromEntries(BRUSH_NOTE_PROPS.map(p => [p, note[p]])),
            bend: note.hasBend ? note.bendPoints.map(p => [p.offset, p.value]) : null,
        }))
    };
}

/**
 * Setzt Notenwert und Töne eines Schlags (Pipette); eine Betonung des Schlags bleibt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {BrushNotes} data aus brushNotes()
 * @returns {void}
 */
export function applyBrushNotes(alphaTab, beat, data) {
    const accent = beat.notes.some(n => n.accentuated);
    makeRest(beat);
    beat.duration = data.duration;
    setDots(beat, data.dots);
    setTriplet(beat, data.triplet);
    for (const values of data.notes) {
        const note = new alphaTab.model.Note();
        for (const prop of BRUSH_NOTE_PROPS) note[prop] = values[prop];
        if (values.bend) {
            for (const [offset, value] of values.bend) note.addBendPoint(new alphaTab.model.BendPoint(offset, value));
            note.bendType = alphaTab.model.BendType.Bend;
        }
        if (accent) note.accentuated = alphaTab.model.AccentuationType.Normal;
        beat.addNote(note);
    }
    beat.isEmpty = false;
}

/**
 * Anschlag eines Schlags für die Pipette: Plektrum, Anschlagpfeil bzw. Arpeggio, Ausblenden, Betonung.
 * @typedef {{pickStroke: number, brushType: number, fade: number, accent: boolean}} BrushStroke
 */

/**
 * Liest den Anschlag eines Schlags (Pipette).
 * @param {Beat} beat Schlag
 * @returns {BrushStroke}
 */
export function brushStroke(beat) {
    return {
        pickStroke: beat.pickStroke, brushType: beat.brushType, fade: beat.fade,
        accent: beat.notes.some(n => n.accentuated)
    };
}

/**
 * Setzt den Anschlag eines Schlags (Pipette); die Betonung gilt für alle seine Noten.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag
 * @param {BrushStroke} data aus brushStroke()
 * @returns {void}
 */
export function applyBrushStroke(alphaTab, beat, data) {
    beat.pickStroke = data.pickStroke;
    beat.brushType = data.brushType;
    beat.fade = data.fade;
    const {AccentuationType} = alphaTab.model;
    for (const note of beat.notes) note.accentuated = data.accent ? AccentuationType.Normal : AccentuationType.None;
}

/**
 * Stellt Indizes und Verkettungen von Takten wieder her, nachdem Takte eingefügt oder gelöscht wurden. Der Exporter
 * vergleicht jeden Takt mit dem vorigen (Taktart, Tonart, …) und braucht sie deshalb richtig. Ein Auftakt kann nur
 * Takt 1 sein; kommt ein Takt davor, ist er ein gewöhnlicher (zu kurzer) Takt.
 * @param {Score} score Noten
 * @returns {void}
 */
export function relinkBars(score) {
    score.masterBars.forEach((mb, i, all) => {
        mb.index = i;
        if (i > 0) mb.isAnacrusis = false;
        mb.previousMasterBar = all[i - 1] ?? null;
        mb.nextMasterBar = all[i + 1] ?? null;
    });
    for (const track of score.tracks) for (const staff of track.staves) {
        staff.bars.forEach((bar, i, all) => {
            bar.index = i;
            bar.previousBar = all[i - 1] ?? null;
            bar.nextBar = all[i + 1] ?? null;
        });
    }
}

/**
 * Fügt vor einem Takt einen leeren ein (in allen Spuren Pausen so lang wie die Taktart, fillEmptyBar()), mit
 * Taktart, Tonart und Schlüssel des Takts davor bzw. danach. Sync-Punkte hängen an den Takten und wandern mit.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {number} index Index des neuen Takts
 * @returns {void}
 */
export function insertBar(alphaTab, score, index) {
    const model = score.masterBars[Math.max(0, index - 1)];
    const mb = new alphaTab.model.MasterBar();
    mb.timeSignatureNumerator = model.timeSignatureNumerator;
    mb.timeSignatureDenominator = model.timeSignatureDenominator;
    mb.tripletFeel = model.tripletFeel;
    mb.score = score;
    score.masterBars.splice(index, 0, mb);
    for (const track of score.tracks) for (const staff of track.staves) {
        const neighbour = staff.bars[Math.max(0, index - 1)];
        const bar = new alphaTab.model.Bar();
        bar.staff = staff;
        bar.clef = neighbour.clef;
        bar.keySignature = neighbour.keySignature;
        bar.keySignatureType = neighbour.keySignatureType;
        fillEmptyBar(alphaTab, bar, mb.calculateDuration(false));
        staff.bars.splice(index, 0, bar);
    }
    relinkBars(score);
    // Sonst gelten die neuen Stimmen als leer, und der Exporter schreibt die Takte ohne Pause.
    const settings = new alphaTab.Settings();
    for (const track of score.tracks) for (const staff of track.staves) staff.bars[index].finish(settings);
}

/**
 * Löscht einen Takt in allen Spuren. Der letzte Takt des Songs bleibt.
 * @param {Score} score Noten
 * @param {number} index Index des Takts
 * @returns {boolean} ob gelöscht wurde
 */
export function deleteBar(score, index) {
    if (score.masterBars.length < 2) return false;
    // Ein Abschnitt am gelöschten Takt geht auf den nächsten über, sonst verschwände er.
    const removed = score.masterBars[index];
    const next = score.masterBars[index + 1];
    if (removed.section && next && !next.section) next.section = removed.section;
    score.masterBars.splice(index, 1);
    for (const track of score.tracks) for (const staff of track.staves) staff.bars.splice(index, 1);
    relinkBars(score);
    return true;
}

/**
 * Wie voll ein Takt ist: Summe der Schläge der ersten Stimme gegenüber der Taktart (bei einem Auftakt barLength()).
 * @param {Bar} bar Takt (aus frisch eingelesenen Noten, mit Abspielzeiten)
 * @returns {number} Ticks zu viel (positiv) bzw. zu wenig (negativ); 0 = voll
 */
export function barFill(bar) {
    const beats = bar.voices[0]?.beats ?? [];
    const used = beats.reduce((sum, b) => sum + b.playbackDuration, 0);
    return used - barLength(bar.masterBar);
}

/** Höhen der Bend-Stufen in Vierteltönen (so zählt alphaTab): ½, full (ein Ganzton), 1½. */
const BEND_STEPS = [2, 4, 6];

/**
 * Schaltet den Bend einer Note eine Stufe weiter: kein Bend → ½ → full → 1½ → kein Bend. Als Bend wird der Ton
 * hochgezogen, als Pre-Bend & Release (release) gezogen angeschlagen und losgelassen. Punkte [Position 0–60, Höhe]:
 * in einem Viertel der Zeit hoch bzw. herunter, dann gehalten. Hat die Note die andere Art (oder eine aus Guitar Pro,
 * z. B. Bend & Release), beginnt es wieder bei ½.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {?Note} note Note (ohne Note passiert nichts)
 * @param {boolean} [release] Pre-Bend & Release statt Bend
 * @returns {boolean} ob es eine Note gab
 */
export function cycleBend(alphaTab, note, release = false) {
    if (!note) return false;
    const {BendType} = alphaTab.model;
    const type = release ? BendType.PrebendRelease : BendType.Bend;
    const current = note.hasBend && note.bendType === type ? Math.max(...note.bendPoints.map(p => p.value)) : 0;
    const next = BEND_STEPS[BEND_STEPS.indexOf(current) + 1];
    note.bendPoints = null;
    if (next === undefined) {
        note.bendType = BendType.None;
        return true;
    }
    const points = release ? [[0, next], [15, 0], [60, 0]] : [[0, 0], [15, next], [60, next]];
    for (const [offset, value] of points) note.addBendPoint(new alphaTab.model.BendPoint(offset, value));
    note.bendType = type;
    return true;
}

/**
 * Takte von einem Takt an bis vor die nächste Änderung einer Eigenschaft: Wer die Taktart (o. Ä.) ab Takt 5 ändert,
 * ändert sie bis dorthin, wo sie sich ohnehin wieder ändert.
 * @param {Array<Object>} items Takte (masterBars oder bars einer Stimme)
 * @param {number} from erster Takt
 * @param {function(Object): string} valueOf Eigenschaft als Vergleichswert
 * @returns {Array<Object>} betroffene Takte
 */
function rangeUntilChange(items, from, valueOf) {
    const start = valueOf(items[from]);
    const range = [];
    for (let i = from; i < items.length && valueOf(items[i]) === start; i++) range.push(items[i]);
    return range;
}

/**
 * Setzt die Taktart ab einem Takt (bis zur nächsten Änderung) bzw. für den ganzen Song.
 * @param {Score} score Noten
 * @param {number} from erster Takt
 * @param {number} numerator Zähler
 * @param {number} denominator Nenner
 * @param {boolean} [all] für alle Takte
 * @returns {void}
 */
export function setTimeSignature(score, from, numerator, denominator, all = false) {
    const bars = all ? score.masterBars
        : rangeUntilChange(score.masterBars, from, mb => `${mb.timeSignatureNumerator}/${mb.timeSignatureDenominator}`);
    for (const mb of bars) {
        mb.timeSignatureNumerator = numerator;
        mb.timeSignatureDenominator = denominator;
    }
}

/**
 * Länge eines Takts für die Prüfungen: die Taktart; bei einem Auftakt sein Inhalt (die längste Spur), höchstens aber
 * die Taktart.
 * @param {import('../../../types/alphatab').model.MasterBar} mb Takt (aus frisch eingelesenen Noten)
 * @returns {number} Ticks
 */
export function barLength(mb) {
    return mb.isAnacrusis ? Math.min(mb.calculateDuration(), mb.calculateDuration(false)) : mb.calculateDuration();
}

/**
 * Neue Pausen über eine Länge, mit möglichst wenigen Notenwerten (splitTicks()); eine Ganze passt nur in 4/4.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {number} ticks Länge
 * @returns {Beat[]} leer, wenn sich die Länge nicht in Notenwerte teilen lässt
 */
export function newRests(alphaTab, ticks) {
    return (splitTicks(Math.round(ticks)) ?? []).map(({duration, dots}) => {
        const rest = new alphaTab.model.Beat();
        rest.duration = duration;
        rest.dots = dots;
        return rest;
    });
}

/**
 * Kein Takt bleibt leer, in keiner Spur: Ist die erste Stimme leer (ohne Schläge oder nur mit dem Platzhalter, den
 * alphaTab leeren Takten gibt, und den der Exporter weglässt), bekommt sie Pausen über die Länge. Weitere Stimmen
 * dürfen leer sein. Verkettet und berechnet wird der Takt beim Schreiben (linkBeats()) bzw. mit finish().
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Bar} bar Takt, wird geändert
 * @param {number} ticks Länge: die Taktart, bei einem Auftakt barLength()
 * @returns {boolean} ob gefüllt wurde
 */
export function fillEmptyBar(alphaTab, bar, ticks) {
    let voice = bar.voices[0];
    if (voice?.beats.length && !voice.isEmpty) return false;
    if (!voice) {
        voice = new alphaTab.model.Voice();
        bar.addVoice(voice);
    }
    const rests = newRests(alphaTab, ticks);
    voice.beats = [];
    for (const rest of rests.length ? rests : newRests(alphaTab, WHOLE_TICKS)) voice.addBeat(rest);
    return true;
}

/**
 * Stimmen von Takt 1 und wie viele Pausen am Anfang alle mit Inhalt (Noten, Akkorde, Silben) gemeinsam haben. Ein
 * Text über einer Pause zählt nicht (z. B. "Lead Guitar" am Anfang einer Spur): Er wandert beim Auftakt mit, siehe
 * setAnacrusis(). Eine Pause, die über diese Grenze reicht, muss sich dort teilen lassen, sonst endet die Grenze vor
 * ihr.
 * @param {Score} score Noten
 * @returns {{voices: Voice[], filled: Voice[], cut: number}} Stimmen mit Schlägen, davon die mit Inhalt, gemeinsame
 *   Pausen in Ticks (Infinity ohne Inhalt)
 */
function firstBarRests(score) {
    /** @type {Voice[]} */
    const voices = [];
    for (const track of score.tracks) for (const staff of track.staves) {
        for (const voice of staff.bars[0]?.voices ?? []) if (voice.beats.length) voices.push(voice);
    }

    /** @param {Beat} beat @returns {boolean} */
    const content = beat => !beat.isRest || !!beat.chordId || !!beat.lyrics?.some(l => l);
    const filled = voices.filter(v => v.beats.some(content));
    let cut = Math.min(...filled.map(v => timeline(v).find(e => content(e.beat)).start));
    for (let changed = true; changed;) {
        changed = false;
        for (const voice of filled) {
            const across = timeline(voice).find(e => e.start < cut && cut < e.end);
            if (across && (across.beat.hasTuplet || !splitTicks(across.end - cut))) {
                cut = across.start;
                changed = true;
            }
        }
    }
    return {voices, filled, cut};
}

/**
 * Ob Takt 1 beim Import ein Auftakt wird: Er ist kürzer als Takt 2 mit eigener Taktart (z. B. 7/16 vor 3/4), oder
 * alle Spuren beginnen dort mit Pausen.
 * @param {Score} score Noten
 * @returns {boolean}
 */
function isImplicitAnacrusis(score) {
    const [first, second] = score.masterBars;
    if (!second || first.isAnacrusis) return false;
    const cut = firstBarRests(score).cut;
    return cut > 0 && cut < Infinity || first.calculateDuration() < second.calculateDuration()
        && first.timeSignatureNumerator * second.timeSignatureDenominator
        !== second.timeSignatureNumerator * first.timeSignatureDenominator;
}

/**
 * Passt die Sync-Punkte in Takt 1 an, wenn dort Pausen am Anfang wegfallen: Was in der Audiospur vor dem neuen Anfang
 * lag, rückt um die Zeit der Pausen nach hinten (Tempo der Audiospur bis zum nächsten Sync-Punkt, sonst das notierte),
 * die übrigen behalten ihre Stelle in den Noten.
 * @param {Score} score Noten, Takt 1 noch mit den Pausen
 * @param {number} cut wegfallende Pausen in Ticks
 * @param {number} length neue Länge von Takt 1 in Ticks
 * @returns {void}
 */
function shiftFirstSyncPoints(score, cut, length) {
    const first = score.masterBars[0];
    if (!cut || !first.syncPoints?.length) return;
    const old = first.calculateDuration(false);
    const points = score.masterBars.flatMap(mb => (mb.syncPoints ?? []).map(p => ({
        tick: mb.start + p.ratioPosition * mb.calculateDuration(false), ms: p.syncPointValue.millisecondOffset,
    }))).sort((a, b) => a.tick - b.tick);
    const next = points.find(p => p.tick >= cut);
    const msPerTick = next && next.tick > points[0].tick ? (next.ms - points[0].ms) / (next.tick - points[0].tick)
        : 60000 / (first.tempoAutomations[0]?.value ?? score.tempo) / QUARTER_TICKS;
    for (const p of first.syncPoints) {
        const tick = p.ratioPosition * old;
        if (tick < cut) p.syncPointValue.millisecondOffset += (cut - tick) * msPerTick;
        p.ratioPosition = Math.max(0, tick - cut) / length;
    }
}

/**
 * Macht Takt 1 zum Auftakt bzw. wieder zum vollen Takt und rechnet ihn um. Als Auftakt bekommt er die Taktart von
 * Takt 2, Pausen am Anfang, die alle Spuren mit Inhalt gemeinsam haben, fallen weg, und Spuren ohne Inhalt bekommen
 * Pausen so lang wie der Auftakt. Ohne Auftakt bekommt er die Taktart, die zu seiner Länge passt (z. B. 7/16).
 * Inhalt sind Noten, Akkorde und Silben; ein Text über einer wegfallenden Pause kommt auf den ersten Schlag, der
 * bleibt. Geht es nicht, bleibt alles unverändert.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @param {boolean} on Auftakt oder voller Takt
 * @returns {string} leer, wenn es geklappt hat; sonst warum nicht
 */
export function setAnacrusis(alphaTab, score, on) {
    const [first, second] = score.masterBars;
    const {voices, filled, cut} = firstBarRests(score);

    /** @param {Voice} voice @returns {number} */
    const end = voice => timeline(voice).at(-1)?.end ?? 0;
    if (!on) {
        const length = Math.max(0, ...voices.map(end));
        const den = [4, 8, 16, 32].find(d => length && length % (WHOLE_TICKS / d) === 0);
        if (!den) return 'Zur Länge des Auftakts passt keine Taktart.';
        first.isAnacrusis = false;
        first.timeSignatureNumerator = length / (WHOLE_TICKS / den);
        first.timeSignatureDenominator = den;
        return '';
    }
    if (!second) return 'Ein Auftakt braucht einen Takt danach.';
    const length = Math.max(0, ...filled.map(end)) - cut;
    const full = second.timeSignatureNumerator * WHOLE_TICKS / second.timeSignatureDenominator;
    const ts = `${second.timeSignatureNumerator}/${second.timeSignatureDenominator}`;
    if (length <= 0) return 'Takt 1 hat keinen Inhalt für einen Auftakt.';
    if (length > full) return `Takt 1 ist länger als ein ${ts}-Takt und kann kein Auftakt sein.`;
    if (length === full) return `Takt 1 füllt einen ${ts}-Takt, ein Auftakt ist kürzer.`;
    const rests = splitTicks(length);
    if (voices.length > filled.length && !rests) {
        return 'Für Spuren ohne Noten lässt sich der Auftakt nicht mit Pausen füllen.';
    }

    /**
     * Pausen in einer Stimme.
     * @param {Voice} voice Stimme
     * @param {{duration: number, dots: number}[]} parts Notenwerte der Pausen
     * @returns {Beat[]}
     */
    const restBeats = (voice, parts) => parts.map(({duration, dots}) => {
        const beat = new alphaTab.model.Beat();
        beat.voice = voice;
        beat.duration = duration;
        beat.dots = dots;
        return beat;
    });
    /**
     * Texte der Schläge, die wegfallen, auf den ersten Schlag, der bleibt (vor einen eigenen Text).
     * @param {Beat[]} removed wegfallende Schläge
     * @param {Beat} [kept] erster Schlag, der bleibt
     * @returns {void}
     */
    const keepTexts = (removed, kept) => {
        const texts = removed.map(b => b.text).filter(Boolean);
        if (kept && texts.length) kept.text = [...texts, kept.text].filter(Boolean).join(' ');
    };
    shiftFirstSyncPoints(score, cut, length);
    for (const voice of voices) {
        if (!filled.includes(voice)) {
            const removed = voice.beats.splice(0, voice.beats.length, ...restBeats(voice, rests));
            keepTexts(removed, voice.beats[0]);
            continue;
        }
        const before = timeline(voice).filter(e => e.start < cut);
        const across = before.find(e => e.end > cut);
        const removed = voice.beats.splice(0, before.length,
            ...(across ? restBeats(voice, splitTicks(across.end - cut)) : []));
        keepTexts(removed, voice.beats[0]);
    }
    first.timeSignatureNumerator = second.timeSignatureNumerator;
    first.timeSignatureDenominator = second.timeSignatureDenominator;
    first.isAnacrusis = true;
    for (const track of score.tracks) for (const staff of track.staves) staff.bars[0]?.finish(new alphaTab.Settings());
    return '';
}

/**
 * Setzt die Vorzeichen ab einem Takt (bis zur nächsten Änderung) bzw. für den ganzen Song, in allen Spuren.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {number} from erster Takt
 * @param {number} keySignature Vorzeichen: Kreuze positiv, Bes negativ
 * @param {boolean} minor Moll
 * @param {boolean} [all] für alle Takte
 * @returns {void}
 */
export function setKeySignature(alphaTab, score, from, keySignature, minor, all = false) {
    const type = minor ? alphaTab.model.KeySignatureType.Minor : alphaTab.model.KeySignatureType.Major;
    for (const track of score.tracks) for (const staff of track.staves) {
        const bars = all ? staff.bars : rangeUntilChange(staff.bars, from, b => `${b.keySignature}/${b.keySignatureType}`);
        for (const bar of bars) {
            bar.keySignature = keySignature;
            bar.keySignatureType = type;
        }
    }
}

/**
 * Setzt das Tempo am Anfang eines Takts, auf eine ganze Zahl gerundet. Am ersten Takt ist es das Tempo des
 * Songs; leer entfernt einen Tempowechsel (nicht am ersten Takt). Ein Tempowechsel bekommt einen Sync-Punkt, wenn der
 * Song welche hat (syncTempoBar()). Wechsel auf dasselbe Tempo entfallen danach im ganzen Song
 * (removeRedundantTempos()), auch der im Takt dahinter, wenn er jetzt nichts mehr ändert.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {number} index Takt
 * @param {?number} bpm Tempo in Vierteln je Minute; null entfernt den Wechsel
 * @returns {void}
 */
export function setTempo(alphaTab, score, index, bpm) {
    const mb = score.masterBars[index];
    if (bpm && index > 0) syncTempoBar(alphaTab, score, index);
    if (!bpm) {
        if (index > 0) mb.tempoAutomations = [];
    } else {
        const first = mb.tempoAutomations[0];
        if (first) first.value = roundTempo(bpm);
        else mb.tempoAutomations = [alphaTab.model.Automation.buildTempoAutomation(false, 0, roundTempo(bpm), 2)];
    }
    removeRedundantTempos(score);
}

/**
 * Tempo in der Partitur angeben: setzt am Anfang eines Takts das Tempo der Audiospur bis zur nächsten Tempoangabe
 * (recordingTempoRegion(), mit Sync-Punkt wie setTempo()). Ist es dasselbe wie davor, entsteht kein Wechsel.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten (Tempi und Sync-Punkte werden geändert)
 * @param {number} index Takt
 * @returns {?number} gesetztes Tempo; null ohne Sync-Punkt nach dem Takt (die Noten bleiben dann unverändert)
 */
export function setRecordedTempo(alphaTab, score, index) {
    const mb = score.masterBars[index];
    const added = !mb.tempoAutomations.length;
    // Erst ein Wechsel auf das bisherige Tempo, damit der Abschnitt an diesem Takt beginnt.
    if (added) {
        mb.tempoAutomations = [alphaTab.model.Automation.buildTempoAutomation(false, 0, tempoAt(score, index), 2)];
    }
    const region = recordingTempoRegion(alphaTab, score, index);
    if (!region) {
        if (added) mb.tempoAutomations = [];
        return null;
    }
    setTempo(alphaTab, score, index, region.recorded);
    return region.recorded;
}

/**
 * Takte in Abspielreihenfolge (mit Wiederholungen), wie die Wiedergabe sie spielt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @returns {PlayedBar[]}
 */
export function playedBars(alphaTab, score) {
    const midi = new alphaTab.midi.MidiFile();
    const generator = new alphaTab.midi.MidiFileGenerator(score, new alphaTab.Settings(),
        new alphaTab.midi.AlphaSynthMidiFileHandler(midi));
    generator.generate();
    const counts = new Map();
    return generator.tickLookup.masterBars.map(lookup => {
        const occurrence = counts.get(lookup.masterBar.index) ?? 0;
        counts.set(lookup.masterBar.index, occurrence + 1);
        return {masterBar: lookup.masterBar, occurrence, start: lookup.start, end: lookup.end};
    });
}

/**
 * Ein Tempowechsel braucht einen Sync-Punkt am Anfang seines Takts: Sonst verteilt die Wiedergabe die Zeit zwischen
 * den Sync-Punkten nach dem neuen Tempo, und alles bis zum nächsten verrutscht. Setzt ihn (in jeder Wiederholung des
 * Takts) an die Stelle, an der der Takt in der Audiospur jetzt beginnt, nicht vor ihren Anfang (dort gäbe es nichts,
 * woran sich die Wiedergabe ausrichten könnte; hinter ihr Ende räumt der Server auf, siehe
 * drop_sync_points_outside() in api/lib/file_store.php). Ohne Sync-Punkte im Song geschieht nichts.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, noch mit dem alten Tempo (Sync-Punkte werden ergänzt)
 * @param {number} index Takt
 * @returns {number} Anzahl der gesetzten Sync-Punkte
 */
export function syncTempoBar(alphaTab, score, index) {
    const synced = playbackSyncPoints(alphaTab, score);
    if (!synced.length) return 0;
    const points = score.exportFlatSyncPoints();
    let added = 0;
    for (const bar of playedBars(alphaTab, score)) {
        if (bar.masterBar.index !== index) continue;
        if (points.some(p => p.barIndex === index && p.barOccurence === bar.occurrence && p.barPosition === 0)) continue;
        const ms = Math.round(syncedAudioMs(synced, bar.start));
        if (ms < 0) continue;
        points.push({barIndex: index, barOccurence: bar.occurrence, barPosition: 0, millisecondOffset: ms});
        added++;
    }
    if (added) score.applyFlatSyncPoints(sortSyncPoints(points));
    return added;
}

/**
 * Ergänzt fehlende Sync-Punkte beim Import (nur mit Audiospur, also wenn die Noten Sync-Punkte haben): einen in Takt 1
 * (am Anfang, beim Auftakt an der ersten Note, siehe syncPosition(); ein Punkt am Anfang eines Auftakts wandert
 * dorthin) und einen am Anfang jedes Takts mit Tempowechsel (syncTempoBar()). Gesetzt wird jeder an die Stelle, an
 * der die Wiedergabe den Takt jetzt schon erwartet; am Klang ändert sich also nichts. Danach hängt die Wiedergabe nicht
 * mehr am Verhältnis der notierten Tempi (siehe syncTempoBar()), und das Runden der Tempi verschiebt nichts. Vor Takt 1
 * gilt das Tempo des ersten Abschnitts rückwärts (syncedAudioMs()). Sync-Punkte liegen immer auf der Audiospur: Läge
 * die Stelle vor ihrem Anfang, bekommt Takt 1 keinen.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten (Sync-Punkte werden ergänzt)
 * @returns {number} Anzahl der gesetzten Sync-Punkte
 */
export function completeSyncPoints(alphaTab, score) {
    const synced = playbackSyncPoints(alphaTab, score);
    if (!synced.length) return 0;
    let added = 0;
    const points = score.exportFlatSyncPoints();
    const position = syncPosition(score, 0);
    const inFirst = p => p.barIndex === 0 && p.barOccurence === 0;
    if (!points.some(p => inFirst(p) && p.barPosition === position)) {
        const ms = Math.round(syncedAudioMs(synced, position * score.masterBars[0].calculateDuration()));
        const kept = points.filter(p => !inFirst(p));
        if (ms >= 0) {
            kept.push({barIndex: 0, barOccurence: 0, barPosition: position, millisecondOffset: ms});
            added++;
        }
        score.applyFlatSyncPoints(sortSyncPoints(kept));
    }
    for (const mb of score.masterBars) {
        if (mb.index > 0 && mb.tempoAutomations.length) added += syncTempoBar(alphaTab, score, mb.index);
    }
    return added;
}

/**
 * Rundet ein Tempo auf eine ganze Zahl (so stehen Tempi in den Noten).
 * @param {number} bpm Tempo in Vierteln je Minute
 * @returns {number}
 */
export function roundTempo(bpm) {
    return Math.round(bpm);
}

/**
 * Entfernt Tempowechsel auf das Tempo, das ohnehin gilt (in Taktfolge). Wechsel am Anfang einer Wiederholung oder
 * einer Klammer bleiben: Dort kommt man beim Rücksprung mit einem anderen Tempo an. Wechsel mit Text bleiben auch.
 * @param {Score} score Noten (werden geändert)
 * @returns {number} Anzahl der entfernten Wechsel
 */
export function removeRedundantTempos(score) {
    let removed = 0;
    let bpm = null;
    for (const mb of score.masterBars) {
        const kept = mb.tempoAutomations.filter(a => {
            const keep = bpm === null || a.value !== bpm || Boolean(a.text) || mb.isRepeatStart
                || Boolean(mb.alternateEndings);
            bpm = a.value;
            return keep;
        });
        if (kept.length === mb.tempoAutomations.length) continue;
        removed += mb.tempoAutomations.length - kept.length;
        setBarTempos(mb, kept);
    }
    return removed;
}

/**
 * Setzt die Tempowechsel eines Takts. Ein Tempo am Schlag (alphaTex {tempo …}) steht auch in den Automationen des
 * Schlags, dort fällt es mit weg.
 * @param {MasterBar} mb Takt
 * @param {Automation[]} tempos Tempowechsel, aufsteigend nach Stelle im Takt
 * @returns {void}
 */
export function setBarTempos(mb, tempos) {
    const dropped = mb.tempoAutomations.filter(a => !tempos.includes(a));
    if (dropped.length) for (const track of mb.score.tracks) for (const staff of track.staves) {
        for (const voice of staff.bars[mb.index]?.voices ?? []) for (const beat of voice.beats) {
            beat.automations = beat.automations.filter(a => !dropped.includes(a));
        }
    }
    mb.tempoAutomations = tempos;
}

/**
 * Tempo, das an einem Takt gilt: das des Songs bzw. das des letzten Tempowechsels bis dorthin.
 * @param {Score} score Noten
 * @param {number} index Takt
 * @returns {number} Tempo in Vierteln je Minute
 */
export function tempoAt(score, index) {
    let bpm = score.masterBars[0].tempoAutomations[0]?.value ?? score.tempo;
    for (let i = 1; i <= index; i++) bpm = score.masterBars[i].tempoAutomations[0]?.value ?? bpm;
    return bpm;
}

/**
 * Setzt das Triolen-Feeling ab einem Takt (bis zur nächsten Änderung) bzw. für den ganzen Song.
 * @param {Score} score Noten
 * @param {number} from erster Takt
 * @param {number} feel Wert von alphaTab.model.TripletFeel
 * @param {boolean} [all] für alle Takte
 * @returns {void}
 */
export function setTripletFeel(score, from, feel, all = false) {
    const bars = all ? score.masterBars : rangeUntilChange(score.masterBars, from, mb => String(mb.tripletFeel));
    for (const mb of bars) mb.tripletFeel = feel;
}

/**
 * Setzt den Abschnitt an einem Takt; leer entfernt ihn. Der Name steht ohne eckige Klammern in den Noten.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {number} index Takt
 * @param {string} name Name ohne Klammern, z. B. "Verse"
 * @returns {void}
 */
export function setSection(alphaTab, score, index, name) {
    const mb = score.masterBars[index];
    if (!name) {
        mb.section = null;
        return;
    }
    const section = mb.section ?? new alphaTab.model.Section();
    section.marker = '';
    section.text = name.replace(/^\[|]$/g, '');
    mb.section = section;
}

/**
 * Setzt die doppelten Taktstriche nach einer Regel: Ein doppelter Taktstrich steht genau am Ende des Takts vor einem
 * Abschnitt, in allen Spuren, sonst nirgends. Doppelte Striche anderer Herkunft (z. B. aus Guitar Pro) gelten nicht.
 * Andere Taktstriche (z. B. der Schlussstrich) bleiben.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @returns {void}
 */
export function applySectionBars(alphaTab, score) {
    const {LightLight, Automatic} = alphaTab.model.BarLineStyle;
    for (const track of score.tracks) for (const staff of track.staves) {
        staff.bars.forEach((bar, i) => {
            const beforeSection = !!score.masterBars[i + 1]?.section;
            if (beforeSection) bar.barLineRight = LightLight;
            else if (bar.barLineRight === LightLight) bar.barLineRight = Automatic;
        });
    }
}

/**
 * Setzt den Capo aller Spuren mit Saiten. Die Griffe bleiben: Bünde, Akkordnamen und Griffe ändern sich nicht, die
 * Noten klingen um den Capo höher. Den Klang erhält man, indem man dazu transponiert (notation.js).
 * @param {Score} score Noten
 * @param {number} capo neuer Capo
 * @returns {void}
 */
export function setCapo(score, capo) {
    for (const track of score.tracks) for (const staff of track.staves) {
        if (hasStrings(staff)) staff.capo = capo;
    }
}

/**
 * Ändert das Tuning eines Notensystems.
 * Mit keepSound rechnet es jede Note auf derselben Saite um (nur "Tuning angleichen"); passt sie dort nicht (unter 0
 * oder über 24), bleibt der Bund und sie wird gezählt. Sonst ändert es nur das Tuning: Die Bünde bleiben, die Noten
 * klingen anders.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Staff} staff Notensystem
 * @param {number[]} tuning neue Tonhöhen (MIDI), tiefste Saite zuerst
 * @param {boolean} keepSound Klang behalten
 * @returns {number} Noten, die sich nicht umrechnen ließen
 */
export function setTuning(alphaTab, staff, tuning, keepSound) {
    const old = staff.tuning;
    // alphaTab führt die Saiten von der höchsten zur tiefsten.
    const next = [...tuning].reverse();
    let misses = 0;
    if (keepSound && next.length === old.length) {
        const open = (t, string) => t[t.length - string];
        for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
            for (const note of beat.notes) {
                const fret = note.fret + open(old, note.string) - open(next, note.string);
                if (fret < 0 || fret > MAX_FRET) misses++;
                else note.fret = fret;
            }
        }
    }
    // staff.tuning ist nur lesbar; es kommt aus stringTuning (mit dem Namen des bekannten Tunings, sonst keinem).
    staff.stringTuning = new alphaTab.model.Tuning(alphaTab.model.Tuning.findTuning(next)?.name ?? '', next, false);
    return misses;
}

/**
 * Schreibt Wiederholungen, Volta-Klammern, Sprungzeichen (D.C., D.S., Coda, Fine; siehe playOrder()) und
 * Takt-Wiederholungszeichen (Simile) aus: Jeder Takt steht danach so oft da, wie er gespielt wird, die Zeichen fallen
 * weg. Der Liedtext mehrerer Strophen an einem mehrfach gespielten Takt verteilt sich auf die Durchgänge (erster
 * Durchgang erste Zeile usw.), Sync-Punkte kommen an den Durchgang, zu dem sie gehören. Für die Kopien wird das
 * alphaTex mehrfach eingelesen (alphaTab hat keine Kopierfunktion für Takte).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {function(string): Score} parse liest alphaTex ein
 * @param {string} tex Noten als alphaTex
 * @returns {?{score: Score, before: number, after: number}} ausgeschriebene Noten und Taktzahl vorher/nachher; null,
 *   wenn es nichts auszuschreiben gibt
 */
export function unrollRepeats(alphaTab, parse, tex) {
    const base = parse(tex);
    const before = base.masterBars.length;
    const simile = base.tracks.some(t => t.staves.some(st => st.bars.some(b => b.simileMark)));
    const directions = base.masterBars.some(mb => mb.directions?.size);
    const order = playOrder(base, alphaTab.model.Direction);
    if (order.length === base.masterBars.length && !simile && !directions) return null;
    const copiesNeeded = Math.max(...order.map(o => o.seen)) + 2;
    const copies = [base, ...Array.from({length: copiesNeeded - 1}, () => parse(tex))];

    /** @type {Map<number, number>} wie oft ein Takt schon für ein Simile kopiert wurde */
    const simileUse = new Map();

    const masterBars = order.map(({bar, seen: pass}) => {
        const mb = copies[pass].masterBars[bar];
        mb.score = base;
        mb.isRepeatStart = false;
        mb.repeatCount = 0;
        mb.alternateEndings = 0;
        mb.directions = new Set();
        if (mb.syncPoints) {
            mb.syncPoints = mb.syncPoints.filter(p => p.syncPointValue.barOccurence === pass);
            for (const p of mb.syncPoints) p.syncPointValue.barOccurence = 0;
        }
        return mb;
    });
    for (const [ti, track] of base.tracks.entries()) for (const [si, staff] of track.staves.entries()) {
        const occurrences = new Map();
        for (const {bar} of order) occurrences.set(bar, (occurrences.get(bar) ?? 0) + 1);
        const bars = order.map(({bar, pass}) => {
            const copy = copies[pass].tracks[ti].staves[si].bars[bar];
            copy.staff = staff;
            if (occurrences.get(bar) > 1) {
                for (const voice of copy.voices) for (const beat of voice.beats) {
                    if (beat.lyrics?.length > 1) beat.lyrics = [beat.lyrics[pass] ?? ''];
                }
            }
            return copy;
        });
        // Takt-Wiederholungszeichen: Inhalt des Takts davor (eine frische Kopie, damit kein Objekt doppelt vorkommt).
        for (let i = 1; i < bars.length; i++) {
            if (!bars[i].simileMark) continue;
            const sourceIndex = order[i - 1].bar;
            const use = (simileUse.get(sourceIndex) ?? 0) + 1;
            simileUse.set(sourceIndex, use);
            const copy = parse(tex).tracks[ti].staves[si].bars[sourceIndex];
            copy.staff = staff;
            copy.simileMark = 0;
            bars[i] = copy;
        }
        staff.bars = bars;
    }
    base.masterBars = masterBars;
    relinkBars(base);
    // order: je neuer Takt der alte Index, damit Angaben außerhalb der Noten (Leadsheet in song.json) mitwandern
    // können.
    return {score: base, before, after: masterBars.length};
}

/**
 * Inhalt der Zwischenablage: Takte einer Spur, als alphaTex des ganzen Songs samt Bereich (zum Einfügen wird der
 * Text neu eingelesen, so entstehen eigene Kopien der Takte).
 * @typedef {Object} BarClipboard
 * @property {string} tex Noten als alphaTex
 * @property {number} track Spur
 * @property {number} from erster Takt
 * @property {number} to letzter Takt
 */

/**
 * Leert einen Takt: In der ersten Stimme bleiben Pausen so lang wie der Takt (fillEmptyBar()), weitere Stimmen fallen
 * weg.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Bar} bar Takt
 * @returns {void}
 */
export function clearBar(alphaTab, bar) {
    const length = barLength(bar.masterBar);
    bar.voices.length = 1;
    bar.voices[0].beats = [];
    fillEmptyBar(alphaTab, bar, length);
}

/**
 * Fügt Takte aus der Zwischenablage in eine Spur ein, ab einem Takt, und ersetzt die Takte dort (wie Guitar Pro).
 * Reicht der Song nicht, kommen leere Takte dazu. Akkorde nimmt die Spur mit, falls sie sie noch nicht hat.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {function(string): Score} parse liest alphaTex ein
 * @param {Score} score Noten, werden geändert
 * @param {BarClipboard} clip Zwischenablage
 * @param {number} track Zielspur
 * @param {number} at erster Zieltakt
 * @returns {number} eingefügte Takte
 */
export function pasteBars(alphaTab, parse, score, clip, track, at) {
    const source = parse(clip.tex).tracks[clip.track]?.staves[0];
    const staff = editStaff(score, track);
    if (!source || !staff) return 0;
    const count = clip.to - clip.from + 1;
    for (let j = 0; j < count; j++) {
        const target = at + j;
        if (target >= score.masterBars.length) insertBar(alphaTab, score, score.masterBars.length);
        adoptBar(source, staff, source.bars[clip.from + j], target);
    }
    relinkBars(score);
    return count;
}

/**
 * Setzt einen Takt aus einem anderen Einlesen in ein Notensystem ein und ersetzt den Takt dort. Akkorde nimmt das
 * Notensystem mit, falls es sie noch nicht hat (für pasteBars()). Danach relinkBars().
 * @param {Staff} source Notensystem, aus dem der Takt kommt
 * @param {Staff} staff Zielsystem
 * @param {Bar} bar Takt aus source
 * @param {number} target Index des Zieltakts
 * @returns {void}
 */
function adoptBar(source, staff, bar, target) {
    bar.staff = staff;
    for (const voice of bar.voices) for (const beat of voice.beats) {
        if (!beat.chordId) continue;
        const chord = /** @type {?Chord} */ (source.chords?.get(beat.chordId) ?? null);
        if (!chord) {
            beat.chordId = null;
            continue;
        }
        let id = [...staff.chords ?? []].find(([, c]) => c.name === chord.name)?.[0];
        if (id === undefined) {
            id = chord.name;
            staff.addChord(id, chord);
        }
        beat.chordId = id;
    }
    staff.bars[target] = bar;
}

/** Zeile mit einem Abschnittsnamen im Liedtext, z. B. "[Verse]" (siehe lyricsLines() in textview.js). */
const SECTION_LINE = /^\s*\[[^\]]*]\s*$/;

/**
 * Silben eines Liedtexts: an Leerzeichen und nach Bindestrichen getrennt ("Frank-furt" → "Frank-", "furt"). Ein
 * einzelnes "_" lässt einen Schlag ohne Silbe, ein "_" im Wort verbindet zwei Wörter auf einem Schlag ("mir_zu." →
 * "mir zu."). Zeilen mit einem Abschnittsnamen ("[Verse]") zählen nicht. Die letzte Silbe jeder Zeile bekommt den
 * Zeilenumbruch (LYRICS_BREAK in notation.js), auch am Ende eines Abschnitts und des Texts: Beginnt der nächste
 * Abschnitt mit einem Auftakt oder folgt nach einer Wiederholung die nächste Strophe, hinge sie sonst an der Zeile.
 * @param {string} text Liedtext
 * @returns {string[]} Silben ("" für "_")
 */
export function splitSyllables(text) {
    return text.split('\n').filter(line => !SECTION_LINE.test(line)).flatMap(line => {
        const syllables = line.split(/\s+/).filter(Boolean)
            .flatMap(word => word === '_' ? [''] : (word.match(/[^-]+-?|-/g) ?? []).map(s => s.replace(/_/g, ' ')));
        const last = syllables.findLastIndex(Boolean);
        if (last >= 0) syllables[last] += LYRICS_BREAK;
        return syllables;
    });
}

/**
 * Stellen der Silben in einem Liedtext, wie splitSyllables() sie trennt, ohne die leeren ("_").
 * @param {string} text Liedtext
 * @returns {{from: number, to: number}[]} Zeichenbereich je Silbe (to ausschließlich)
 */
export function syllableRanges(text) {
    const out = [];
    let offset = 0;
    for (const line of text.split('\n')) {
        if (!SECTION_LINE.test(line)) {
            for (const word of line.matchAll(/\S+/g)) {
                if (word[0] === '_') continue;
                for (const part of word[0].matchAll(/[^-]+-?|-/g)) {
                    const from = offset + word.index + part.index;
                    out.push({from, to: from + part[0].length});
                }
            }
        }
        offset += line.length + 1;
    }
    return out;
}

/**
 * Teilt einen Liedtext an den Abschnittszeilen ("[Verse]"): zuerst der Text vor der ersten, dann je Abschnitt.
 * @param {string} text Liedtext
 * @returns {{text: string, line: number, lines: number}[]} Teile mit erster Zeile (ab 0, beim Abschnitt die Zeile mit
 *   dem Namen) und Zahl der Zeilen
 */
export function splitLyricsBlocks(text) {
    const blocks = [{text: '', line: 0, lines: 0}];
    text.split('\n').forEach((line, i) => {
        if (SECTION_LINE.test(line)) blocks.push({text: '', line: i, lines: 0});
        const block = blocks.at(-1);
        block.text += line + '\n';
        block.lines++;
    });
    return blocks;
}

/**
 * Paare gleicher Einträge zweier Folgen in derselben Reihenfolge (längste gemeinsame Teilfolge).
 * @param {string[]} a erste Folge
 * @param {string[]} b zweite Folge
 * @returns {[number, number][]} Indizes [in a, in b], aufsteigend
 */
function commonPairs(a, b) {
    const width = b.length + 1;
    const table = new Int32Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
        table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
    const pairs = [];
    for (let i = 0, j = 0; i < a.length && j < b.length;) {
        if (a[i] === b[j]) {
            pairs.push([i, j]);
            i++;
            j++;
        } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++;
        else j++;
    }
    return pairs;
}

/**
 * Setzt die Silbe der ersten Strophe eines Schlags (weitere Strophen bleiben).
 * @param {Beat} beat Schlag
 * @param {string} syllable Silbe, leer zum Löschen
 * @returns {void}
 */
function setSyllable(beat, syllable) {
    const lyrics = beat.lyrics ? [...beat.lyrics] : [''];
    lyrics[0] = syllable;
    beat.lyrics = lyrics.some(l => l) ? lyrics : null;
}

/**
 * Silben zum Vergleich mit ihrem Wort ("Christ-" "mas" → "Christ-|Christ-mas" "mas|Christ-mas"): Ein Wort reicht bis
 * zur ersten Silbe ohne Bindestrich am Ende.
 * @param {string[]} list Silben ohne Leerzeichen drumherum
 * @returns {string[]}
 */
function withWords(list) {
    const out = [];
    for (let i = 0; i < list.length;) {
        let j = i;
        while (j < list.length - 1 && list[j].endsWith('-')) j++;
        const word = list.slice(i, j + 1).join('');
        for (let k = i; k <= j; k++) out.push(`${list[k]}|${word}`);
        i = j + 1;
    }
    return out;
}

/**
 * Bringt die Silben eines Teils der Spur auf einen neuen Text und ändert dabei so wenig wie möglich: Silben, die
 * gleich geblieben sind, bleiben auf ihrem Schlag (auch mit Lücken dazwischen, z. B. einer über mehrere Schläge
 * gehaltenen Silbe). Geänderte und neue Silben kommen in die Lücke zwischen den gleich gebliebenen davor und
 * dahinter: auf die Schläge der alten an derselben Stelle, reichen die nicht, auf die Schläge der Lücke. Vor der ersten
 * gleich gebliebenen Silbe stehen sie dann direkt vor ihr (wie ein Auftakt, auch auf den Schlägen vorn, die der Teil
 * davor abgibt), sonst ab der alten Stelle. Passt eine Lücke nicht, bleiben die übrigen Silben ohne Schlag (left):
 * Keine andere Silbe rückt deshalb weiter.
 * @param {Beat[]} beats Schläge des Teils mit Note oder Silbe, in zeitlicher Folge
 * @param {string[]} syllables neue Silben ("" für "_": ein Schlag ohne Silbe)
 * @returns {{placed: number, left: number}} gesetzte Silben und solche, für die kein Schlag frei war
 */
function placeSyllables(beats, syllables) {
    const sung = beats.map((b, i) => (b.lyrics?.[0]?.trim() ? i : -1)).filter(i => i >= 0);
    // Verglichen wird ohne Zeilenumbrüche (eine Silbe, die nur einen Umbruch bekommt oder verliert, bleibt, wo sie
    // ist) und mit ihrem Wort: "a-" aus "a-ll" ist nicht "a-" aus "a-round".
    const pairs = commonPairs(withWords(sung.map(i => beats[i].lyrics[0].trim())),
        withWords(syllables.map(s => s.trim())));
    pairs.push([sung.length, syllables.length]);
    let previousBeat = -1;
    let previousOld = -1;
    let previousNew = -1;
    let left = 0;
    for (const [oi, nj] of pairs) {
        const beatEnd = oi < sung.length ? sung[oi] : beats.length;
        const occupied = sung.slice(previousOld + 1, oi);
        const words = syllables.slice(previousNew + 1, nj);
        for (const i of occupied) setSyllable(beats[i], '');
        if (words.length) {
            // Lücke: vor der ersten gleich gebliebenen Silbe ab ganz vorn, sonst ab der Silbe davor. Ohne gleich
            // gebliebene Silbe beginnt neuer Text bei der ersten alten Silbe bzw. Note des Teils.
            const kept = oi < sung.length || previousOld >= 0;
            const gapStart = previousOld >= 0 ? previousBeat + 1 : kept ? 0
                : occupied[0] ?? beats.findIndex(b => b.notes.length);
            const gap = [...beats.keys()].filter(i => i >= Math.max(0, gapStart) && i < beatEnd);
            const fromOld = gap.filter(i => i >= (occupied[0] ?? gapStart));
            const first = previousOld < 0 && oi < sung.length;
            const slots = words.length <= occupied.length ? occupied
                : words.length <= fromOld.length && !first ? fromOld
                    : first ? gap.slice(Math.max(0, gap.length - words.length)) : gap;
            words.forEach((word, k) => {
                if (k < slots.length) setSyllable(beats[slots[k]], word);
                else if (word) left++;
            });
        }
        // Gleich gebliebene Silbe: nur ein geänderter Zeilenumbruch (oder Leerzeichen drumherum) wird übernommen.
        if (oi < sung.length && beats[sung[oi]].lyrics[0] !== syllables[nj]) setSyllable(beats[sung[oi]], syllables[nj]);
        previousBeat = beatEnd;
        previousOld = oi;
        previousNew = nj;
    }
    return {placed: syllables.filter(Boolean).length - left, left};
}

/**
 * Name eines Abschnitts zum Vergleich: ohne Groß-/Kleinschreibung und doppelte Leerzeichen.
 * @param {string} name Name
 * @returns {string}
 */
function sectionKey(name) {
    return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Abschnitt der Noten zu jedem Teil eines Liedtexts (splitLyricsBlocks()): Ein Teil mit Abschnittszeile ("[Chorus]")
 * gehört zum nächsten Abschnitt mit demselben Namen (in der Reihenfolge der Noten, gleiche Namen der Reihe nach).
 * @param {{text: string}[]} blocks Teile des Texts
 * @param {{name: string}[]} sections Abschnitte nach Zeit (lyricsSectionStarts() in textview.js)
 * @returns {number[]} Index des Abschnitts je Teil; -1 für den Teil vor der ersten Abschnittszeile, -2 ohne Abschnitt
 */
function blockSections(blocks, sections) {
    let next = 0;
    return blocks.map((block, i) => {
        if (!i) return -1;
        const name = sectionKey(block.text.match(/^\s*\[([^\]]*)]/)?.[1] ?? '');
        const k = sections.findIndex((s, j) => j >= next && sectionKey(s.name) === name);
        if (k < 0) return -2;
        next = k + 1;
        return k;
    });
}

/**
 * Zeitbereich des Texts jedes Teils eines Liedtexts (blockSections()), wie das Feld "Liedtext" ihn zeigt: vom Anfang
 * des Texts seines Abschnitts (mit einer Zeile, die schon im Takt davor beginnt) bis zum Anfang des nächsten; der Teil
 * vor der ersten Abschnittszeile vor dem ersten Abschnitt.
 * @param {{text: string}[]} blocks Teile des Texts
 * @param {{t: number, name: string}[]} sections Abschnitte nach Zeit (lyricsSectionStarts() in textview.js)
 * @returns {?{from: number, to: number}[]} Zeitbereich je Teil in Ticks; null für einen Teil ohne Abschnitt
 */
export function lyricsBlockRanges(blocks, sections) {
    return blockSections(blocks, sections).map(k => k === -1 ? {from: -Infinity, to: sections[0]?.t ?? Infinity}
        : k < 0 ? null : {from: sections[k].t, to: sections[k + 1]?.t ?? Infinity});
}

/**
 * Noten am Ende eines Teils, die schon zum nächsten gehören: die letzten Noten im Takt vor dessen Anfang, wenn davor im
 * selben Takt eine Pause steht oder die letzte Silbe des Teils (dann ohne die Schläge für "_" am Ende seines Texts).
 * Endet der Text des Teils früher und hat der Takt keine Pause, ist der Text wohl noch nicht fertig: keine.
 * @param {Track} track Spur
 * @param {Beat[]} beats Schläge des Teils mit Note oder Silbe, in zeitlicher Folge
 * @param {string[]} syllables Silben des Teils (splitSyllables())
 * @param {number} start Anfang des nächsten Teils in Ticks
 * @returns {Beat[]}
 */
function pickupBeats(track, beats, syllables, start) {
    /** @type {(beat: Beat) => number} Tick eines Schlags ab Songanfang */
    const time = beat => beat.voice.bar.masterBar.start + beat.playbackStart;
    const mb = track.score.masterBars.find(m => m.start < start && start <= m.start + m.calculateDuration());
    if (!mb) return [];
    const notes = beats.filter(b => b.notes.length && time(b) >= mb.start && time(b) < start);
    const last = notes.at(-1);
    if (!last) return [];
    const rest = (track.staves[0].bars[mb.index]?.voices[0]?.beats ?? [])
        .filter(b => !b.notes.length && time(b) < time(last)).map(time).at(-1) ?? -Infinity;
    const sung = beats.filter(b => b.lyrics?.[0]?.trim()).map(time).at(-1) ?? -Infinity;
    const from = Math.max(rest, sung);
    if (from < mb.start) return [];
    let skip = 0;
    for (let i = syllables.length - 1; i >= 0 && !syllables[i]; i--) skip++;
    return notes.filter(b => time(b) > from).slice(skip);
}

/**
 * Schläge am Ende eines Teils hinter seinem Text: nach der letzten Silbe (und den Schlägen für "_" am Ende seines
 * Texts), die Silben dort sind schon geleert; auch Pausen, die vorher eine Silbe hatten.
 * @param {Beat[]} beats Schläge des Teils mit Note oder Silbe, in zeitlicher Folge (Silben schon gesetzt)
 * @param {string[]} syllables Silben des Teils (splitSyllables())
 * @returns {Beat[]}
 */
function unusedBeats(beats, syllables) {
    let skip = 0;
    for (let i = syllables.length - 1; i >= 0 && !syllables[i]; i--) skip++;
    const last = beats.findLastIndex(b => b.lyrics?.[0]?.trim());
    return beats.slice(last + 1 + (last >= 0 ? skip : 0));
}

/**
 * Verteilt einen Liedtext auf die Schläge einer Spur (erste Strophe), eine Silbe je Schlag mit Note, und ändert dabei
 * nur, was sich am Text geändert hat (placeSyllables()). Der Text eines Abschnitts kommt in die Schläge seines
 * Abschnitts (blockSections()), ein zu langer verschiebt nicht die folgenden; Abschnitte ohne Text im Liedtext
 * verlieren ihre Silben. Der Auftakt eines Abschnitts (seine Silben vor seinem Anfang, ab dem Anfang seines Texts t)
 * bleibt bei ihm, soweit sein Text noch damit beginnt; was er nicht mehr hat, bekommt der Abschnitt davor. Ebenso
 * der Nachlauf (LYRICS_TAIL): Endet der Text eines Abschnitts mit Silben, die am Anfang des nächsten gesungen werden,
 * und geht dessen Text dahinter weiter, bekommt er deren Schläge; seine letzte Silbe trägt dann LYRICS_TAIL. Wörter,
 * die nur in den Abschnitt davor oder danach wandern (am Ende des einen, am Anfang des anderen), bleiben so auf ihren
 * Schlägen: Die Noten, die ein Abschnitt hinter seinem Text nicht mehr braucht, bekommt der nächste mit ihren Silben
 * von vorher. Ein Abschnitt ohne Text bekommt davon nur die freien Noten am Ende des Takts davor (pickupBeats()).
 * Weitere Strophen bleiben.
 * @param {Track} track Spur
 * @param {string} text Liedtext
 * @param {{start: number, name: string, t?: number}[]} sections Abschnitte nach Zeit (lyricsSectionStarts() in
 *   textmodel.js): Anfang des Abschnitts und seines Texts (t, ohne: start; davor bei einem Auftakt, dahinter nach
 *   dem Nachlauf des Abschnitts davor)
 * @returns {{placed: number, left: number, lefts: number[], missing: boolean[], beats: Beat[][]}} gesetzte Silben,
 *   solche ohne Schlag; je Teil von splitLyricsBlocks(): Silben ohne Schlag, ob der Abschnitt in den Noten fehlt, und
 *   die Schläge seiner Silben (in der Reihenfolge der Silben ohne "_")
 */
export function setLyricsText(track, text, sections) {
    // Schläge mit angeschlagener Note (nicht nur übergebunden). Ein Schlag, der schon eine Silbe hat, zählt auch als
    // Pause mit: alphaTab speichert und zeichnet Silben auch dort (r.4{lyrics "Ak-"}), sonst ginge sie verloren.
    const beats = track.staves[0].bars.flatMap(bar => bar.voices[0]?.beats ?? [])
        .filter(b => (b.notes.length && !b.notes.every(n => n.isTieDestination)) || b.lyrics?.[0]?.trim());
    /** @type {(beat: Beat) => number} Tick eines Schlags ab Songanfang */
    const time = beat => beat.voice.bar.masterBar.start + beat.playbackStart;
    const blocks = splitLyricsBlocks(text);
    const matched = blockSections(blocks, sections);
    // Je Abschnitt der Noten ein Teil, ab seinem Takt (nach einem Nachlauf des Abschnitts davor erst ab dessen Ende):
    // mit dem Text seines Teils im Liedtext oder leer. pickup: Anfang des Auftakts des nächsten Abschnitts (Anfang
    // seines Texts; ohne Auftakt das Ende des Teils); next: Anfang des nächsten Abschnitts.
    const begin = s => s ? Math.max(s.start, s.t ?? s.start) : Infinity;
    const pickupOf = s => s ? Math.min(s.t ?? s.start, begin(s)) : Infinity;
    const parts = [{
        block: 0, from: -Infinity, to: begin(sections[0]), pickup: pickupOf(sections[0]),
        next: sections[0]?.start ?? Infinity,
    }];
    sections.forEach((s, k) => {
        parts.push({
            block: matched.indexOf(k), from: begin(s), to: begin(sections[k + 1]), pickup: pickupOf(sections[k + 1]),
            next: sections[k + 1]?.start ?? Infinity,
        });
    });
    const lefts = blocks.map(() => 0);
    const missing = matched.map(k => k === -2);
    // Silben vor dem Verteilen: Gibt ein Teil Schläge ab, sieht der nächste dort die Silben von vorher (siehe unten).
    const original = new Map(beats.map(b => [b, b.lyrics]));
    // Teile, die vorher schon Text hatten.
    const texted = parts.map(part => beats.some(b => time(b) >= part.from && time(b) < part.to
        && b.lyrics?.[0]?.trim()));

    /** @type {Beat[][]} */
    const placedBeats = blocks.map(() => []);
    let placed = 0;

    /** @type {Beat[]} */
    let carry = [];
    // Schläge am Anfang eines Teils, die der Teil davor für seinen Nachlauf genommen hat.
    /** @type {Set<Beat>} */
    let taken = new Set();
    parts.forEach((part, k) => {
        const syllables = part.block >= 0 ? splitSyllables(blocks[part.block].text) : [];
        const all = beats.filter(b => time(b) >= part.from && time(b) < part.to && !taken.has(b));
        // Der Auftakt des nächsten Abschnitts (seine Silben ab dem Anfang seines Texts) bleibt bei ihm, soweit sein
        // Text noch damit beginnt; nur was er nicht mehr hat, darf dieser Teil nutzen ("Sing-in':" ans Ende des Verse).
        const next = parts[k + 1];
        const nextText = next?.block >= 0
            ? splitSyllables(blocks[next.block].text).map(x => x.trim()).filter(Boolean) : [];
        // Erkannt wird er daran, dass der Text danach mit seiner ersten Silbe hinter dem Auftakt weitergeht (sonst
        // passte "oh oh" in "oh oh oh oh oh" auch eine Silbe weiter).
        const sungTail = all.filter(b => time(b) >= part.pickup && b.lyrics?.[0]?.trim());
        const firstOwn = next ? beats.find(b => time(b) >= next.from && time(b) < next.to && b.lyrics?.[0]?.trim())
            ?.lyrics[0].trim() : undefined;
        const fits = m => sungTail.slice(-m).every((b, i) => b.lyrics[0].trim() === nextText[i])
            && (firstOwn === undefined || nextText.length === m || nextText[m] === firstOwn);
        let claimed = Math.min(sungTail.length, nextText.length);
        while (claimed && !fits(claimed)) claimed--;
        // Endet der Text dieses Teils aber mit dem ganzen Auftakt und den ersten Silben dahinter (Nachlauf, siehe
        // unten), bleibt der Auftakt hier, auch wenn der Text des nächsten wieder so beginnt ("With or with-out |
        // you." ans Ende des Verse, der Chorus singt danach noch einmal "With or with-out you.").
        const ownText = syllables.map(x => x.trim()).filter(Boolean);
        const nextAll = next ? beats.filter(b => time(b) >= next.from && time(b) < next.to) : [];
        const nextSung = nextAll.filter(b => b.lyrics?.[0]?.trim());
        const endsWith = list => list.length <= ownText.length
            && list.every((x, i) => ownText[ownText.length - list.length + i] === x);
        const pickupText = sungTail.map(b => b.lyrics[0].trim());
        const keepsPickup = claimed > 0 && claimed === sungTail.length && nextSung.some((b, m) => endsWith(
            [...pickupText, ...nextSung.slice(0, m + 1).map(x => x.lyrics[0].trim())])
            && nextText[0] === nextSung[m + 1]?.lyrics[0].trim());
        if (keepsPickup) claimed = 0;
        const cut = claimed ? all.indexOf(sungTail[sungTail.length - claimed]) : all.length;
        const own = all.slice(0, cut);
        // Vorn die Noten, die der Teil davor abgibt, mit ihren Silben von vorher: Stehen sie jetzt am Anfang dieses
        // Teils ("A ve-ry mer-ry" vom Ende des Verse an den Anfang des Chorus), bleiben sie auf ihren Schlägen.
        // Braucht er sie nicht (auch ohne Text, z. B. ein Zwischenspiel), gibt er sie weiter.
        const lead = carry;
        for (const b of lead) b.lyrics = original.get(b) ?? null;
        // Nachlauf: Endet der Text mit Silben, die in den Schlägen dieses Teils nicht vorkommen (keiner gleich
        // gebliebenen zugeordnet, commonPairs() wie in placeSyllables()), aber am Anfang des nächsten Teils gesungen
        // werden, und geht der Text des nächsten dahinter weiter, nutzt dieser Teil auch deren Schläge ("ist." vom
        // Anfang des nächsten Abschnitts ans Ende des Chorus).
        const ownSung = [...lead, ...own].filter(b => b.lyrics?.[0]?.trim()).map(b => b.lyrics[0].trim());
        const kept = commonPairs(withWords(ownSung), withWords(ownText)).at(-1)?.[1] ?? -1;
        const tails = m => nextSung.slice(0, m).every((b, i) => b.lyrics[0].trim() === ownText[ownText.length - m + i])
            && (!nextText.length || nextText[0] === nextSung[m]?.lyrics[0].trim());
        let tail = part.block >= 0 ? Math.min(nextSung.length, ownText.length - 1 - kept) : 0;
        while (tail && !tails(tail)) tail--;
        const tailBeats = tail ? nextAll.filter(b => time(b) <= time(nextSung[tail - 1])) : [];
        taken = new Set(tailBeats);
        const partBeats = [...lead, ...own, ...tailBeats];
        const result = placeSyllables(partBeats, syllables);
        // Liegt die letzte Silbe des Texts schon im nächsten Abschnitt, beendet sie einen Nachlauf.
        const lastSung = part.block >= 0 ? partBeats.findLast(b => b.lyrics?.[0]?.trim()) : undefined;
        if (lastSung && time(lastSung) >= part.next) {
            lastSung.lyrics = [lastSung.lyrics[0].trim() + LYRICS_TAIL, ...lastSung.lyrics.slice(1)];
        }
        placed += result.placed;
        if (part.block >= 0) {
            lefts[part.block] = result.left;
            placedBeats[part.block] = partBeats.filter(b => b.lyrics?.[0]?.trim());
        }
        // Abgegeben werden der Auftakt des nächsten Teils und, wenn dieser schon Text hatte, alle Noten hinter dem
        // Text dieses Teils (sein neuer Text kann früher beginnen); sonst nur freie Noten am Ende des Takts davor
        // (pickupBeats()), damit neuer Text nicht weit vorn anfängt.
        const pickup = all.slice(cut);
        carry = !next ? []
            : texted[k + 1] ? [...unusedBeats(partBeats, syllables), ...pickup]
                : [...pickupBeats(track, own, syllables, cut < all.length ? time(all[cut]) : next.from), ...pickup];
    });
    blocks.forEach((block, i) => {
        if (missing[i]) lefts[i] = splitSyllables(block.text).filter(Boolean).length;
    });
    return {placed, left: lefts.reduce((x, y) => x + y, 0), lefts, missing, beats: placedBeats};
}

/**
 * Silben eines Texts wie splitSyllables() (mit "" für "_"), je mit Stelle und Zeile.
 * @param {string} text Text (ein Teil von splitLyricsBlocks())
 * @param {number} offset Stelle des Teils im ganzen Liedtext
 * @returns {{text: string, from: number, to: number, line: number}[]}
 */
function syllablePlaces(text, offset) {
    const texts = splitSyllables(text);
    const places = [];
    let at = offset;
    text.split('\n').forEach((line, row) => {
        if (!SECTION_LINE.test(line)) {
            for (const word of line.matchAll(/\S+/g)) {
                const parts = word[0] === '_' ? [{0: '_', index: 0}] : [...word[0].matchAll(/[^-]+-?|-/g)];
                for (const part of parts) {
                    const from = at + word.index + part.index;
                    places.push({text: texts[places.length], from, to: from + part[0].length, line: row});
                }
            }
        }
        at += line.length + 1;
    });
    return places;
}

/**
 * Ein Anker für den Liedtext: Silbe und Zeit, an der sie liegt; ohne Silbe ein Takt bzw. Akkord ohne eigene Silbe.
 * @typedef {{tick: number, syllable: number, mark: number}} LyricsAnchor
 */

/**
 * Akkord bzw. Taktstrich der Akkorddatei mit seinem Index in der Datei (j), für die Anker (LyricsAnchor.mark).
 * @typedef {import('./chordfile.js').FileChord & {j: number}} IndexedFileChord
 */

/**
 * Anker eines Teils aus den Taktstrichen der Akkorddatei: Der n-te Strich ist der Anfang des n-ten Takts im Abschnitt.
 * @param {IndexedFileChord[]} marks Akkorde und Taktstriche des Teils, mit Index in der Datei (j)
 * @param {MasterBar[]} bars Takte des Abschnitts
 * @param {function(IndexedFileChord): number} syllableOf Silbe am Akkord (-1 ohne)
 * @returns {?LyricsAnchor[]} null ohne Taktstriche
 */
function barAnchors(marks, bars, syllableOf) {
    const strokes = marks.filter(m => m.bar);
    if (!strokes.length) return null;
    return strokes.slice(0, bars.length).map((m, n) => ({tick: bars[n].start, syllable: syllableOf(m), mark: m.j}));
}

/**
 * Anker eines Teils aus den Akkordwechseln: Ist die Folge der Akkorde in der Datei der Anfang der Folge in den Noten
 * (gleiche direkt hintereinander zählen einmal; ohne Basston verglichen; die Noten dürfen danach weitere haben, z. B.
 * einen Schlussakkord), liegt die Silbe des k-ten am k-ten Wechsel.
 * @param {IndexedFileChord[]} marks Akkorde des Teils, mit Index in der Datei (j)
 * @param {{tick: number, name: string}[]} events Akkordwechsel im Abschnitt
 * @param {function(IndexedFileChord): number} syllableOf Silbe am Akkord (-1 ohne)
 * @returns {?LyricsAnchor[]} null, wenn die Folgen nicht zusammenpassen
 */
function chordAnchors(marks, events, syllableOf) {
    const base = name => name.replace(/\/.*$/, '');
    const own = marks.filter((m, i) => m.name && base(m.name) !== base(marks.slice(0, i).findLast(p => p.name)?.name ?? ''));
    const changes = events.filter((e, i) => !i || base(e.name) !== base(events[i - 1].name));
    if (!own.length || own.length > changes.length || own.some((m, i) => base(m.name) !== base(changes[i].name))) {
        return null;
    }
    return own.map((m, i) => ({tick: changes[i].tick, syllable: syllableOf(m), mark: m.j}));
}

/**
 * Legt den Text einer Akkorddatei an ihre Anker (nach setLyricsText(), das ihn der Reihe nach verteilt hat): Hat ein
 * Abschnitt Taktstriche, beginnt beim n-ten Strich der n-te Takt des Abschnitts (barAnchors()); sonst gelten die
 * Akkordwechsel, wenn ihre Folge zu den Noten passt (chordAnchors()). Zwischen zwei Ankern:
 * - Die Silben auf der Zeile des Ankers verteilen sich gleichmäßig auf die Schläge bis zum nächsten Anker (hinter dem
 *   letzten so weit wie der Bereich davor).
 * - Silben einer neuen Zeile vor ihrem ersten Anker sind ein Auftakt: Sie liegen auf den letzten Schlägen davor, beim
 *   ersten Anker eines Abschnitts auch im letzten Takt des Abschnitts davor.
 * Abschnitte ohne passende Anker bleiben, wie setLyricsText() sie verteilt hat.
 * @param {Track} track Spur mit dem Text (setLyricsText() ist schon gelaufen)
 * @param {string} text Liedtext
 * @param {{start: number, name: string}[]} sections Abschnitte nach Zeit (lyricsSectionStarts()); leer: ein Teil für
 *   den ganzen Song
 * @param {import('./chordfile.js').FileChord[]} marks Akkorde und Taktstriche der Datei (readChordFile())
 * @param {{tick: number, name: string}[]} events Akkordwechsel der Noten (chordTimeline() in js/lib/patterns.js)
 * @param {Beat[][]} placed Schläge der Silben je Teil (setLyricsText()); deren Silben werden in den angelegten Teilen
 *   neu gesetzt
 * @returns {{ticks: (?number)[], anchored: number, loose: string[], lefts: number[], beats: ?(?Beat)[][],
 *   lost: {bar: number, text: string}[]}} Zeit je Akkord bzw. Strich (null ohne Anker), Zahl der angelegten
 *   Abschnitte, Namen der Abschnitte, deren Akkorde nicht zu den Noten passen; je Teil die Silben ohne Schlag und die
 *   Schläge der Silben ohne "_" (null ohne Schlag), beides nur für angelegte Teile (sonst -1 bzw. null); die Silben
 *   ohne Schlag mit ihrem Takt (ab 1)
 */
export function anchorLyrics(track, text, sections, marks, events, placed) {
    const score = track.score;
    /** @type {(beat: Beat) => number} Tick eines Schlags ab Songanfang */
    const time = beat => beat.voice.bar.masterBar.start + beat.playbackStart;
    const beats = track.staves[0].bars.flatMap(bar => bar.voices[0]?.beats ?? [])
        .filter(b => b.notes.length && !b.notes.every(n => n.isTieDestination));
    const blocks = splitLyricsBlocks(text);
    const matched = sections.length ? blockSections(blocks, sections) : blocks.map((_, i) => (i ? -2 : -3));
    const result = {
        ticks: marks.map(() => null), anchored: 0, loose: /** @type {string[]} */ ([]),
        lefts: blocks.map(() => -1), beats: /** @type {?(?Beat)[][]} */ (blocks.map(() => null)),
        lost: /** @type {{bar: number, text: string}[]} */ ([]),
    };

    /** @type {{items: {text: string, n: number}[], from: number, to: number, end: boolean, block: number}[]} */
    const groups = [];
    let offset = 0;
    blocks.forEach((block, i) => {
        const blockFrom = offset;
        offset += block.text.length;
        const k = matched[i];
        // -3: Datei ohne Abschnitte, ihr Text gilt für den ganzen Song.
        if (k < 0 && k !== -3) return;
        const from = k >= 0 ? sections[k].start : 0;
        const to = k >= 0 ? sections[k + 1]?.start ?? Infinity : Infinity;
        const syllables = syllablePlaces(block.text, blockFrom);
        /** @type {IndexedFileChord[]} */
        const own = marks.map((m, j) => ({...m, j})).filter(m => m.at >= blockFrom && m.at < offset);
        if (!own.length) return;
        const lineAt = at => text.slice(blockFrom, at).split('\n').length - 1;
        /** @type {function(IndexedFileChord): number} */
        const syllableOf = m => m.end ? -1
            : syllables.findIndex(s => s.to > m.at && s.line === lineAt(m.at));
        const bars = score.masterBars.filter(mb => mb.start >= from && mb.start < to);
        const anchors = barAnchors(own, bars, syllableOf)
            ?? chordAnchors(own, events.filter(e => e.tick >= from && e.tick < to), syllableOf);
        if (!anchors?.length) {
            if (own.some(m => m.name)) result.loose.push(block.text.match(/^\s*\[([^\]]*)]/)?.[1] ?? 'Anfang');
            return;
        }
        // Auch ohne Text (Intro) gelten die Anker für die Akkorde.
        for (const a of anchors) result.ticks[a.mark] = a.tick;
        if (!syllables.some(s => s.text)) return;
        result.anchored++;
        for (const beat of placed[i] ?? []) setSyllable(beat, '');
        const sung = anchors.filter(a => a.syllable >= 0);
        // Je Silbe ihre Gruppe: zum Anker davor (gleiche Zeile oder kein Anker mehr) oder Auftakt zum nächsten.

        /** @type {?(typeof groups)[number]} */
        let current = null;
        syllables.forEach((s, n) => {
            const before = sung.findLast(a => a.syllable <= n);
            const after = sung.find(a => a.syllable > n);
            const end = !!after && (!before || s.line !== syllables[before.syllable].line);
            const anchor = end ? after : before;
            let range = {from, to};
            if (anchor && end) {
                const previous = anchors[anchors.indexOf(anchor) - 1];
                const bar = score.masterBars.findLast(mb => mb.start <= anchor.tick);
                range = {from: previous?.tick ?? score.masterBars[Math.max(0, bar.index - 1)].start, to: anchor.tick};
            } else if (anchor) {
                // Hinter dem letzten Anker so lang wie der Bereich davor (ohne einen davor ein Takt), höchstens bis zum
                // Ende des Abschnitts: Sonst verteilte sich der Rest einer Zeile über den ganzen Abschnitt.
                const k = anchors.indexOf(anchor);
                const bar = score.masterBars.findLast(mb => mb.start <= anchor.tick);
                const span = k > 0 ? anchor.tick - anchors[k - 1].tick : bar.calculateDuration();
                range = {from: anchor.tick, to: anchors[k + 1]?.tick ?? Math.min(to, anchor.tick + span)};
            }
            if (!current || current.end !== end || current.from !== range.from || current.to !== range.to) {
                current = {items: [], ...range, end, block: i};
                groups.push(current);
            }
            current.items.push({text: s.text, n});
        });
        result.lefts[i] = 0;
        result.beats[i] = syllables.map(() => null);
    });
    /** @type {(from: number, to: number) => Beat[]} freie Schläge (ohne Silbe) im Bereich, in Ticks */
    const free = (from, to) => beats.filter(b => time(b) >= from && time(b) < to && !b.lyrics?.[0]?.trim());

    /**
     * Setzt die Silben einer Gruppe auf Schläge; was keinen Schlag hat, zählt als übrig.
     * @param {(typeof groups)[number]} g Gruppe
     * @param {Beat[]} slots Schläge, auf die die Silben der Reihe nach kommen
     * @param {{text: string, n: number}[]} items diese Silben der Gruppe
     */
    const put = (g, slots, items) => {
        const lost = g.items.filter(x => !items.includes(x) && x.text);
        result.lefts[g.block] += lost.length;
        // Takt: beim Auftakt der vor seinem Anker, sonst der, in dem die Silben beginnen sollten.
        const tick = g.end ? g.to - 1 : g.from;
        const bar = (score.masterBars.findLast(mb => mb.start <= tick)?.index ?? 0) + 1;
        for (const x of lost) result.lost.push({bar, text: x.text.trim()});
        items.forEach((item, n) => {
            setSyllable(slots[n], item.text);
            result.beats[g.block][item.n] = slots[n];
        });
    };
    // Erst die Auftakte (auf die letzten freien Schläge vor ihrem Anker), dann die übrigen gleichmäßig verteilt.
    for (const g of groups.filter(x => x.end)) {
        const slots = free(g.from, g.to).slice(-g.items.length);
        put(g, slots, slots.length ? g.items.slice(-slots.length) : []);
    }
    for (const g of groups.filter(x => !x.end)) {
        const slots = free(g.from, g.to);
        const m = g.items.length;
        const spread = m > slots.length ? slots : g.items.map((_, n) => slots[Math.floor(n * slots.length / m)]);
        put(g, spread, g.items.slice(0, spread.length));
    }
    // Wie setLyricsText(): je Teil die Schläge seiner Silben ohne "_".
    result.beats = result.beats.map((list, i) => list && list.filter((_, n) =>
        syllablePlaces(blocks[i].text, 0)[n].text));
    return result;
}

/**
 * Löscht die Silben der ersten Strophe in einem Zeitbereich einer Spur (weitere Strophen bleiben).
 * @param {Track} track Spur
 * @param {number} from Anfang in Ticks (Reihenfolge der Noten)
 * @param {number} to Ende in Ticks (ausschließlich)
 * @returns {void}
 */
export function clearLyrics(track, from, to) {
    for (const bar of track.staves[0].bars) for (const beat of bar.voices[0]?.beats ?? []) {
        const t = bar.masterBar.start + beat.playbackStart;
        if (t >= from && t < to && beat.lyrics) setSyllable(beat, '');
    }
}

/**
 * Übernimmt den Liedtext aller Schläge einer Spur in eine gleich gebaute Spur (dieselbe Spur aus einem anderen
 * Einlesen derselben Noten).
 * @param {Track} from Spur mit dem Text
 * @param {Track} to Spur, die ihn bekommt
 * @returns {void}
 */
export function copyLyrics(from, to) {
    from.staves.forEach((staff, s) => staff.bars.forEach((bar, b) => bar.voices.forEach((voice, v) => {
        voice.beats.forEach((beat, i) => {
            const target = to.staves[s]?.bars[b]?.voices[v]?.beats[i];
            if (target) target.lyrics = beat.lyrics ? [...beat.lyrics] : null;
        });
    })));
}

/**
 * Verschiebt eine Spur in der Reihenfolge der Datei.
 * @param {Score} score Noten
 * @param {number} index Spur
 * @param {number} step -1 nach oben, +1 nach unten
 * @returns {boolean} ob verschoben wurde
 */
export function moveTrack(score, index, step) {
    const target = index + step;
    if (target < 0 || target >= score.tracks.length) return false;
    const [track] = score.tracks.splice(index, 1);
    score.tracks.splice(target, 0, track);
    score.tracks.forEach((t, i) => {
        t.index = i;
    });
    return true;
}

/**
 * Löscht eine Spur. Die letzte bleibt.
 * @param {Score} score Noten
 * @param {number} index Spur
 * @returns {boolean} ob gelöscht wurde
 */
export function deleteTrack(score, index) {
    if (score.tracks.length < 2) return false;
    score.tracks.splice(index, 1);
    score.tracks.forEach((t, i) => {
        t.index = i;
    });
    return true;
}

/**
 * Fügt eine Gitarrenspur hinzu (Instrument Akustikgitarre, mit Tuning und Capo der Akkordspur, ohne Spur mit Saiten
 * Standard-Tuning ohne Capo), mit Pausen so lang wie der Takt (fillEmptyBar()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {string} name Name der Spur
 * @returns {void}
 */
export function addTrack(alphaTab, score, name) {
    const {model} = alphaTab;
    const track = new model.Track();
    track.name = track.shortName = name;
    track.playbackInfo.program = 25;
    const staff = new model.Staff();
    staff.isPercussion = false;
    // Tuning und Capo wie der Song (die Spur der Akkorde, siehe tuningStaves()), sonst Standard-Tuning ohne Capo.
    const ref = tuningStaves(score)[0];
    const tuning = ref ? [...ref.tuning] : [64, 59, 55, 50, 45, 40];
    staff.stringTuning = new model.Tuning(model.Tuning.findTuning(tuning)?.name ?? '', tuning, false);
    staff.capo = ref?.capo ?? 0;
    track.addStaff(staff);
    const settings = new alphaTab.Settings();
    for (const mb of score.masterBars) {
        const bar = new model.Bar();
        const neighbour = score.tracks[0].staves[0].bars[mb.index];
        bar.clef = model.Clef.G2;
        bar.keySignature = neighbour.keySignature;
        bar.keySignatureType = neighbour.keySignatureType;
        fillEmptyBar(alphaTab, bar, barLength(mb));
        staff.addBar(bar);
    }
    score.addTrack(track);
    setInstrument(alphaTab, track, instrumentByKey('guitar'));
    for (const bar of staff.bars) bar.finish(settings);
}

/** MIDI-Ticks einer ganzen Note (eine Viertel hat 960). */
export const WHOLE_TICKS = 3840;

/** Kürzeste Länge, in die moveContent() einen Schlag teilt: eine Zweiunddreißigstel. */
const MIN_TICKS = WHOLE_TICKS / 32;

/**
 * Länge eines Schlags in MIDI-Ticks, aus Notenwert, Punktierung und Triolennote berechnet. playbackDuration taugt hier
 * nicht: moveContent() teilt Schläge, und neue Schläge haben sie erst nach dem Neueinlesen.
 * @param {Beat} beat Schlag
 * @returns {number} 0 für Grace Notes (sie liegen vor dem Schlag und zählen nicht)
 */
export function beatTicks(beat) {
    if (beat.graceType) return 0;
    let ticks = beat.duration > 0 ? WHOLE_TICKS / beat.duration : WHOLE_TICKS * -beat.duration;
    if (beat.dots === 1) ticks *= 1.5;
    else if (beat.dots === 2) ticks *= 1.75;
    if (beat.hasTuplet) ticks = ticks * beat.tupletDenominator / beat.tupletNumerator;
    return ticks;
}

/**
 * Notenwerte einer Spur, die kürzer sind als eine Zweiunddreißigstel (64tel, 128tel …) und die der Editor nicht
 * unterstützt; Grace Notes zählen nicht.
 * @param {Track} track Spur
 * @returns {number[]} Notenwerte (64, 128 …), die längsten zuerst; leer ohne
 */
function shortDurations(track) {
    const beats = track.staves.flatMap(s => s.bars).flatMap(b => b.voices).filter(v => !v.isEmpty).flatMap(v => v.beats);
    return [...new Set(beats.filter(b => !b.graceType && b.duration > DURATIONS.at(-1)).map(b => b.duration))]
        .sort((x, y) => x - y);
}

/**
 * Spuren mit Schlägen, die kürzer sind als eine Zweiunddreißigstel (shortDurations()).
 * @param {Score} score Noten
 * @returns {Track[]}
 */
export function tracksWithShortBeats(score) {
    return score.tracks.filter(track => shortDurations(track).length);
}

/**
 * Nennt die zu kurzen Schläge von Spuren (shortDurations()).
 * @param {Track[]} tracks Spuren, mindestens eine mit solchen Schlägen
 * @returns {string} z. B. "64tel-Schläge" oder "64tel- und 128tel-Schläge"
 */
export function shortBeatsName(tracks) {
    const names = [...new Set(tracks.flatMap(shortDurations))].sort((x, y) => x - y).map(d => `${d}tel-`);
    return `${[names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' und ')}Schläge`;
}

/**
 * Beschreibt, welche Spuren zu kurze Schläge enthalten (tracksWithShortBeats()).
 * @param {Track[]} tracks Spuren, mindestens eine
 * @returns {string} z. B. "Spur „Voice“ beinhaltet noch 64tel-Schläge"
 */
function describeShortBeats(tracks) {
    const names = tracks.map(t => `„${trackName(t)}“`).join(', ');
    return `${tracks.length === 1 ? `Spur ${names} beinhaltet` : `Spuren ${names} beinhalten`} noch ${shortBeatsName(tracks)}`;
}

/**
 * Schläge einer Stimme mit Anfang (Ticks ab Taktanfang) und Länge.
 * @param {Voice} voice Stimme
 * @returns {{beat: Beat, start: number, end: number}[]}
 */
export function timeline(voice) {
    let start = 0;
    return voice.beats.map(beat => {
        const end = start + beatTicks(beat);
        const entry = {beat, start, end};
        start = end;
        return entry;
    });
}

/**
 * Länge in Schlägen des größten Notenwerts, in dem sie aufgeht.
 * @param {number} ticks Länge in MIDI-Ticks
 * @returns {string} z. B. "1 Achtelschlag", "3 Achtelschläge"; ohne ganzzahlige Vielfache der 64tel ("3/16")
 */
function beatCount(ticks) {
    const names = {1: 'Ganz', 2: 'Halb', 4: 'Viertel', 8: 'Achtel', 16: 'Sechzehntel', 32: 'Zweiunddreißigstel'};
    for (const [value, name] of Object.entries(names)) {
        const unit = WHOLE_TICKS / Number(value);
        if (ticks % unit < 1e-6 || unit - ticks % unit < 1e-6) {
            const n = Math.round(ticks / unit);
            return `${n} ${name}${n === 1 ? 'schlag' : 'schläge'}`;
        }
    }
    return wholeFraction(ticks);
}

/**
 * Länge als Bruchteil einer ganzen Note.
 * @param {number} ticks Länge in MIDI-Ticks
 * @returns {string} z. B. "5/8" oder "1/4"
 */
function wholeFraction(ticks) {
    const unit = WHOLE_TICKS / 64;
    let n = Math.round(ticks / unit);
    let d = 64;
    while (n % 2 === 0 && d > 1) {
        n /= 2;
        d /= 2;
    }
    return `${n}/${d}`;
}

/**
 * Ein Takt, dessen Schläge nicht zur Taktart passen.
 * @typedef {Object} BarLengthProblem
 * @property {Bar} bar Takt der Spur
 * @property {string} text Hinweis, z. B. "1 Achtelschlag zu wenig"
 */

/**
 * Sucht die Takte, deren Schläge länger oder kürzer sind als die Taktart verlangt (je Stimme geprüft; bei einem
 * Auftakt: als die längste Spur, höchstens die Taktart, siehe barLength()). Ein leerer Takt (erste Stimme ohne
 * Inhalt, siehe fillEmptyBar()) ist auch einer; weitere Stimmen dürfen leer sein.
 * @param {Score} score Noten
 * @returns {BarLengthProblem[]} nach Takt sortiert
 */
export function barLengthProblems(score) {
    /** @type {BarLengthProblem[]} */
    const problems = [];
    for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
        const length = barLength(bar.masterBar);
        if (!bar.voices[0]?.beats.length || bar.voices[0].isEmpty) {
            problems.push({bar, text: 'leer, Pausen fehlen'});
            continue;
        }
        for (const voice of bar.voices) {
            if (!voice.beats.length || voice.isEmpty) continue;
            const filled = timeline(voice).at(-1).end;
            if (Math.abs(filled - length) < 1) continue;
            const diff = Math.abs(filled - length);
            problems.push({bar, text: `${beatCount(diff)} zu ${filled > length ? 'viel' : 'wenig'}`});
            break;
        }
    }
    return problems.sort((a, b) => a.bar.index - b.bar.index);
}

/**
 * Zerlegt eine Länge in darstellbare Notenwerte (auch punktiert), die längsten zuerst.
 * @param {number} ticks Länge in MIDI-Ticks
 * @returns {?{duration: number, dots: number}[]} null, wenn es nicht aufgeht (z. B. Triolennoten)
 */
export function splitTicks(ticks) {
    if (ticks <= 0 || ticks % MIN_TICKS) return null;
    const values = DURATIONS.flatMap(duration => [2, 1, 0].map(dots => ({
        duration, dots, ticks: WHOLE_TICKS / duration * [1, 1.5, 1.75][dots],
    })));

    /** @type {{duration: number, dots: number}[]} */
    const parts = [];
    let rest = ticks;
    while (rest > 0) {
        const value = values.find(v => v.ticks <= rest);
        parts.push({duration: value.duration, dots: value.dots});
        rest -= value.ticks;
    }
    return parts;
}

/**
 * Teilt einen Schlag an einer Stelle in zwei: Der erste Teil bleibt der Schlag selbst (mit Akkord, Silbe, Effekten),
 * dahinter kommen neue Schläge mit denselben Tönen, angebunden (Haltebogen), sodass es gleich klingt. Ist eine Länge
 * nur mit mehreren Notenwerten darstellbar (z. B. fünf Sechzehntel), werden es mehrere angebundene Schläge.
 * Effekte, die zum nächsten Schlag führen (Slide, Hammer-on/Pull-off), wandern an das Ende der Kette.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag in der ersten Stimme
 * @param {number} at Stelle in Ticks ab Anfang des Schlags (zwischen 0 und seiner Länge)
 * @returns {?Beat} der Schlag, der an der Stelle beginnt; null, wenn sich der Schlag dort nicht teilen lässt
 *   (Triolennote, Grace Note oder eine Länge, die keine Notenwerte ergibt)
 */
export function splitBeat(alphaTab, beat, at) {
    if (beat.hasTuplet || beat.graceType) return null;
    const head = splitTicks(at);
    const tail = splitTicks(beatTicks(beat) - at);
    if (!head || !tail) return null;
    const [, ...added] = tieChain(alphaTab, beat, [...head, ...tail]);
    beat.voice.beats.splice(beat.voice.beats.indexOf(beat) + 1, 0, ...added);
    return added[head.length - 1];
}

/**
 * Schafft in der Spur mit dem Text Platz für weitere Silben eines Worts ("Silben prüfen": "einer" → "ei-ner"), damit
 * beim Verteilen des neuen Texts (setLyricsText()) nichts nachrutscht: freie Noten zwischen dem Wort und der nächsten
 * Silbe (vor until), so viele wie need. Zuerst wird jede Silbe des Worts, die auf einer Pause steht, eine Note (Ton
 * der Note davor). Dann der Reihe nach:
 * 1. Schon freie Noten dort zählen mit.
 * 2. Die Pause direkt nach dem Wort wird eine Note (Ton der letzten Silbe), wenn sie mindestens eine Sechzehntel lang
 *    ist, höchstens eine Viertel lang (der Rest bleibt Pause).
 * 3. Eine angebundene Fortsetzung der letzten Silbe wird neu angeschlagen.
 * 4. Die längste Note der letzten Silbe (auch die aus 2.) wird geteilt, auf der gröbsten Zählzeit darin (Achtel vor
 *    Sechzehntel vor Zweiunddreißigstel), möglichst in der Mitte; beide Teile mindestens eine Zweiunddreißigstel, keine
 *    Triolennoten.
 * 5. Die Pause direkt vor dem Wort wird eine Note (Ton der ersten Silbe), und die Silben rücken je einen Schlag nach
 *    vorn (nur die erste Strophe).
 * Reicht das alles nicht, ist das Ergebnis null (die Spur kann dann halb geändert sein: vorher an einer Kopie
 * probieren).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} first Schlag der ersten Silbe des Worts
 * @param {Beat} last Schlag der letzten Silbe des Worts
 * @param {number} need weitere Silben
 * @param {number} until Ende des Abschnitts in Ticks (Silben gehen nicht darüber hinaus)
 * @returns {?Beat} Schlag der ersten Silbe danach; null, wenn nicht genug Platz war
 */
export function makeSyllableRoom(alphaTab, first, last, need, until) {
    const time = b => b.voice.bar.masterBar.start + b.playbackStart;
    const sung = b => Boolean(b.lyrics?.[0]?.trim());
    const struck = b => b.notes.length > 0 && !b.notes.every(n => n.isTieDestination);
    const all = first.voice.bar.staff.bars.flatMap(bar => bar.voices[0]?.beats ?? []);
    const i = all.indexOf(last);
    const k = all.indexOf(first);
    if (i < 0 || k < 0) return null;
    let end = all.findIndex((b, j) => j > i && (sung(b) || time(b) >= until));
    if (end < 0) end = all.length;
    const after = all.slice(i + 1, end);
    const free = after.filter(b => struck(b)).length;
    // Fortsetzungen der letzten Silbe (angebunden, direkt dahinter) und die Pause danach.
    const ties = [];
    for (const b of after) {
        if (b.notes.length && b.notes.every(n => n.isTieDestination)) ties.push(b);
        else break;
    }
    const restAfter = after[ties.length];
    const canRestAfter = Boolean(restAfter && !restAfter.notes.length && !restAfter.graceType && !restAfter.hasTuplet
        && beatTicks(restAfter) >= WHOLE_TICKS / 16);
    const before = all[k - 1];
    const canRestBefore = Boolean(before && !before.notes.length && !sung(before) && !before.graceType
        && !before.hasTuplet && time(before) < time(first));
    // Wie oft sich teilen lässt: je Note so oft, wie Zweiunddreißigstel hineinpassen, weniger eins.
    const splittable = b => !b.hasTuplet && !b.graceType && beatTicks(b) % MIN_TICKS === 0;
    const pieces = [splittable(last) ? beatTicks(last) : 0, canRestAfter ? Math.min(beatTicks(restAfter), QUARTER_TICKS) : 0];
    const splits = pieces.reduce((sum, len) => sum + Math.max(0, len / MIN_TICKS - 1), 0);
    if (free + Number(canRestAfter) + ties.length + splits + Number(canRestBefore) < need) return null;

    /**
     * Teilt eine Note auf der gröbsten Zählzeit in ihr, möglichst in der Mitte; der zweite Teil wird neu angeschlagen.
     * @param {Beat} beat Schlag
     * @returns {?Beat} der zweite Teil; null, wenn es nicht geht
     */
    const divide = beat => {
        const start = timeline(beat.voice).find(e => e.beat === beat)?.start ?? 0;
        const length = beatTicks(beat);
        for (const step of [WHOLE_TICKS / 8, WHOLE_TICKS / 16, MIN_TICKS]) {
            const points = [];
            for (let t = Math.ceil((start + 1) / step) * step; t < start + length; t += step) points.push(t);
            if (!points.length) continue;
            const at = points.reduce((a, b) => (Math.abs(b - start - length / 2) < Math.abs(a - start - length / 2) ? b : a));
            const second = splitBeat(alphaTab, beat, at - start);
            if (!second) return null;
            for (const note of second.notes) {
                note.isTieDestination = false;
                note.tieOrigin = null;
            }
            return second;
        }
        return null;
    };

    /**
     * Neuer Ton wie der eines anderen Schlags (angeschlagen, nicht angebunden).
     * @param {Beat} beat Schlag, der den Ton bekommt (Pause)
     * @param {Beat} from Schlag mit dem Ton
     * @returns {void}
     */
    const strike = (beat, from) => {
        for (const note of from.notes) {
            const copy = new alphaTab.model.Note();
            copy.string = note.string;
            copy.fret = note.fret;
            copy.octave = note.octave;
            copy.tone = note.tone;
            beat.addNote(copy);
        }
    };
    // Silben des Worts auf Pausen bekommen eine Note: Ton der nächsten Note davor (sonst danach).
    for (let j = k; j <= i; j++) {
        if (!sung(all[j]) || all[j].notes.length) continue;
        const tone = all.slice(0, j).findLast(struck) ?? all.slice(j + 1).find(struck);
        if (!tone) return null;
        strike(all[j], tone);
    }
    let left = need - free;
    // Noten der letzten Silbe, die sich teilen lassen.
    const parts = splittable(last) ? [last] : [];
    if (left > 0 && canRestAfter) {
        if (beatTicks(restAfter) > QUARTER_TICKS) splitBeat(alphaTab, restAfter, QUARTER_TICKS);
        strike(restAfter, last);
        if (splittable(restAfter)) parts.push(restAfter);
        left--;
    }
    for (const b of ties) {
        if (left <= 0) break;
        for (const note of b.notes) {
            note.isTieDestination = false;
            note.tieOrigin = null;
        }
        left--;
    }
    // Teilen: immer die längste Note.
    while (left > 0 && parts.length) {
        const longest = parts.reduce((a, b) => (beatTicks(b) > beatTicks(a) ? b : a));
        const second = beatTicks(longest) >= 2 * MIN_TICKS ? divide(longest) : null;
        if (!second) break;
        parts.push(second);
        left--;
    }
    if (left > 0 && canRestBefore) {
        strike(before, first);
        const word = all.slice(k, i + 1).filter(sung);
        const syllables = [before, ...word].map(b => b.lyrics?.[0] ?? '');
        setSyllable(before, syllables[1]);
        word.forEach((b, n) => setSyllable(b, n + 2 < syllables.length ? syllables[n + 2] : ''));
        left--;
        if (!left) return before;
    }
    return left > 0 ? null : first;
}

/**
 * Setzt die Silben eines Worts in der Spur mit dem Text ("Silben prüfen"): auf die Schläge seiner bisherigen Silben
 * (count, ab first) und, wenn es mehr sind, auf die freien Noten dahinter bis zur nächsten Silbe; übrige Schläge des
 * alten Worts verlieren ihre Silbe. Ein Zeilenumbruch am Ende des alten Worts bleibt am Ende. Nur die erste Strophe.
 * @param {Beat} first Schlag der ersten Silbe
 * @param {number} count Silben des alten Worts
 * @param {string[]} parts Silben des neuen Worts (mit Bindestrich, z. B. "et-", "was")
 * @returns {boolean} ob genug Schläge da waren (sonst bleibt alles unverändert)
 */
export function setWordSyllables(first, count, parts) {
    const sung = b => Boolean(b.lyrics?.[0]?.trim());
    const struck = b => b.notes.length > 0 && !b.notes.every(n => n.isTieDestination);
    const all = first.voice.bar.staff.bars.flatMap(bar => bar.voices[0]?.beats ?? []);
    const own = [];
    for (let j = all.indexOf(first); j >= 0 && j < all.length && own.length < count; j++) {
        if (sung(all[j])) own.push(all[j]);
    }
    if (own.length < count) return false;
    const extra = [];
    for (let j = all.indexOf(own.at(-1)) + 1; j < all.length && own.length + extra.length < parts.length; j++) {
        if (sung(all[j])) break;
        if (struck(all[j])) extra.push(all[j]);
    }
    const targets = [...own, ...extra];
    if (targets.length < parts.length) return false;
    const end = own.at(-1).lyrics[0].match(/\s*$/)?.[0] ?? '';
    targets.forEach((b, k) => setSyllable(b, k < parts.length ? parts[k] + (k === parts.length - 1 ? end : '') : ''));
    return true;
}

/**
 * Macht aus einem Schlag eine Kette angebundener Schläge mit den angegebenen Notenwerten, die gleich klingt: Der erste
 * bleibt der Schlag selbst (mit Akkord, Silbe, Effekten), die übrigen sind neue mit denselben Tönen (Haltebogen; bei
 * einer Pause Pausen). Effekte, die zum nächsten Schlag führen (Slide, Hammer-on/Pull-off), wandern ans Ende. Die
 * neuen Schläge stehen noch in keiner Stimme.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Beat} beat Schlag (keine Triolennote)
 * @param {{duration: number, dots: number}[]} parts Notenwerte, mindestens einer
 * @returns {Beat[]} die Kette, beginnend mit dem Schlag
 */
export function tieChain(alphaTab, beat, parts) {
    const [first, ...more] = parts;
    beat.duration = first.duration;
    beat.dots = first.dots;
    const added = more.map(({duration, dots}) => {
        const copy = new alphaTab.model.Beat();
        copy.duration = duration;
        copy.dots = dots;
        copy.dynamics = beat.dynamics;
        copy.voice = beat.voice;
        for (const note of beat.notes) {
            const tied = new alphaTab.model.Note();
            tied.string = note.string;
            tied.fret = note.fret;
            tied.octave = note.octave;
            tied.tone = note.tone;
            tied.percussionArticulation = note.percussionArticulation;
            tied.isTieDestination = true;
            copy.addNote(tied);
        }
        return copy;
    });
    const last = added.at(-1);
    if (last) {
        beat.notes.forEach((note, i) => {
            const moved = last.notes[i];
            moved.slideOutType = note.slideOutType;
            moved.isHammerPullOrigin = note.isHammerPullOrigin;
            note.slideOutType = alphaTab.model.SlideOutType.None;
            note.isHammerPullOrigin = false;
        });
    }
    return [beat, ...added];
}

/**
 * Hängt eine Silbe an eine andere (beide landen auf einem Schlag): Silben eines Worts ("Frank-" "furt") ohne
 * Trennstrich zusammen, sonst mit Leerzeichen. Ein Zeilenumbruch (LYRICS_BREAK, LYRICS_TAIL) bleibt am Ende.
 * @param {string} a erste Silbe
 * @param {string} b zweite Silbe
 * @returns {string}
 */
export function joinSyllables(a, b) {
    const left = (a ?? '').trim();
    const right = (b ?? '').trim();
    if (!left || !right) return left || right;
    const text = left.endsWith('-') ? left.slice(0, -1) + right : `${left} ${right}`;
    // Der längere Umbruch bleibt (ein Nachlauf vor einem einfachen).
    const end = [a, b].map(lyricsBreakOf).reduce((x, y) => (y.length > x.length ? y : x));
    return end ? text.replace(/\s*\n\s*/g, ' ') + end : text;
}

/**
 * Wie moveContent() mit Schlägen umgeht, die die Zielspur an der Stelle eines Akkords bzw. einer Silbe nicht hat:
 * "insert" teilt den dort klingenden Schlag (siehe splitBeat()), "shift" setzt auf diesen Schlag (also nach vorne).
 * @typedef {'insert'|'shift'} MoveMode
 */

/**
 * Ergebnis von moveContent().
 * @typedef {Object} MoveResult
 * @property {number} moved Akkorde bzw. Silben, die in der Zielspur gelandet sind
 * @property {number} exact davon auf einem Schlag, der an derselben Stelle beginnt
 * @property {number} split davon auf einem Schlag, der dafür geteilt wurde
 * @property {number} shifted davon nach vorne auf den klingenden Schlag gesetzt
 * @property {number} lost Akkorde, die auf einem Schlag mit anderem Akkord landen würden und wegfallen
 * @property {{bar: number, name: string, kept: string, track: string}[]} lostChords diese Akkorde: Takt (Index),
 *   Name, der Akkord, der an der Stelle bleibt, und die Spur, aus der der weggefallene kam
 * @property {number} dropped Silben, die die Zielspur oder eine dritte Spur vorher hatte und die wegfallen
 */

/**
 * Zieht die Akkorde bzw. den Liedtext in eine Spur um, damit sie an genau einer Stelle stehen.
 *
 * Akkorde: Alle Akkorde der anderen Spuren kommen in die Zielspur (Regel wie mergeChords(): die Zielspur gewinnt,
 * dann die Spuren in ihrer Reihenfolge), umgerechnet auf ihren Capo (Griffnamen gelten relativ zum Capo). Die
 * Griffbilder setzt danach normalizeChords().
 *
 * Text: Der Text der Spur mit dem meisten Text (lyricsTrack()) kommt in die Zielspur, und zwar ganz, alle Strophen.
 * Was die Zielspur oder eine dritte Spur an Text hatte, fällt weg (meist derselbe Text doppelt); hält die Zielspur
 * schon den meisten Text, wird nur der Rest entfernt.
 *
 * Beginnt in der Zielspur an der Stelle kein Schlag, entscheidet mode. Danach stehen in den anderen Spuren keine
 * Akkorde bzw. kein Text mehr (ungenutzte Akkorddefinitionen fallen auch weg).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @param {'chords'|'lyrics'} kind was umzieht
 * @param {number} target Index der Zielspur
 * @param {MoveMode} mode Umgang mit Stellen ohne Schlag
 * @returns {MoveResult}
 */
export function moveContent(alphaTab, score, kind, target, mode) {
    const dest = score.tracks[target];
    const staff = dest.staves[0];

    /** @type {MoveResult} */
    const result = {moved: 0, exact: 0, split: 0, shifted: 0, lost: 0, dropped: 0, lostChords: []};
    const isChords = kind === 'chords';
    const source = isChords ? null : lyricsTrack(score);
    const sources = isChords ? score.tracks.filter(t => t !== dest) : source && source !== dest ? [source] : [];

    /** @type {{bar: number, tick: number, order: number, beat: Beat, staff: Staff}[]} */
    const items = [];
    sources.forEach((track, order) => {
        for (const st of track.staves) for (const bar of st.bars) for (const voice of bar.voices) {
            for (const {beat, start} of timeline(voice)) {
                if (isChords ? beat.chordId && st.chords?.get(beat.chordId) : hasLyrics(beat)) {
                    items.push({bar: bar.index, tick: start, order, beat, staff: st});
                }
            }
        }
    });
    // Text der Zielspur und dritter Spuren fällt weg (siehe oben); gezählt für die Nachfrage.
    if (!isChords) {
        for (const track of score.tracks) {
            if (track === source && track !== dest) continue;
            for (const st of track.staves) for (const bar of st.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
                if (!hasLyrics(beat)) continue;
                if (track !== dest || source !== dest) {
                    result.dropped++;
                    beat.lyrics = null;
                }
            }
        }
    }
    items.sort((a, b) => a.bar - b.bar || a.tick - b.tick || a.order - b.order);
    for (const item of items) {
        const bar = staff.bars[item.bar];
        const voice = bar?.voices[0];
        if (!voice) continue;
        const beats = timeline(voice).filter(e => e.end > e.start);
        let entry = beats.find(e => e.start === item.tick);
        let how = 'exact';
        if (!entry) {
            const sounding = beats.find(e => e.start < item.tick && item.tick < e.end) ?? beats[beats.length - 1];
            const split = mode === 'insert' && sounding ? splitBeat(alphaTab, sounding.beat, item.tick - sounding.start)
                : null;
            entry = split ? {beat: split, start: item.tick, end: item.tick} : sounding;
            how = split ? 'split' : 'shifted';
        }
        if (!entry) continue;
        const beat = entry.beat;
        if (isChords) {
            const chord = item.staff.chords.get(item.beat.chordId);
            const name = transposeChordName(chord.name, item.staff.capo - staff.capo);
            if (beat.chordId) {
                // Gleicher Akkord: nichts zu tun. Anderer: Der zuerst gesetzte gewinnt (die Zielspur, dann nach
                // Reihenfolge).
                const kept = staff.chords?.get(beat.chordId)?.name;
                if (kept !== name) {
                    result.lost++;
                    result.lostChords.push({bar: item.bar, name, kept, track: trackName(item.staff.track)});
                    continue;
                }
            } else {
                let id = [...staff.chords ?? []].find(([, c]) => c.name === name)?.[0];
                if (id === undefined) {
                    const copy = new alphaTab.model.Chord();
                    copy.name = name;
                    // Der Griff passt nur bei gleichem Capo und gleich vielen Saiten.
                    copy.strings = name === chord.name && chord.strings.length === staff.tuning.length ? [...chord.strings] : [];
                    copy.firstFret = chord.firstFret;
                    copy.barreFrets = [...chord.barreFrets];
                    id = name;
                    staff.addChord(id, copy);
                }
                beat.chordId = id;
            }
        } else {
            const incoming = item.beat.lyrics;
            const lyrics = beat.lyrics ? [...beat.lyrics] : [];
            incoming.forEach((syllable, i) => {
                lyrics[i] = joinSyllables(lyrics[i] ?? '', syllable ?? '');
            });
            beat.lyrics = lyrics;
        }
        result.moved++;
        result[how]++;
    }
    // Aus den anderen Spuren entfernen: Akkorde (auch unterlegene) samt ungenutzter Definitionen, Text.
    for (const track of score.tracks) {
        if (track === dest) continue;
        for (const st of track.staves) {
            for (const bar of st.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
                if (isChords) beat.chordId = null;
                else beat.lyrics = null;
            }
            if (isChords) st.chords?.clear();
        }
    }
    return result;
}

/**
 * Nimmt einer Spur Akkorde und Text, z. B. einer Kopie: Beides steht an genau einer Stelle im Song (siehe notation.js).
 * @param {Track} track Spur, wird geändert
 * @returns {void}
 */
export function stripContent(track) {
    for (const staff of track.staves) {
        for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
            beat.chordId = null;
            beat.lyrics = null;
        }
        staff.chords?.clear();
    }
}

/**
 * Freier Name für eine neue Spur: der gewünschte, ist er vergeben, mit angehängter Nummer ("picking 2").
 * @param {Score} score Noten
 * @param {string} name gewünschter Name
 * @param {?Track} [self] die Spur, die den Namen bekommt, wenn sie schon in den Noten steht (ihr bisheriger Name
 *   zählt nicht als vergeben)
 * @returns {string}
 */
export function freeTrackName(score, name, self = null) {
    const taken = new Set(score.tracks.filter(t => t !== self).map(t => t.name.trim().toLowerCase()));
    const base = name.trim() || 'Spur';
    if (!taken.has(base.toLowerCase())) return base;
    let n = 2;
    while (taken.has(`${base} ${n}`.toLowerCase())) n++;
    return `${base} ${n}`;
}

/**
 * Hängt eine Spur aus anderen (frisch gelesenen) Noten an einer Stelle in die Reihenfolge ein. Wie bei pasteBars()
 * werden ihre Takte umgehängt; Taktart, Tempo usw. (masterBars) bleiben die des Songs.
 * @param {Score} score Noten, werden geändert
 * @param {Track} track Spur aus anderen Noten
 * @param {number} at Index, den sie bekommen soll
 * @returns {void}
 */
function insertTrack(score, track, at) {
    score.addTrack(track);
    score.tracks.splice(track.index, 1);
    score.tracks.splice(at, 0, track);
    score.tracks.forEach((t, i) => {
        t.index = i;
    });
    relinkBars(score);
}

/**
 * Verdoppelt eine Spur: Die Kopie kommt direkt dahinter (oder an die Stelle at), heißt wie das Original mit Nummer
 * und hat weder Akkorde noch Text (beides steht an genau einer Stelle im Song, siehe notation.js).
 * @param {function(string): Score} parse liest alphaTex ein
 * @param {string} tex alphaTex der Noten (Stand vor der Änderung)
 * @param {Score} score dieselben Noten als Modell, werden geändert
 * @param {number} index zu kopierende Spur
 * @param {number} [at] Index, den die Kopie bekommt
 * @returns {Track} die Kopie
 */
export function duplicateTrack(parse, tex, score, index, at = index + 1) {
    const copy = parse(tex).tracks[index];
    stripContent(copy);
    copy.name = copy.shortName = freeTrackName(score, score.tracks[index].name);
    insertTrack(score, copy, at);
    return copy;
}

/**
 * Leitet aus einer Spur (z. B. Fingerstyle) eine reine Melodiespur ab und setzt sie als letzte Spur ein: Wo in der
 * Textspur an derselben Stelle eine Silbe steht, bleibt vom Schlag nur der höchste Ton (neu angeschlagen, ohne
 * Haltebogen davor) mit seiner Dauer. Klingt dieser Ton per Haltebogen in die folgenden Schläge ohne Silbe weiter,
 * bleibt auch die Fortsetzung samt Haltebogen. Alle anderen Schläge werden Pausen, und aufeinanderfolgende Pausen
 * werden zu möglichst wenigen zusammengefasst (mergeRests()); weitere Stimmen der Spur werden Pausen. Ghost Notes
 * werden normale Töne. Die neue Spur heißt "Melodie", hat das Instrument Gesang, kommt ans Ende und bekommt den Text
 * (moveContent()). Mit simplify werden danach die Notenwerte vereinfacht (simplifyRhythm()), bevor die Akkorde
 * kommen. Mit Ziel ersetzt sie die Zielspur: Stelle, Name und Instrument bleiben, trug sie die Akkorde, ziehen sie
 * mit.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {function(string): Score} parse liest alphaTex ein
 * @param {string} tex alphaTex der Noten (Stand vor der Änderung)
 * @param {Score} score dieselben Noten als Modell, werden geändert
 * @param {number} index Spur, aus der die Melodie kommt
 * @param {?number} [target] Spur, die überschrieben wird (auch die Quellspur selbst); null für eine neue
 * @param {RhythmSimplification} [simplify] wie die Notenwerte vereinfacht werden; ohne bleiben sie, wie sie sind
 * @returns {?{notes: number, bars: number, moved: number, kept: number[]}} Melodietöne, Takte, deren Pausen nicht
 *   zusammengefasst werden konnten (Triolennoten, Grace Notes: dort bleiben sie, wie sie sind), beim Vereinfachen
 *   gerückte Noten und Takte (Indizes), die sich nicht vereinfachen ließen; null ohne Text
 */
export function deriveMelodyTrack(alphaTab, parse, tex, score, index, target = null, simplify = {grid: 0, triplets: false}) {
    const text = lyricsTrack(score);
    if (!text) return null;

    /** @type {Set<string>} Stellen mit Silbe: Takt und Start des Schlags */
    const sung = new Set();
    for (const bar of text.staves[0].bars) for (const voice of bar.voices) for (const beat of voice.beats) {
        if (beat.lyrics?.[0]?.trim()) sung.add(`${bar.index}|${beat.playbackStart}`);
    }
    const copy = parse(tex).tracks[index];
    stripContent(copy);
    const result = {notes: 0, bars: 0, moved: 0, kept: []};
    for (const staff of copy.staves) {
        /** @type {?Note} zuletzt behaltener Melodieton; klingt er per Haltebogen weiter, bleibt die Fortsetzung */
        let held = null;
        for (const bar of staff.bars) for (const [v, voice] of bar.voices.entries()) {
            for (const beat of voice.beats) {
                beat.text = null;
                beat.brushType = alphaTab.model.BrushType.None;
                beat.pickStroke = alphaTab.model.PickStroke.None;
                let keep = null;
                if (v === 0 && sung.has(`${bar.index}|${beat.playbackStart}`)) {
                    keep = beat.notes.reduce((a, n) => (!a || n.realValue > a.realValue ? n : a), null);
                    if (keep) {
                        keep.isTieDestination = false;
                        keep.tieOrigin = null;
                        result.notes++;
                    }
                } else if (v === 0) {
                    keep = held && beat.notes.find(n => n.isTieDestination && n.tieOrigin === held) || null;
                }
                for (const note of [...beat.notes]) if (note !== keep) beat.removeNote(note);
                // Eine Melodie singt man voll aus: keine Ghost Notes (in der Gitarre oft leise Anschläge).
                if (keep) keep.isGhost = false;
                if (v === 0) held = keep;
            }
            if (v === 0 && !mergeRests(alphaTab, voice)) result.bars++;
        }
        // Hammer-on/Pull-off und Legato-Slide führen zur nächsten Note auf derselben Saite; fiel sie weg (nur
        // Gitarre, keine Silbe), hätten sie kein Ziel und ließen sich nicht schreiben.
        const {SlideOutType} = alphaTab.model;
        for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
            for (const note of beat.notes) {
                const target = beat.nextBeat?.notes.find(n => n.string === note.string) ?? null;
                if (target) continue;
                note.isHammerPullOrigin = false;
                if (note.slideOutType === SlideOutType.Shift || note.slideOutType === SlideOutType.Legato) {
                    note.slideOutType = SlideOutType.None;
                }
            }
        }
    }
    const old = target === null ? null : score.tracks[target];
    copy.name = copy.shortName = freeTrackName(score, 'Melodie', copy);
    // Die neue Spur kommt vor die alte (an ihre Stelle), die alte fällt am Ende weg.
    insertTrack(score, copy, old ? target : score.tracks.length);
    setInstrument(alphaTab, copy, old ? instrumentOf(old) : instrumentByKey('voice'));
    moveContent(alphaTab, score, 'lyrics', copy.index, 'insert');
    if (simplify.grid || simplify.triplets) {
        for (const bar of copy.staves[0].bars) {
            const voice = bar.voices[0];
            if (!voice || voice.isEmpty) continue;
            const moved = simplifyRhythm(alphaTab, voice, simplify);
            if (moved === null) result.kept.push(bar.index);
            else result.moved += moved;
        }
    }
    if (old) {
        if (chordsTrack(score) === old) moveContent(alphaTab, score, 'chords', copy.index, 'insert');
        deleteTrack(score, old.index);
        copy.name = copy.shortName = old.name;
    }
    return result;
}

/**
 * Wie "Melodie ableiten" die Notenwerte vereinfacht ("Notenwerte vereinfachen").
 * @typedef {Object} RhythmSimplification
 * @property {0|8|16} grid feinstes Raster (Achtel bzw. Sechzehntel); 0: Noten bleiben, wo sie sind
 * @property {boolean} triplets Triolen auflösen
 */

/**
 * Vereinfacht den Rhythmus einer Stimme (eine Melodie: höchstens ein Ton je Schlag), so wie "Metrum umschreiben"
 * ungenau Notiertes rückt:
 * - Einsätze und Enden der Noten rücken auf das nächste Rasterpunkt (höchstens ein halbes Raster weit). Eine Note
 *   bleibt mindestens ein Raster lang und reicht höchstens bis zum nächsten Einsatz; eine kurze Pause nach einer Note
 *   geht so in ihr auf, längere bleiben (Atempausen). Reichte eine Note bis zum nächsten Einsatz, bleibt das so.
 * - Triolen auflösen: Eine Triole füllt die Länge zweier ihrer Notenwerte (Triolenachtel eine Viertel, Triolenviertel
 *   eine Halbe). Steht nur die zweite oder die dritte Stelle der Triole, kommt sie auf die Mitte (Triolenviertel und
 *   Triolenachtel werden zwei Achtel, wie Swing); stehen beide, kommen sie auf die Mitte und drei Viertel (drei
 *   Triolenachtel werden Achtel und zwei Sechzehntel, das geht nur mit dem Raster der Sechzehntel). Ohne Raster gilt
 *   für die Triolen das der Sechzehntel.
 * - Danach schreibt splitTicks() jede Note neu, angebundene Schläge mit möglichst wenigen Notenwerten; Silben,
 *   Akkorde und Haltebögen in den Takt davor und danach bleiben am ersten bzw. letzten Schlag der Note.
 * Schläge mit Silbe ohne Ton (Pausen) rücken wie Noten. Der Takt bleibt unverändert, wenn er Grace Notes hat, wenn er
 * Triolen hat und sie nicht aufgelöst werden sollen, oder wenn zwei Einsätze auf dieselbe Stelle fielen.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Voice} voice Stimme, wird geändert
 * @param {RhythmSimplification} simplify Raster und Triolen
 * @returns {?number} gerückte Noten (Einsatz oder Ende); null, wenn der Takt so bleiben muss
 */
export function simplifyRhythm(alphaTab, voice, simplify) {
    const beats = timeline(voice);
    if (beats.some(e => e.beat.graceType)) return null;
    const tuplets = beats.some(e => e.beat.hasTuplet);
    if (tuplets && !simplify.triplets) return simplify.grid ? null : 0;
    if (!simplify.grid && !tuplets) return 0;
    const total = beats.at(-1)?.end ?? 0;

    /** Noten (und Silben ohne Ton): erster Schlag, Anfang und Ende samt angebundener Schläge im Takt. */
    const events = [];
    for (const e of beats) {
        const head = e.beat.notes.length > 0 || e.beat.lyrics?.some(l => l?.trim());
        const last = events.at(-1);
        const tied = e.beat.notes.length > 0 && e.beat.notes.every(n => n.isTieDestination)
            && !e.beat.lyrics?.some(l => l?.trim())
            && last && last.end === e.start && !last.beat.isRest;
        if (tied) {
            last.end = e.end;
        } else if (head) {
            events.push({beat: e.beat, start: e.start, end: e.end, tuplet: e.beat.hasTuplet});
        }
    }
    // Nur Pausen: nichts zu rücken.
    if (!events.length) return 0;
    // Pausen werden neu geschrieben: Ihre Automationen (z. B. das Instrument am Anfang der Spur) kommen an den neuen
    // ersten Schlag, wenn sie am Taktanfang stehen; mitten im Takt bliebe ihre Stelle nicht sicher, der Takt bleibt.
    const automated = beats.filter(e => e.beat.automations.length && !events.some(ev => ev.beat === e.beat));
    if (automated.some(e => e.start > 0)) return null;
    /**
     * Triole, in der eine Stelle liegt: Anfang und Länge (zwei Notenwerte). Triolen folgen ab dem Anfang ihrer Reihe
     * von Triolennoten aufeinander; mit Triolenvierteln darin ist eine eine Halbe lang, sonst eine Viertel.
     * @param {number} tick Stelle (Anfang einer Triolennote)
     * @returns {{start: number, span: number}}
     */
    const tripletAt = tick => {
        const i = beats.findIndex(e => e.start === tick);
        let a = i;
        while (a > 0 && beats[a - 1].beat.hasTuplet) a--;
        let b = i;
        while (b < beats.length - 1 && beats[b + 1].beat.hasTuplet) b++;
        const run = beats.slice(a, b + 1);
        const span = run.some(e => e.beat.duration <= 4) ? 2 * QUARTER_TICKS : QUARTER_TICKS;
        return {start: beats[a].start + Math.floor((tick - beats[a].start + 1) / span) * span, span};
    };
    const unit = grid => (grid ? WHOLE_TICKS / grid : 0);
    const near = (t, step) => Math.round(t / step) * step;

    // Neue Einsätze.
    const starts = events.map(ev => {
        if (!ev.tuplet) return simplify.grid ? near(ev.start, unit(simplify.grid)) : ev.start;
        const step = unit(simplify.grid || 16);
        const {start, span} = tripletAt(ev.start);
        const at = x => Math.abs(ev.start - start - x) < 1;
        const second = span / 3;
        const third = span * 2 / 3;
        if (at(second) || at(third)) {
            const used = x => events.some(o => o.tuplet && Math.abs(o.start - start - x) < 1);
            const to = used(second) && used(third) && at(third) ? span * 3 / 4 : span / 2;
            return to % step ? NaN : start + to;
        }
        return near(ev.start, step);
    });
    for (let i = 0; i < starts.length; i++) {
        if (!Number.isFinite(starts[i]) || starts[i] >= total || (i > 0 && starts[i] <= starts[i - 1])) return null;
    }
    // Neue Enden: auf das Raster, mindestens eines lang, höchstens bis zum nächsten Einsatz (gebunden: bis dorthin).
    const ends = events.map((ev, i) => {
        const next = starts[i + 1] ?? total;
        if (ev.end === (events[i + 1]?.start ?? total)) return next;
        const step = ev.tuplet ? unit(simplify.grid || 16) : unit(simplify.grid);
        const end = step ? Math.max(near(ev.end, step), starts[i] + step) : ev.end;
        return Math.min(end, next);
    });
    const restParts = ticks => (ticks > 0 ? splitTicks(ticks) : []);
    const plan = events.map((ev, i) => ({
        ev, gap: restParts(starts[i] - (i ? ends[i - 1] : 0)), parts: splitTicks(ends[i] - starts[i]),
    }));
    const tail = restParts(total - (ends.at(-1) ?? 0));
    if (!tail || plan.some(p => !p.gap || !p.parts)) return null;

    const rest = ({duration, dots}) => {
        const beat = new alphaTab.model.Beat();
        beat.voice = voice;
        beat.duration = duration;
        beat.dots = dots;
        return beat;
    };
    /** @type {Beat[]} */
    const rebuilt = [];
    for (const {ev, gap, parts} of plan) {
        rebuilt.push(...gap.map(rest));
        ev.beat.tupletNumerator = -1;
        ev.beat.tupletDenominator = -1;
        rebuilt.push(...tieChain(alphaTab, ev.beat, parts));
    }
    rebuilt.push(...tail.map(rest));
    for (const e of automated) rebuilt[0].automations.push(...e.beat.automations);
    voice.beats.splice(0, voice.beats.length, ...rebuilt);
    let start = 0;
    for (const beat of rebuilt) {
        beat.playbackStart = start;
        start += beatTicks(beat);
    }
    return events.filter((ev, i) => ev.start !== starts[i] || ev.end !== ends[i]).length;
}

/**
 * Fasst in einer Stimme aufeinanderfolgende Pausen zu möglichst wenigen Notenwerten zusammen (splitTicks()). Schläge
 * mit Tönen bleiben, wie sie sind (dieselben Objekte, gleiche Dauer und gleicher Anfang). Triolennoten und Grace Notes
 * bleiben ebenfalls, wie sie sind.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Voice} voice Stimme, wird geändert
 * @returns {boolean} ob zusammengefasst wurde (false: Triolennote oder Grace Note im Takt)
 */
function mergeRests(alphaTab, voice) {
    if (voice.beats.some(b => b.hasTuplet || b.graceType)) return false;

    /** @type {Beat[]} */
    const beats = [];

    /** @type {Beat[]} */
    let run = [];
    const flush = () => {
        if (!run.length) return;
        const ticks = run.reduce((sum, b) => sum + beatTicks(b), 0);
        for (const [i, {duration, dots}] of (splitTicks(ticks) ?? []).entries()) {
            const rest = new alphaTab.model.Beat();
            rest.voice = voice;
            rest.dynamics = run[0].dynamics;
            // Automationen (z. B. das Instrument am Anfang der Spur) bleiben an der ersten Pause.
            if (i === 0) rest.automations = run[0].automations;
            rest.duration = duration;
            rest.dots = dots;
            beats.push(rest);
        }
        run = [];
    };
    for (const beat of voice.beats) {
        if (beat.notes.length) {
            flush();
            beats.push(beat);
        } else {
            // Eine Pause mit Automation beginnt eine neue Folge, damit die Automation an ihrer Stelle bleibt.
            if (beat.automations.length) flush();
            run.push(beat);
        }
    }
    flush();
    voice.beats.splice(0, voice.beats.length, ...beats);
    let start = 0;
    for (const beat of beats) {
        beat.playbackStart = start;
        start += beatTicks(beat);
    }
    return true;
}

/**
 * Legt die Note einer Saite auf eine andere Saite, ohne dass sich der Ton ändert (der Bund wird umgerechnet). Geht
 * nur, wenn die Zielsaite frei ist und der Bund dort zwischen 0 und 24 liegt.
 * @param {Staff} staff Notensystem
 * @param {Beat} beat Schlag
 * @param {number} from Saite der Note
 * @param {number} to Zielsaite
 * @returns {boolean} ob verschoben wurde
 */
export function moveNoteToString(staff, beat, from, to) {
    const note = noteOn(beat, from);
    if (!note || from === to || noteOn(beat, to) || to < 1 || to > staff.tuning.length) return false;
    const open = string => staff.tuning[staff.tuning.length - string];
    const fret = note.fret + open(from) - open(to);
    if (fret < 0 || fret > MAX_FRET) return false;
    note.string = to;
    note.fret = fret;
    note.isTieDestination = false;
    return true;
}


// --------------------------------------------------------------------------------------------------------------------
// Transponieren
// --------------------------------------------------------------------------------------------------------------------
//
// Transponieren auf der Bearbeitungsseite.
//
// Die Funktion schreibt die Noten um und speichert keine Verschiebung: Töne, Tabs, Akkordnamen samt Griffen und
// Vorzeichen stehen danach in der neuen Tonart in den Noten. Den Capo rührt sie nicht an (die Bünde zählen ab dem
// Capo); den ändert man getrennt, und dabei bleiben die Griffe (setCapo() in notation.js). Beides zusammen
// ergibt z. B. "−2 transponieren und Capo 2": gleiche Tonhöhe wie vorher, aber andere, leichtere Griffe. Die Audiospur
// lässt sich nicht verschieben und klingt weiter im Original.
//
// Wahl der Griffe (stringedStaff()): Je Notensystem mit Saiten und je Stimme geht die Funktion Schlag für Schlag durch
// die Noten. Zu jedem Schlag gibt es mehrere mögliche Verteilungen der neuen Töne auf die Saiten; gewählt wird die mit
// den geringsten Kosten:
//
// - Die Greifhand erreicht höchstens vier Bünde (sonst hohe Strafe),
// - leere Saiten und tiefe Lagen sind günstig, hohe Bünde teurer,
// - die Lage (mittlerer Bund der gegriffenen Töne) soll sich gegenüber dem Schlag davor wenig ändern,
// - die Töne bleiben möglichst auf den Saiten, auf denen sie waren (eine Melodie springt nicht quer über das
//   Griffbrett, ein Picking Pattern behält seine Saiten),
// - eine Oktave verschoben wird ein Ton nur, wenn die Töne des Schlags sonst nicht alle zu greifen sind.
//
// Gebundene Noten folgen ihrer Ausgangsnote. Liegt ein Ton außerhalb des Griffbretts, kommt er eine Oktave näher
// (gezählt, der Editor meldet es). Schlagzeug bleibt, Flageoletts ebenfalls (gezählt).
//
// --------------------------------------------------------------------------------------------------------------------

/** Größte Verschiebung in Halbtönen (nach oben und unten). */
export const SHIFT_MAX = 12;

/** Größte Spanne der Greifhand in Bünden, ohne Strafe. */
const HAND_SPAN = 4;

/** Strafe je Bund über der Spanne. */
const SPAN_PENALTY = 6;

/** Strafe je Bund Lagenwechsel gegenüber dem Schlag davor. */
const POSITION_JUMP = 0.5;

/** Strafe je Bund (mittlerer Bund) für hohe Lagen. */
const POSITION_HEIGHT = 0.1;

/** Strafe je Bund über dem 7. Bund, je gegriffener Note. */
const HIGH_FRET = 0.12;

/** Bonus (Abzug) je leerer Saite. */
const OPEN_BONUS = 0.6;

/** Strafe je Oktave, um die ein Ton verschoben wird, weil er sonst nicht zu greifen wäre. */
const OCTAVE_PENALTY = 5;

/** Strafe je Saite, um die ein Ton von seiner alten Saite abweicht. */
const STRING_MOVE = 0.9;

/**
 * Ergebnis des Transponierens.
 * @typedef {Object} TransposeResult
 * @property {number} notes Zahl der verschobenen Noten
 * @property {number} octaves Noten, die nur eine Oktave näher auf das Griffbrett passten
 * @property {number} skipped Noten, die unverändert blieben (Flageoletts)
 * @property {number} chords umbenannte Akkorde (Namen in allen Spuren)
 */

/**
 * Setzt das Instrument einer Spur (MIDI-Programm). Dazu gehören die Instrumentwechsel an den Schlägen (Automation
 * "Instrument"), die Guitar Pro am Anfang jeder Spur ablegt: Sie überstimmen sonst das Programm der Spur, und der
 * Synth klänge unverändert.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Track} track Spur, wird geändert
 * @param {number} program MIDI-Programm (0 bis 127)
 * @returns {void}
 */
export function setTrackProgram(alphaTab, track, program) {
    const old = track.playbackInfo.program;
    track.playbackInfo.program = program;
    const type = alphaTab.model.AutomationType.Instrument;
    for (const staff of track.staves) for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
        for (const automation of beat.automations) {
            if (automation.type === type && automation.value === old) automation.value = program;
        }
    }
}

/**
 * Ein Instrument einer Spur: der Klang (General-MIDI-Programm; Liste und Regeln in docs/Instrumente.md). Die Lage der
 * Noten hängt nicht am Instrument: Jede Spur ist Gitarren-Tab und wird wie Gitarre notiert (TAB_NOTATION).
 * @typedef {Object} Instrument
 * @property {string} key Schlüssel, z. B. "guitar"
 * @property {string} name Name in der Auswahlliste, z. B. "Akustikgitarre"
 * @property {?number} program MIDI-Programm des Klangs; null beim Schlagzeug (Schlagzeugkanal)
 * @property {number[]} programs MIDI-Programme, die zu diesem Instrument werden
 * @property {string} examples Instrumente dieser Gruppe für den Tooltip, z. B. "Querflöte, Blockflöte, Panflöte"
 */

/**
 * Ganze Zahlen von a bis b.
 * @param {number} a erste
 * @param {number} b letzte
 * @returns {number[]}
 */
const programRange = (a, b) => Array.from({length: b - a + 1}, (_, i) => a + i);

/**
 * Die Instrumente, die eine Spur haben kann (docs/Instrumente.md), in der Reihenfolge der Auswahlliste. Ein Instrument
 * legt nur den Klang fest (General-MIDI-Programm); die Notenlage ist für alle gleich (TAB_NOTATION). Gewählt wird es im
 * Dialog "Spuren", beim Import ordnet der Konfliktlöser jeder Spur eines zu und macht Spuren ohne Saiten zu Tab.
 * @type {Instrument[]}
 */
export const INSTRUMENTS = [
    {
        key: 'piano', name: 'Klavier', program: 0, programs: programRange(0, 7),
        examples: 'Flügel, E-Piano, Honky-Tonk, Cembalo, Clavinet'
    },
    {
        key: 'mallets', name: 'Xylophon', program: 13, programs: [...programRange(8, 15), 108],
        examples: 'Glockenspiel, Vibraphon, Marimba, Celesta, Spieluhr, Röhrenglocken, Hackbrett, Kalimba'
    },
    {
        key: 'organ', name: 'Orgel', program: 16, programs: programRange(16, 23),
        examples: 'Hammond-Orgel, Kirchenorgel, Akkordeon, Bandoneon, Mundharmonika'
    },
    {
        key: 'guitar', name: 'Akustikgitarre', program: 25, programs: [24, 25, 46, ...programRange(104, 107)],
        examples: 'Westerngitarre, Konzertgitarre (Nylon), Harfe, Banjo, Sitar, Koto'
    },
    {
        key: 'electric', name: 'E-Gitarre', program: 27, programs: programRange(26, 28),
        examples: 'Jazzgitarre, cleane E-Gitarre, gedämpfte E-Gitarre'
    },
    {
        key: 'distortion', name: 'E-Gitarre verzerrt', program: 30, programs: programRange(29, 31),
        examples: 'Overdrive, Distortion, Flageolett-Gitarre'
    },
    {
        key: 'bass', name: 'Bass', program: 32, programs: programRange(32, 39),
        examples: 'E-Bass, akustischer Bass, Fretless, Slap-Bass, Synth-Bass'
    },
    {
        key: 'strings',
        name: 'Streicher',
        program: 48,
        programs: [...programRange(40, 45), ...programRange(47, 51), 110],
        examples: 'Geige, Bratsche, Cello, Kontrabass, Pizzicato, Streichorchester, Fiddle, Pauke'
    },
    {
        key: 'voice', name: 'Gesang', program: 53, programs: programRange(52, 54),
        examples: 'Chor, Stimme ("Ooh"), Synth-Stimme'
    },
    {
        key: 'brass', name: 'Trompete', program: 56, programs: programRange(56, 63),
        examples: 'Posaune, Tuba, Waldhorn, Blechbläsersatz'
    },
    {
        key: 'reed', name: 'Klarinette', program: 71, programs: [...programRange(64, 71), 109, 111],
        examples: 'Saxophon (Sopran, Alt, Tenor, Bariton), Oboe, Englischhorn, Fagott, Dudelsack'
    },
    {
        key: 'flute', name: 'Flöte', program: 73, programs: programRange(72, 79),
        examples: 'Querflöte, Blockflöte, Piccolo, Panflöte, Okarina, Pfeifen'
    },
    {
        key: 'synth', name: 'Synth', program: 80, programs: [55, ...programRange(80, 103), ...programRange(112, 127)],
        examples: 'Synthesizer (Melodie, Flächen), Klangeffekte, Orchesterschlag, Steel Drums, Geräusche'
    },
    {key: 'drums', name: 'Schlagzeug', program: null, programs: [], examples: 'Schlagzeug, Percussion'},
];

/** Tiefste leere Saite in der üblichen Lage (MIDI): Gitarre E2, Bass E1. */
const LOW_STRING = {guitar: 40, bass: 28};

/** So weit (Halbtöne) darf die tiefe Saite von der üblichen Lage abweichen, ohne als falsche Oktave zu gelten (Quinte). */
const OCTAVE_TOLERANCE = 7;

/**
 * Instrument nach Schlüssel.
 * @param {string} key Schlüssel (Instrument.key)
 * @returns {Instrument}
 */
export function instrumentByKey(key) {
    return INSTRUMENTS.find(i => i.key === key);
}

/**
 * Instrument einer Spur nach den Regeln in docs/Instrumente.md: Schlagzeug am Notensystem, Bass an Saitenzahl und Lage
 * (4 oder 5 Saiten, tiefe Saite unter E2, gleich welches Programm), sonst nach dem MIDI-Programm.
 * @param {Track} track Spur
 * @returns {Instrument}
 */
export function instrumentOf(track) {
    const staff = track.staves[0];
    if (staff?.isPercussion) return instrumentByKey('drums');
    if (staff && hasStrings(staff) && [4, 5].includes(staff.tuning.length) && Math.min(...staff.tuning) < LOW_STRING.guitar) {
        return instrumentByKey('bass');
    }
    return INSTRUMENTS.find(i => i.programs.includes(track.playbackInfo.program)) ?? instrumentByKey('synth');
}

/**
 * Notenlage jeder Spur (displayTranspositionPitch, in alphaTex \displaytranspose, bei Guitar Pro "Oktave"): wie Gitarre
 * eine Oktave höher als klingend, gleich welches Instrument, denn jede Spur ist Gitarren-Tab mit dem Tonraum des
 * Griffbretts.
 */
export const TAB_NOTATION = -12;

/**
 * Notenlage, die ein Notensystem haben soll: TAB_NOTATION mit Saiten, sonst wie klingend.
 * @param {Staff} staff Notensystem
 * @returns {number}
 */
export function notationPitch(staff) {
    return hasStrings(staff) ? TAB_NOTATION : 0;
}

/**
 * Setzt das Instrument einer Spur: Klang (setTrackProgram()) und Notenlage aller Notensysteme (notationPitch()). Beim
 * Schlagzeug ändert sich nichts.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Track} track Spur, wird geändert
 * @param {Instrument} instrument Instrument
 * @returns {void}
 */
export function setInstrument(alphaTab, track, instrument) {
    if (instrument.program === null) return;
    setTrackProgram(alphaTab, track, instrument.program);
    for (const staff of track.staves) if (!staff.isPercussion) staff.displayTranspositionPitch = notationPitch(staff);
}

/** Bünde über der hohen leeren Saite, bis zu denen toGuitarTab() die Töne legt. */
const TAB_RANGE_FRETS = 12;

/**
 * Macht aus einem Notensystem ohne Saiten (Gesang, Orgel) Gitarren-Tab in Standard-Tuning: Der Satz wandert um ganze
 * Oktaven ins Griffbrett (bis TAB_RANGE_FRETS), dann werden die Töne verteilt wie beim Transponieren (stringedStaff()).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Staff} staff Notensystem ohne Saiten, wird geändert
 * @returns {{shift: number, octaves: number, skipped: number}} Verschiebung des Satzes in Halbtönen, einzeln oktavierte
 *   und nicht zu greifende Töne
 */
export function toGuitarTab(alphaTab, staff) {
    /** @type {Array<{note: Note, pitch: number}>} */
    const notes = [];
    for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) for (const note of beat.notes) {
        notes.push({note, pitch: note.realValueWithoutHarmonic});
    }
    const standard = alphaTab.model.Tuning.getDefaultTuningFor(6);
    staff.stringTuning = new alphaTab.model.Tuning(standard.name, [...standard.tunings], true);
    staff.capo = 0;
    staff.showTablature = true;
    staff.displayTranspositionPitch = TAB_NOTATION;
    const low = Math.min(...staff.tuning);
    const high = Math.max(...staff.tuning) + TAB_RANGE_FRETS;
    const outside = shift => notes.filter(({pitch}) => pitch + shift < low || pitch + shift > high).length;
    const shift = [0, 12, -12, 24, -24, 36, -36].reduce((best, s) => outside(s) < outside(best) ? s : best);
    // Vorläufig alles auf die tiefe Saite (Bund auch außerhalb des Griffbretts); stringedStaff() verteilt neu.
    for (const {note, pitch} of notes) {
        note.string = 1;
        note.fret = pitch + shift - openString(staff, 1);
    }

    /** @type {TransposeResult} */
    const result = {notes: 0, octaves: 0, skipped: 0, chords: 0};
    stringedStaff(staff, 0, result);
    return {shift, octaves: result.octaves, skipped: result.skipped};
}

/**
 * Bringt das Tuning eines Notensystems in die übliche Lage (Gitarre um E2, Bass um E1), wenn die tiefe Saite mehr als
 * eine Quinte daneben liegt: um ganze Oktaven; die Bünde bleiben, der Klang wandert um die Oktaven. Das ist der
 * Oktav-Trick aus Guitar Pro (Tuning E3 … mit "gleicher Oktave" statt E2 … eine Oktave höher notiert). Nur für
 * Gitarren (6 Saiten) und den Bass.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Staff} staff Notensystem, wird geändert
 * @param {Instrument} instrument Instrument der Spur (instrumentOf())
 * @returns {number} Verschiebung in Halbtönen (Vielfaches von 12), 0 ohne Änderung
 */
export function normalizeTuningOctave(alphaTab, staff, instrument) {
    if (!hasStrings(staff)) return 0;
    const low = instrument.key === 'bass' ? LOW_STRING.bass : staff.tuning.length === 6 ? LOW_STRING.guitar : null;
    if (low === null) return 0;
    const lowest = Math.min(...staff.tuning);
    let shift = 0;
    while (lowest + shift - low > OCTAVE_TOLERANCE) shift -= 12;
    while (low - (lowest + shift) > OCTAVE_TOLERANCE) shift += 12;
    if (!shift) return 0;
    /** @type {number[]} */
    const tuning = staff.tuning.map(p => p + shift);
    staff.stringTuning = new alphaTab.model.Tuning(alphaTab.model.Tuning.findTuning(tuning)?.name ?? '', tuning, false);
    return shift;
}

/**
 * Transponiert alle Noten, Tabs, Akkorde und Vorzeichen eines Songs.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten, werden geändert
 * @param {number} semitones Halbtöne nach oben (negativ nach unten)
 * @param {import('./chords.js').ChordCatalog} chordCatalog Akkord-Katalog (Griffe für die neuen Akkordnamen)
 * @returns {TransposeResult}
 */
export function transposeScore(alphaTab, score, semitones, chordCatalog) {
    /** @type {TransposeResult} */
    const result = {notes: 0, octaves: 0, skipped: 0, chords: 0};
    if (!semitones) return result;
    const known = {...chordCatalog};
    for (const track of score.tracks) for (const staff of track.staves) {
        if (staff.isPercussion) continue;
        for (const bar of staff.bars) bar.keySignature = transposeKeySignature(bar.keySignature, semitones);
        if (hasStrings(staff)) stringedStaff(staff, semitones, result);
        else pitchedStaff(staff, semitones, result);
        const ungripped = [];
        result.chords += renameChords(staff, semitones, ungripped);
        for (const name of ungripped) {
            const grip = findGrips(name, {limit: 1})[0]?.grip;
            if (grip && !known[chordKey(name)]) known[chordKey(name)] = [grip];
        }
    }
    // Griffbilder: für die neuen Namen der Griff aus dem Katalog, sonst der verschobene eigene (renameChords()), sonst
    // ein berechneter Griff (findGrips()).
    normalizeChords(alphaTab, score, known);
    return result;
}

/**
 * Notensystem ohne Saiten (Gesang, Klavier): Oktave und Ton verschieben.
 * @param {Staff} staff Notensystem
 * @param {number} semitones Halbtöne
 * @param {TransposeResult} result wird fortgeschrieben
 * @returns {void}
 */
function pitchedStaff(staff, semitones, result) {
    for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) for (const note of beat.notes) {
        const total = note.octave * 12 + note.tone + semitones;
        note.octave = Math.floor(total / 12);
        note.tone = ((total % 12) + 12) % 12;
        result.notes++;
    }
}

/**
 * Eine Verteilung der Töne eines Schlags auf Saiten.
 * @typedef {Object} Placement
 * @property {Array<{note: Note, string: number, fret: number, octave: number}>} notes Zuordnung je Ton (octave: um wie
 *   viele Oktaven der Ton verschoben ist, weil er sonst nicht zu greifen wäre)
 * @property {number} cost Kosten ohne Lagenwechsel
 * @property {?number} position mittlerer Bund der gegriffenen Töne, null, wenn nur leere Saiten klingen
 */

/**
 * Notensystem mit Saiten: Töne um die Halbtöne verschieben und neu greifen.
 * @param {Staff} staff Notensystem
 * @param {number} semitones Halbtöne
 * @param {TransposeResult} result wird fortgeschrieben
 * @returns {void}
 */
function stringedStaff(staff, semitones, result) {
    const voices = Math.max(0, ...staff.bars.map(bar => bar.voices.length));
    // Saiten, die in früher bearbeiteten Stimmen zur gleichen Zeit klingen (Takt → [Anfang, Ende, Saite]); eine zweite
    // Stimme (Bass) soll nicht auf die Saite der ersten (Melodie) greifen.

    /** @type {Map<number, Array<[number, number, number]>>} */
    const sounding = new Map();
    for (let v = 0; v < voices; v++) {
        let position = null;
        staff.bars.forEach((bar, b) => {
            const beats = bar.voices[v]?.beats ?? [];
            for (const beat of beats) {
                if (!beat.notes.length) continue;
                const start = beat.playbackStart;
                const end = start + beat.playbackDuration;
                const blocked = new Set((sounding.get(b) ?? [])
                    .filter(([s, e]) => s < end && start < e).map(([, , string]) => string));
                const chosen = chooseBeat(staff, beat, semitones, blocked, position, result);
                for (const {note, string, fret} of chosen.notes) {
                    note.string = string;
                    note.fret = fret;
                    const list = sounding.get(b) ?? [];
                    list.push([start, end, string]);
                    sounding.set(b, list);
                }
                if (chosen.position !== null) position = chosen.position;
            }
        });
    }
}

/**
 * Wählt die Verteilung der Töne eines Schlags auf die Saiten (siehe Kopf der Datei).
 * @param {Staff} staff Notensystem
 * @param {Beat} beat Schlag
 * @param {number} semitones Halbtöne
 * @param {Set<number>} blocked Saiten, die nicht frei sind (andere Stimme, gleiche Zeit)
 * @param {?number} previous Lage des Schlags davor
 * @param {TransposeResult} result wird fortgeschrieben
 * @param {number} [level] Stufe des Versuchs: 0 nur der genaue Ton; 1 auch eine Oktave höher oder tiefer; 2 zusätzlich
 *   ohne Rücksicht auf die Saiten der anderen Stimme und der Bindungen; danach bleiben die Noten, wie sie sind
 * @returns {Placement}
 */
function chooseBeat(staff, beat, semitones, blocked, previous, result, level = 0) {
    /** @type {Placement['notes']} */
    const fixed = [];

    /** @type {Note[]} */
    const free = [];
    const used = new Set(blocked);
    let skipped = 0;
    for (const note of beat.notes) {
        if (note.isTieDestination && note.tieOrigin) {
            // Der Ton klingt weiter: dieselbe Saite und derselbe Bund wie die Ausgangsnote (schon verschoben).
            fixed.push({note, string: note.tieOrigin.string, fret: note.tieOrigin.fret, octave: 0});
            used.add(note.tieOrigin.string);
        } else if (note.harmonicType) {
            // Flageoletts hängen am Bund, nicht an der Tonhöhe: unverändert lassen.
            fixed.push({note, string: note.string, fret: note.fret, octave: 0});
            used.add(note.string);
            skipped++;
        } else {
            free.push(note);
        }
    }
    // Hohe Töne zuerst: Sie haben die wenigsten Möglichkeiten.
    free.sort((a, b) => pitchOf(staff, b) - pitchOf(staff, a));

    /** @type {?Placement} */
    let best = null;
    let bestCost = Infinity;
    const options = free.map(note => optionsFor(staff, note, semitones, level > 0));
    const pick = [];
    const search = (i, taken) => {
        if (i === free.length) {
            const placement = evaluate(staff, free, pick, fixed);
            const jump = placement.position !== null && previous !== null ? Math.abs(placement.position - previous) : 0;
            const cost = placement.cost + jump * POSITION_JUMP;
            if (cost < bestCost) {
                bestCost = cost;
                best = placement;
            }
            return;
        }
        for (const option of options[i]) {
            if (taken.has(option.string)) continue;
            pick[i] = option;
            taken.add(option.string);
            search(i + 1, taken);
            taken.delete(option.string);
        }
    };
    search(0, new Set(level > 1 ? [] : used));
    if (!best) {
        // Keine freie Saite für alle Töne (andere Stimme oder Bindung belegt sie): ohne Rücksicht darauf noch einmal;
        // geht auch das nicht, bleiben die Noten, wie sie sind.
        if (level < 2) return chooseBeat(staff, beat, semitones, level < 1 ? blocked : new Set(), previous, result, level + 1);
        result.skipped += free.length;
        return {
            notes: [...free.map(note => ({note, string: note.string, fret: note.fret, octave: 0})), ...fixed], cost: 0,
            position: null
        };
    }
    const placement = /** @type {Placement} */ (best);
    placement.notes.push(...fixed);
    result.notes += free.length;
    result.skipped += skipped;
    // Noten, die nur eine Oktave daneben auf das Griffbrett passten (optionsFor()).
    result.octaves += placement.notes.filter(n => n.octave).length;
    return placement;
}

/**
 * Tonhöhe einer Note (MIDI) auf ihrer Saite mit Capo.
 * @param {Staff} staff Notensystem
 * @param {Note} note Note
 * @returns {number}
 */
function pitchOf(staff, note) {
    return openString(staff, note.string) + staff.capo + note.fret;
}

/**
 * Mögliche Saiten und Bünde für den neuen Ton einer Note, die tiefsten Bünde zuerst. Mit oktaviert auch der Ton eine
 * Oktave höher bzw. tiefer, und ist der Ton selbst nicht zu greifen (tiefer als die tiefste Saite), nur diese.
 * @param {Staff} staff Notensystem
 * @param {Note} note Note
 * @param {number} semitones Halbtöne
 * @param {boolean} octaves auch andere Oktaven zulassen
 * @returns {Array<{string: number, fret: number, octave: number}>}
 */
function optionsFor(staff, note, semitones, octaves) {
    const target = pitchOf(staff, note) + semitones;
    const find = (pitch, octave) => {
        const found = [];
        for (let string = 1; string <= staff.tuning.length; string++) {
            const fret = pitch - openString(staff, string) - staff.capo;
            if (fret >= 0 && fret <= MAX_FRET) found.push({string, fret, octave});
        }
        return found;
    };
    let found = find(target, 0);
    if (octaves || !found.length) {
        for (const octave of [1, -1, 2, -2, 3, -3]) {
            const more = find(target + 12 * octave, octave);
            // Nur die nächste Oktave dazu, solange der genaue Ton passt; sonst die erste, die passt.
            if (more.length && (octaves && Math.abs(octave) === 1 || !found.length)) {
                found = found.concat(more);
                if (!octaves) break;
            }
        }
    }
    return found.sort((a, b) => a.fret - b.fret);
}

/**
 * Bewertet eine Verteilung (Kosten ohne Lagenwechsel).
 * @param {Staff} staff Notensystem
 * @param {Note[]} notes Töne
 * @param {Array<{string: number, fret: number, octave: number}>} pick gewählte Saite und Bund je Ton
 * @param {Placement['notes']} fixed feste Töne (Bindungen, Flageoletts)
 * @returns {Placement}
 */
function evaluate(staff, notes, pick, fixed) {
    const all = notes.map((note, i) => ({note, string: pick[i].string, fret: pick[i].fret, octave: pick[i].octave}));
    const frets = [...all, ...fixed].map(n => n.fret);
    const fretted = frets.filter(f => f > 0);
    let cost = 0;
    if (fretted.length > 1) {
        const span = Math.max(...fretted) - Math.min(...fretted);
        if (span > HAND_SPAN) cost += (span - HAND_SPAN) * SPAN_PENALTY;
    }
    for (const f of fretted) cost += Math.max(0, f - 7) * HIGH_FRET;
    cost -= OPEN_BONUS * frets.filter(f => f === 0).length;
    const position = fretted.length ? fretted.reduce((a, b) => a + b, 0) / fretted.length : null;
    if (position !== null) cost += position * POSITION_HEIGHT;
    for (const n of all) cost += Math.abs(n.string - n.note.string) * STRING_MOVE + Math.abs(n.octave) * OCTAVE_PENALTY;
    return {notes: all, cost, position};
}

/**
 * Benennt die Akkorde eines Notensystems um (Griffnamen wandern um die Halbtöne, der Capo bleibt). Der Griff der
 * alten Akkorde gilt nur noch, wenn er sich verschieben lässt (Barré ohne leere Saiten); sonst wählt
 * normalizeChords() den des Katalogs.
 * @param {Staff} staff Notensystem
 * @param {number} semitones Halbtöne
 * @param {string[]} ungripped bekommt die neuen Namen ohne eigenen Griff
 * @returns {number} Zahl der umbenannten Akkorde
 */
function renameChords(staff, semitones, ungripped) {
    if (!staff.chords?.size) return 0;
    const old = staff.chords;

    /** @type {Map<string, string>} */
    const names = new Map();
    staff.chords = new Map();
    for (const [id, chord] of old) {
        const name = transposeChordName(chord.name, semitones);
        names.set(id, name);
        chord.name = name;
        chord.strings = shiftedGrip(chord, semitones);
        if (!chord.strings.length) ungripped.push(name);
        staff.addChord(name, chord);
    }
    for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
        if (beat.chordId && names.has(beat.chordId)) beat.chordId = /** @type {string} */ (names.get(beat.chordId));
    }
    return old.size;
}

/**
 * Verschiebt den Griff eines Akkords um die Halbtöne, wenn er beweglich ist: keine leere Saite, alle Bünde danach
 * im Bereich 1 bis MAX_FRET.
 * @param {import('../../../types/alphatab').model.Chord} chord Akkord
 * @param {number} semitones Halbtöne
 * @returns {number[]} neue Bünde (alphaTab-Reihenfolge), leer, wenn der Griff nicht beweglich ist
 */
function shiftedGrip(chord, semitones) {
    if (!chord.strings.length) return [];
    const frets = parseGrip(gripOf(chord));
    const played = frets.filter(f => f >= 0);
    if (!played.length || played.includes(0)) return [];
    const moved = frets.map(f => f < 0 ? -1 : f + semitones);
    if (moved.some(f => f >= 0 && (f < 1 || f > MAX_FRET))) return [];
    return [...moved].reverse();
}
