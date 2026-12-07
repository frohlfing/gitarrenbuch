/**
 * Inhalt der Ansicht "Text & Akkorde" (ohne HTML; das zeichnet ui/textview.js): der Songtext in Zeilen, die Akkorde
 * genau über ihrer Silbe, gegliedert nach Abschnitten, darüber die Griffbilder. Alles wird aus den Noten erzeugt: der
 * Text aus der Gesangsspur (lyricsTrack() in notation.js), die Akkorde aus allen Spuren zusammengetragen, bei
 * verschiedenen Akkorden an einer Stelle aus der ersten Begleitspur (mergeChords() in notation.js, dieselbe Regel wie
 * über den Noten), in Abspielreihenfolge mit Wiederholungen.
 *
 * Jeder Takt des Songs kommt vor, wie in den handgebauten Leadsheets: In Abschnitten mit Text steht über der ersten
 * Silbe eines Takts ein Taktstrich "|" (mit Akkord, wenn dort einer angeschlagen wird; nicht im Auftakt, dessen
 * Silben wie auf dem Notenblatt vor dem ersten Taktstrich stehen: "Hap-py |Birth-day"), Takte ohne Silbe hängen als
 * "|Am |Asus2" an der Zeile. Abschnitte ganz ohne Text (Intro, Solo) stehen als Taktzeile "| G | % | C |" da, ein
 * Auftakt darin ebenfalls ohne Taktstrich.
 * Zeilenumbrüche stehen als "\n" am Ende der letzten Silbe einer Zeile in den Noten (LYRICS_BREAK in notation.js,
 * gesetzt im Reiter "Liedtext"); hat eine Strophe keine, ergeben sie sich aus Satzzeichen, Pausen und Abschnitten.
 * Ein doppelter ("\n\n", LYRICS_TAIL) beendet einen Nachlauf: eine Zeile, die erst im nächsten Abschnitt endet und
 * trotzdem zum Abschnitt davor gehört.
 */

import {chordsTrack, endsLyricsLine, endsSectionTail, lyricsTrack, mergeChords, playOrder} from './notation.js';
import {gripOf} from './chords.js';

/** @typedef {import('../../../types/alphatab').model.Score} Score */
/** @typedef {import('../../../types/alphatab').model.MasterBar} MasterBar */

/**
 * Silbe mit absoluter Zeit in Abspielreihenfolge. br: Die Silbe beendet eine Zeile (gespeicherter Zeilenumbruch);
 * fehlt, wenn ihre Strophe keine gespeicherten Umbrüche hat (dann bricht splitPhrases() selbst um). tail: Sie beendet
 * einen Nachlauf (LYRICS_TAIL in notation.js).
 * @typedef {{t: number, end: number, text: string, br?: boolean, tail?: boolean}} Syllable
 */

/**
 * Abschnitt (Marker an einem Takt) mit absoluter Zeit.
 * @typedef {{t: number, name: string}} SectionMark
 */

/**
 * Teil einer Textzeile: eine Silbe mit den Akkorden, die auf ihr (oder kurz davor) angeschlagen werden, oder ein Takt
 * ohne eigene Silbe (text leer).
 * @typedef {{t: number, text: string, bar: boolean, chords: string[]}} LinePart t Zeit in Ticks (Abspielreihenfolge),
 *   bar: Hier steht ein Taktstrich (Beginn eines Takts, nicht des Auftakts)
 */

/**
 * Takt einer Taktzeile mit seinen Akkorden (leer: kein neuer Akkord, angezeigt als leerer Taktstrich), at: Zeitpunkt
 * jedes Akkords in Ticks ab Taktanfang, beats: Schläge des Takts (Zähler der Taktart), length: Länge in Ticks,
 * anacrusis: der Auftakt (ohne Taktstrich angezeigt).
 * @typedef {{t: number, chords: string[], at: number[], beats: number, length: number, anacrusis: boolean}} BarCell
 */

/**
 * Zeile der Ansicht: Text mit Akkorden und Taktstrichen (parts) oder eine Taktzeile in einem Abschnitt ohne Text
 * (bars); closed: Die Zeile endet mit dem Ende eines Takts (die nächste beginnt mit einem neuen Takt). hint: Die
 * Zeile ist ein Hinweis an Stelle ausgelassener Takte (nur auf dem Leadsheet, applyCuts() in js/ui/sheetview.js).
 * @typedef {{t: number, parts?: LinePart[], bars?: BarCell[], closed?: boolean, hint?: string}} TextLine
 */

/**
 * Ein Abschnitt der Ansicht; start/end: Zeitbereich in Ticks (Abspielreihenfolge, Ende ausschließlich), mit einem
 * Auftakt davor.
 * @typedef {{name: string, lines: TextLine[], start: number, end: number}} TextSection
 */

/**
 * Inhalt der Ansicht.
 * @typedef {Object} TextModel
 * @property {TextSection[]} sections Abschnitte in
 *   Abspielreihenfolge (name leer vor dem ersten Marker); start/end: Zeitbereich in Ticks (Abspielreihenfolge, Ende
 *   ausschließlich), mit einem Auftakt davor
 * @property {{name: string, grip: string}[]} chords Griffbilder der Akkorde in der Reihenfolge des ersten Anschlags
 * @property {{t: number, name: string}[]} chordTimes alle Akkordwechsel in Abspielreihenfolge (t in Ticks wie das
 *   MIDI), z. B. für die Anzeige des aktuellen Akkords
 * @property {string} lyricsTrack Name der Spur, aus der der Text kommt (leer ohne Text)
 * @property {string} chordsTrack Name der ersten Begleitspur, die bei verschiedenen Akkorden gewinnt (leer ohne
 *   Akkorde)
 */

/** Ticks einer halben Note: Eine Pause von zwei halben Noten beendet eine Zeile immer. */
const HALF_NOTE_TICKS = 1920;

/** Ab so vielen Zeichen beendet schon eine kürzere Pause (eine Viertel) eine Zeile. */
const LINE_SOFT_CHARS = 30;

/** Mindestzahl Silben einer Zeile, bevor sie an einem Satzzeichen endet. */
const LINE_MIN_SYLLABLES = 3;

/** Mindestzahl Silben einer Zeile, bevor sie an einem Komma endet. */
const LINE_COMMA_SYLLABLES = 6;

/** Takte je Taktzeile ohne Angabe der Takte pro Zeile (buildTextModel()); längere Folgen werden umbrochen. */
const BARS_PER_LINE = 8;

/**
 * Takte in Abspielreihenfolge (playOrder() in notation.js: Wiederholungen und Volta-Klammern, Sprünge wie D.S.
 * al Coda nicht) mit ihrer Zeit: t Beginn, end Ende in Ticks, gezählt ab dem Anfang des
 * Songs in Abspielreihenfolge (wie TextLine.t und die Zeitbereiche der Abschnitte).
 * @param {Score} score Noten
 * @returns {{mb: MasterBar, pass: number, t: number, end: number}[]}
 */
export function playTimeline(score) {
    let time = 0;
    return playOrder(score).map(({bar, pass}) => {
        const mb = score.masterBars[bar];
        const t = time;
        time += mb.calculateDuration();
        return {mb, pass, t, end: time};
    });
}

/**
 * Strophe, deren Silbe ein Schlag im jeweiligen Durchgang singt: Strophe 2 beim zweiten Mal usw.; hat der Schlag nur
 * eine Strophe, gilt sie in jedem Durchgang.
 * @param {string[]} lyrics Silben des Schlags je Strophe
 * @param {number} pass Durchgang
 * @returns {number} Index der Strophe, -1, wenn keine Silbe
 */
export function verseFor(lyrics, pass) {
    if (lyrics[pass - 1]?.trim()) return pass - 1;
    return !lyrics.slice(1).some(s => s?.trim()) && lyrics[0]?.trim() ? 0 : -1;
}

/**
 * Strophen einer Spur mit gespeicherten Zeilenumbrüchen (endsLyricsLine()).
 * @param {?import('../../../types/alphatab').model.Track} track Spur mit dem Text
 * @returns {Set<number>} Indizes der Strophen
 */
function versesWithBreaks(track) {
    const verses = new Set();
    for (const staff of track?.staves ?? []) for (const bar of staff.bars) for (const voice of bar.voices) {
        for (const beat of voice.beats) beat.lyrics?.forEach((s, i) => {
            if (endsLyricsLine(s)) verses.add(i);
        });
    }
    return verses;
}

/**
 * Silbe für die Zeilen: ohne Leerzeichen und Umbruch drumherum, mit br, wenn ihre Strophe gespeicherte Umbrüche hat.
 * @param {number} t Beginn in Ticks
 * @param {number} end Ende in Ticks
 * @param {string} raw Silbe aus beat.lyrics
 * @param {boolean} explicit ob die Strophe gespeicherte Umbrüche hat
 * @returns {Syllable}
 */
function syllable(t, end, raw, explicit) {
    return explicit ? {t, end, text: raw.trim(), br: endsLyricsLine(raw), tail: endsSectionTail(raw)}
        : {t, end, text: raw.trim()};
}

/**
 * Teilt Silben in Zeilen: nach einer Silbe mit gespeichertem Umbruch (br) und bei Abschnittswechsel; in Strophen ohne
 * gespeicherte Umbrüche auch bei längerer Pause oder Satzzeichen, dann nie mitten im Wort. Ein Auftakt gehört schon
 * zum neuen Abschnitt: mit gespeicherten Umbrüchen eine Zeile, die vor ihm beginnt und ohne Umbruch in ihm weitergeht
 * (setLyricsText() in notation.js setzt ans Ende jedes Abschnitts einen), sonst eine, die erst im Takt davor beginnt.
 * Ausnahme ist der Nachlauf: Endet eine solche Zeile mit LYRICS_TAIL (tail), bleibt sie beim alten Abschnitt.
 * @param {Syllable[]} syllables Silben, nach Zeit sortiert
 * @param {SectionMark[]} sections Abschnitte, nach Zeit sortiert
 * @param {function(number): {t: number, end: number}} barAt Takt, in dem ein Tick liegt
 * @returns {{syl: Syllable[], section: ?SectionMark}[]} Zeilen; section nur bei einem Auftakt gesetzt
 */
function splitPhrases(syllables, sections, barAt) {
    /** @type {{syl: Syllable[], section: ?SectionMark}[]} */
    const phrases = [];
    let current = null;
    for (const [i, s] of syllables.entries()) {
        const prev = current?.syl.at(-1);
        // Liegen mehrere Abschnitte dazwischen (z. B. ein Zwischenspiel ohne Text), zählt der letzte.
        const between = prev ? sections.filter(x => x.t > prev.t && x.t <= s.t) : [];
        const sectionBetween = between.at(-1) ?? null;
        const explicit = prev?.br !== undefined;
        // Nachlauf: Die Zeile geht ohne Umbruch über die Grenze und endet mit LYRICS_TAIL im Abschnitt dahinter (nicht
        // erst nach einer weiteren Grenze: Bis dorthin kann sie noch ein Auftakt sein, z. B. "Wa-ha- | hau. | Am").
        const end = explicit ? syllables.slice(i).find(x => x.br) : undefined;
        const tail = explicit && !!sectionBetween && between.length === 1 && !prev.br && !!end?.tail
            && !sections.some(x => x.t > sectionBetween.t && x.t <= end.t);
        const pickup = !tail && !!sectionBetween && current !== null
            && (explicit ? between.length === 1 : current.syl[0].t >= barAt(sectionBetween.t - 1).t);
        const split = !!sectionBetween && !pickup && !tail;
        const chars = current ? current.syl.reduce((n, x) => n + x.text.length + 1, 0) : 0;
        const gap = prev ? s.t - prev.end : 0;
        const lineEnd = !current || split || (explicit ? prev.br : gap >= HALF_NOTE_TICKS * 2
            || (chars >= LINE_SOFT_CHARS && gap >= HALF_NOTE_TICKS / 2)
            || (/[.!?;:]$/.test(prev.text) && current.syl.length >= LINE_MIN_SYLLABLES)
            || (/,$/.test(prev.text) && current.syl.length >= LINE_COMMA_SYLLABLES));
        const midWord = !explicit && prev?.text.endsWith('-') && !split;
        if (!current || (lineEnd && !midWord)) {
            current = {syl: [], section: null};
            phrases.push(current);
        } else if (sectionBetween && pickup) {
            // Die Zeile hat als Auftakt begonnen und geht im neuen Abschnitt weiter: Sie gehört zu ihm.
            current.section = sectionBetween;
        }
        current.syl.push(s);
    }
    return phrases;
}

/**
 * Liedtext einer Spur zum Bearbeiten (Reiter "Liedtext"): die erste Strophe in der Reihenfolge der Noten (ohne
 * Wiederholungen), Silben eines Worts mit Bindestrich ("Frank-" "furt" → "Frank-furt"). Die Zeilen sind umbrochen wie
 * in der Ansicht "Text & Akkorde" (splitPhrases()). Vor jedem Abschnitt steht sein Name in einer eigenen Zeile, z. B.
 * "[Verse]", auch vor Abschnitten ohne Text (Intro, Solo), davor eine Leerzeile. Diese Zeilen teilen den Text beim
 * Verteilen auf die Schläge in Abschnitte (setLyricsText() in notation.js).
 * @param {Score} score Noten
 * @param {import('../../../types/alphatab').model.Track} track Spur mit dem Text
 * @returns {string} Text mit Zeilenumbrüchen
 */
export function lyricsLines(score, track) {
    return layoutLyrics(score, track).lines.join('\n');
}

/**
 * Abschnitte für den Liedtext, in der Reihenfolge der Abschnittszeilen von lyricsLines(): Name, Anfang des Abschnitts
 * (start) und Anfang seines Texts (t), das ist start oder, wenn seine erste Zeile schon im Takt davor beginnt, der
 * Anfang dieser Zeile; endet der Text des Abschnitts davor erst in ihm (Nachlauf), das Ende dieses Texts.
 * @param {Score} score Noten
 * @param {import('../../../types/alphatab').model.Track} track Spur mit dem Text
 * @returns {{t: number, start: number, name: string}[]} Zeiten in Ticks (Reihenfolge der Noten, ohne Wiederholungen)
 */
export function lyricsSectionStarts(score, track) {
    return layoutLyrics(score, track).starts;
}

/**
 * Zeilen des Liedtexts und Anfänge der Abschnitte (siehe lyricsLines() und lyricsSectionStarts()).
 * @param {Score} score Noten
 * @param {import('../../../types/alphatab').model.Track} track Spur mit dem Text
 * @returns {{lines: string[], starts: {t: number, start: number, name: string}[]}}
 */
function layoutLyrics(score, track) {
    /** @type {Syllable[]} */
    const syllables = [];

    /** @type {SectionMark[]} */
    const sections = [];

    /** @type {{t: number, end: number}[]} */
    const bars = [];
    const explicit = versesWithBreaks(track).has(0);
    // Zeit wie masterBar.start (Reihenfolge der Noten), wie setLyricsText() sie für die Abschnitte nimmt.
    for (const mb of score.masterBars) {
        const time = mb.start;
        bars.push({t: time, end: time + mb.calculateDuration()});
        if (mb.section) {
            sections.push({t: time, name: (mb.section.text || mb.section.marker || '').replace(/^\[|]$/g, '')});
        }
        for (const beat of track.staves[0].bars[mb.index]?.voices[0]?.beats ?? []) {
            const raw = beat.lyrics?.[0] ?? '';
            const t = time + beat.playbackStart;
            if (raw.trim()) syllables.push(syllable(t, t + beat.playbackDuration, raw, explicit));
        }
    }
    const barAt = t => bars.find(b => b.t <= t && t < b.end) ?? bars[bars.length - 1];
    const sectionAt = t => sections.filter(s => s.t <= t).at(-1) ?? null;

    /** @type {string[]} */
    const lines = [];
    const starts = sections.map(s => ({t: s.t, start: s.t, name: s.name}));
    let next = 0;

    /**
     * Schreibt die Namen aller Abschnitte bis zu einer Zeit, je mit einer Leerzeile davor (außer ganz oben).
     * @param {number} t Zeit in Ticks
     * @returns {void}
     */
    const headers = t => {
        for (; next < sections.length && sections[next].t <= t; next++) {
            if (lines.length) lines.push('');
            lines.push(`[${sections[next].name}]`);
        }
    };
    for (const p of splitPhrases(syllables, sections, barAt)) {
        // Ein Auftakt gehört schon zum nächsten Abschnitt: dessen Name steht über ihm, und dort beginnt der Abschnitt.
        const section = p.section ?? sectionAt(p.syl[0].t);
        if (section) {
            headers(section.t);
            const index = sections.indexOf(section);
            starts[index].t = Math.min(starts[index].t, p.syl[0].t);
        }
        // Ein Nachlauf endet im nächsten Abschnitt: Dessen Text beginnt erst dahinter.
        const last = p.syl.at(-1);
        const reached = sectionAt(last.t);
        if (reached && reached !== section) {
            const index = sections.indexOf(reached);
            starts[index].t = Math.max(starts[index].t, last.end);
        }
        // Mehrere Wörter auf einem Schlag stehen mit "_" verbunden da ("mir_zu."), siehe splitSyllables().
        lines.push(p.syl.reduce((line, s) => line + (line && !line.endsWith('-') ? ' ' : '') + s.text.replace(/\s+/g, '_'),
            ''));
    }
    headers(Infinity);
    return {lines, starts};
}

/**
 * Erzeugt den Inhalt der Ansicht aus den Noten.
 * @param {Score} score Noten
 * @param {number} [barsPerRow] Takte je Taktzeile (Abschnitte ohne Text; Zeilen mit Text brechen an der Silbe um) wie
 *   in den Noten (Sheet.barsPerRow, ein Auftakt zählt nicht mit, siehe rowBreaks() in notation.js): Akkordfolgen
 *   wiederholen sich meist in dieser Länge und stehen so untereinander; 0: BARS_PER_LINE
 * @returns {TextModel}
 */
export function buildTextModel(score, barsPerRow = 0) {
    const perLine = barsPerRow > 0 ? barsPerRow : BARS_PER_LINE;
    const textTrack = lyricsTrack(score);
    const chordTrack = chordsTrack(score);

    /** @type {Map<number, import('./notation.js').MergedChord[]>} Akkorde je Takt (Index des Mastertakts) */
    const barChords = new Map();
    for (const merged of mergeChords(score)) {
        const index = merged.beat.voice.bar.index;
        if (!barChords.has(index)) barChords.set(index, []);
        barChords.get(index).push(merged);
    }

    // 1. Silben, Akkorde, Abschnitte und Takte mit absoluter Zeit in Abspielreihenfolge.

    /** @type {Syllable[]} */
    const syllables = [];

    /** @type {{t: number, name: string}[]} */
    const chords = [];

    /** @type {SectionMark[]} */
    const sections = [];

    /** @type {{t: number, end: number, beats: number, anacrusis: boolean}[]} */
    const bars = [];

    /** @type {Map<string, string>} */
    const grips = new Map();
    const explicit = versesWithBreaks(textTrack);
    const timeline = playTimeline(score);
    for (const {mb, pass, t: time, end} of timeline) {
        bars.push({t: time, end, beats: mb.timeSignatureNumerator, anacrusis: mb.isAnacrusis});
        if (mb.section) sections.push({
            t: time,
            name: (mb.section.text || mb.section.marker || '').replace(/^\[|]$/g, '')
        });
        for (const voice of textTrack?.staves[0].bars[mb.index]?.voices ?? []) for (const beat of voice.beats) {
            const verse = verseFor(beat.lyrics ?? [], pass);
            const t = time + beat.playbackStart;
            if (verse >= 0) syllables.push(syllable(t, t + beat.playbackDuration, beat.lyrics[verse], explicit.has(verse)));
        }
        for (const {tick, chord} of barChords.get(mb.index) ?? []) {
            const t = time + tick - mb.start;
            chords.push({t, name: chord.name});
            if (!grips.has(chord.name)) grips.set(chord.name, chord.strings.some(f => f >= 0) ? gripOf(chord) : '');
        }
    }
    chords.sort((a, b) => a.t - b.t);
    syllables.sort((a, b) => a.t - b.t);

    /** @type {(t: number) => ?SectionMark} */
    const sectionAt = t => sections.filter(s => s.t <= t).at(-1) ?? null;
    const barAt = t => bars.find(b => b.t <= t && t < b.end) ?? bars[bars.length - 1];

    // 2. Zeilen (splitPhrases()), mit demselben Abschnitt wie im Feld "Liedtext" (lyricsLines()): Eine Zeile gehört zum
    // Abschnitt, in dem sie beginnt, außer sie beginnt im Takt davor und läuft in ihn hinein (Auftakt, nicht aber ein
    // Nachlauf).
    const phrases = splitPhrases(syllables, sections, barAt);
    for (const p of phrases) p.section ??= sectionAt(p.syl[0].t);

    // 3. Jeder Takt kommt vor. In Abschnitten mit Text bekommt die erste Silbe des Takts den Taktstrich (im Auftakt
    // keinen: Seine Silben stehen vor dem ersten Taktstrich, sonst säße der Strich mitten in der Phrase); ein Takt ohne
    // eigene Silbe (oder deren erste erst in der zweiten Takthälfte beginnt, ein Auftakt) bekommt einen leeren Teil,
    // der an die laufende Zeile angehängt wird. Abschnitte ganz ohne Text (Intro, Solo) werden zu Taktzeilen.
    const textSections = new Set(phrases.map(p => p.section));

    /** @type {Map<Syllable, {syl: Syllable[], section: ?SectionMark}>} */
    const phraseOf = new Map();
    for (const p of phrases) for (const s of p.syl) phraseOf.set(s, p);

    /**
     * Stelle in einem Takt, an die Akkorde kommen: ein Teil einer Textzeile oder ein Takt einer Taktzeile.
     * leads: leerer Teil eines Takts, in dem eine Zeile beginnt (gehört an deren Anfang).
     * @type {{t: number, section: ?SectionMark, syl?: Syllable, part?: LinePart, bar?: BarCell, leads?: boolean}[]}
     */
    const anchors = [];
    for (const b of bars) {
        // Ein Auftakt ohne eigenen Abschnitt gehört zum folgenden (sonst stünde er als leerer Abschnitt davor).
        const section = b.anacrusis && !sections.some(s => s.t === b.t) ? sectionAt(b.end) : sectionAt(b.t);
        const own = syllables.filter(s => s.t >= b.t && s.t < b.end);
        const list = [];
        if (!textSections.has(section)) {
            list.push({t: b.t, section, bar: {t: b.t, chords: [], at: [], beats: b.beats, length: b.end - b.t,
                anacrusis: b.anacrusis}});
        } else if (!own.length || own[0].t - b.t >= (b.end - b.t) / 2) {
            // Beginnt im Takt eine Zeile (Auftakt), gehört der leere Teil schon zu ihr.
            const leads = own.length > 0 && phraseOf.get(own[0]).syl[0] === own[0];
            list.push({
                t: b.t, section: leads ? phraseOf.get(own[0]).section : section, leads,
                part: {t: b.t, text: '', bar: false, chords: []}
            });
        }
        for (const s of own) list.push({
            t: s.t,
            section: phraseOf.get(s).section,
            syl: s,
            part: {t: s.t, text: s.text, bar: false, chords: []}
        });
        if (list[0].part) list[0].part.bar = !b.anacrusis;
        // Ein Akkord gehört an die nächste Stelle im Takt, wenn bis dahin kein anderer angeschlagen wird (Akkord kurz
        // vor der Silbe), sonst an die Stelle, die gerade klingt.
        for (const c of chords.filter(x => x.t >= b.t && x.t < b.end)) {
            const nextChord = chords.find(x => x.t > c.t);
            const ahead = list.find(a => a.t >= c.t);
            const target = ahead && !(nextChord && nextChord.t <= ahead.t) ? ahead : (list.filter(a => a.t <= c.t).at(-1) ?? list[0]);
            (target.part ?? target.bar).chords.push(c.name);
            target.bar?.at.push(c.t - b.t);
        }
        anchors.push(...list);
    }

    // 4. Zeilen: Eine Textzeile beginnt mit der ersten Silbe einer Phrase; leere Takte davor gehören an das Ende der
    // vorigen Zeile, am Anfang eines Abschnitts an den Anfang der ersten. Taktzeilen fassen perLine Takte, dazu vorn
    // einen Auftakt.

    /** @type {{t: number, section: ?SectionMark, line: TextLine, hasText?: boolean}[]} */
    const items = [];
    let item = null;
    for (const a of anchors) {
        const startsPhrase = a.leads || (a.syl && phraseOf.get(a.syl).syl[0] === a.syl);
        const kind = a.bar ? 'bars' : 'parts';
        if (!item || item.section !== a.section || !item.line[kind] || (startsPhrase && item.hasText)
            || (a.bar && item.line.bars.filter(b => !b.anacrusis).length >= perLine)) {
            item = {t: a.t, section: a.section, line: {t: a.t, [kind]: []}};
            items.push(item);
        }
        if (a.bar) {
            item.line.bars.push(a.bar);
        } else {
            item.line.parts.push(a.part);
            if (a.syl) item.hasText = true;
        }
    }

    // Eine Zeile endet mit einem Takt, wenn die nächste mit einem Takt beginnt (sonst geht der Takt dort weiter).
    items.forEach((it, i) => {
        const next = items[i + 1]?.line;
        it.line.closed = !next || !!next.bars || next.parts[0].bar;
    });
    const out = [];
    for (const item of items) {
        if (!out.length || out.at(-1).ref !== item.section) out.push({
            ref: item.section,
            name: item.section?.name ?? '',
            lines: []
        });
        out.at(-1).lines.push(item.line);
    }
    // Zeitbereich je Abschnitt: von seiner ersten Zeile bis zur ersten des nächsten (ein Auftakt gehört so schon zum
    // neuen Abschnitt, wie in der Ansicht).
    const songEnd = timeline.at(-1)?.end ?? 0;
    return {
        sections: out.map(({name, lines}, i) => ({
            name,
            lines,
            start: lines[0].t,
            end: out[i + 1]?.lines[0].t ?? songEnd
        })),
        chords: [...grips].map(([name, grip]) => ({name, grip})),
        chordTimes: chords,
        lyricsTrack: syllables.length ? textTrack.name : '',
        chordsTrack: chords.length ? chordTrack.name : '',
    };
}
