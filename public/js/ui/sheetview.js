/**
 * Blatt des Leadsheet-Editors: setzt aus Noten und Angaben das Blatt (HTML), passt es auf die Seiten ein, druckt es;
 * dazu die Tab-Stellen, die alphaTab zeichnet. Seite 1 ist die Spielanleitung (Links, Patterns, Griffbilder, Tabs,
 * Hinweise), Seite 2 "Text & Akkorde"; gedruckt wird, was die Vorschau zeigt.
 */

import qrcode from '../../vendor/qrcode/qrcode.mjs';
import {ATTRIBUTION_TEXT, creditHtml, useCreditLogos} from './credit.js';
import {VERSE_GROUPS, isNumbered, normalizeSheet, sectionGroup, tabPieces, tabTrack} from '../lib/sheetmodel.js';
import {GLYPHS, glyph, svgIcon} from './icons.js';
import {
    TECHNIQUES,
    countLabels,
    dampedFingers,
    parseStep,
    patternAccents,
    patternBars,
    patternCounts,
    patternNotation,
    patternTokens,
    pickFingers,
    usesBothBasses
} from '../lib/patterns.js';
import {TRIPLET_FEELS, chordsTrack, compareTuning, deleteBar, keyName, lyricsTrack, mergeChords, parseScore, setRowBreaks, stringedStaves, timeSignatures, trackName, writeScore} from '../lib/notation.js';
import {buildTextModel, playTimeline} from '../lib/textmodel.js';
import {renderTextView} from './textview.js';
import {chordDiagramSvg} from './chorddiagram.js';
import {escapeHtml, formatDate} from '../lib/format.js';
import {loadChordCatalog, uploadUrl, WIP_MARK} from '../lib/api.js';

/** @typedef {import('../lib/patterns.js').Pattern} Pattern */
/** @typedef {import('../lib/patterns.js').DerivedPattern} DerivedPattern */
/** @typedef {import('../lib/sheetmodel.js').SheetTab} SheetTab */
/** @typedef {import('../lib/sheetmodel.js').SheetCut} SheetCut */
/** @typedef {import('../lib/sheetmodel.js').Sheet} Sheet */
/** @typedef {import('../lib/sheetmodel.js').SheetLayout} SheetLayout */
/** @typedef {import('../../../types/alphatab').model.MasterBar} MasterBar */
/** @typedef {import('../../../types/alphatab').model.Track} Track */
/** @typedef {import('../../../types/alphatab').model.Bar} Bar */
/** @typedef {import('../../../types/alphatab').model.Beat} Beat */
/** @typedef {import('../../../types/alphatab').model.Score} Score */
/** @typedef {import('../../../types/alphatab').model.Staff} Staff */
/** @typedef {typeof import('../../../types/alphatab')} AlphaTabModule */
/**
 * Titel, Interpret und Cover für den Kopf des Blatts (cover: URL, leer ohne Cover); slug: der Song, aus dessen Uploads
 * das Bild kommt (Sheet.image, ohne Slug kein Bild); wip: ob der Song Baustelle ist (Zeichen hinter dem Datum);
 * saved: wann die aktuelle Fassung gespeichert wurde (Song.saved, z. B. "2026-10-31 22:42:55"; daraus das Datum in
 * der Fußzeile, ohne Angabe das heutige).
 * @typedef {{title: string, artist?: ?string, cover?: string, slug?: string, wip?: boolean, saved?: string}} SongHead
 */

/**
 * Anzeige der Schlagzeichen im Raster: Plektrumzeichen (abwärts, aufwärts) der Notenschrift (wie in den Noten, alphaTab
 * zeichnet sd/su so), gedämpft ×. Pfeile wären missverständlich: In den Noten bedeutet ein Pfeil Brush/Arpeggio.
 * @type {Object<string, string>} Zeichen (klein) → HTML
 */
const STROKE_SIGNS = {
    d: glyph(GLYPHS.pickDown, true, 'smufl-pickdown'), u: glyph(GLYPHS.pickUp, true, 'smufl-pickup'),
    x: '<span class="pgrid-mute">×</span>', '.': ''
};

/**
 * Zeilen des Zupfrasters von oben nach unten wie in einer Tab (hohe Saite oben): [Finger im Pattern, Beschriftung,
 * angezeigter Finger]. Saiten englisch benannt (b statt h), beide Bass-Zeilen nur "B": Welcher Bass gemeint ist, zeigt
 * die Lage (q, der zweite Bass, über p, dem tiefsten). Auf beiden steht der Daumen p (q gibt es nur in der Eingabe).
 */
const PICK_ROWS = [['a', 'e', 'a'], ['m', 'b', 'm'], ['i', 'g', 'i'], ['q', 'B', 'p'], ['p', 'B', 'p']];

/**
 * Patterns als kleines Raster, ganz unten die Zählzeiten (aus Taktart und Raster berechnet). Ein Pattern über zwei
 * Takte steht als ein Raster da, mit einem Taktstrich zwischen den Takten (pgrid-bar).
 * - Strumming Patterns: eine Zeile mit Plektrumzeichen (gedämpft ×), Betonungen zusätzlich als ">" darüber.
 * - Picking Patterns: wie eine kleine Tab, je Saite eine Zeile (e, b, g, Bass; zwei Bass-Zeilen nur, wenn beide Bässe benutzt werden), darauf der
 *   Finger. Abgedämpfte Saiten stehen als x (dampedFingers()).
 * Betonte Schritte stehen bei beiden als fette Zählzeit; hat das Pattern ein Betonungsmuster der Taktart (meter, "Metrum
 * umschreiben"), sind es stattdessen dessen Haupt- und Nebenbetonungen.
 * Bearbeitbar (Vorschau im Katalog-Formular): alle Zeilen da, jede Zelle mit data-cell zum Anklicken;
 * die Zählzeit schaltet die Betonung.
 * @param {Pattern|DerivedPattern|import('../lib/patterns.js').BeatPattern} pattern Pattern; BeatPattern: eigene
 *   Zählzeiten, Triolen mit Klammer darüber (nur zum Ansehen)
 * @param {boolean} [editable] alle Zeilen zeigen und Zellen anklickbar machen
 * @param {boolean} [uniform] gleich hoch wie die Nachbarn: beim Strumming Pattern immer die Zeile für die Betonung
 *   freihalten, beim Picking Pattern immer beide Bass-Zeilen zeigen
 * @param {{slot: number, name: string}[][]} [chords] Akkordzeilen über dem Raster: je Zeile die Akkorde mit ihrem
 *   Rasterplatz (Dialog "Rhythmus ableiten", Leadsheet)
 * @param {boolean} [chordInputs] Akkordzeilen als Felder zum Eintippen (Leadsheet-Editor: data-ls="patternChord" mit
 *   data-ls-line und data-ls-slot), am Ende jeder Zeile ein Mülleimer (data-ls-action="patternChordRemove")
 * @returns {string} HTML; ohne passendes Raster die Kurzschreibweise
 */
export function patternGridHtml(pattern, editable = false, uniform = false, chords = [], chordInputs = false) {
    const counts = 'counts' in pattern ? pattern.counts : patternCounts(pattern);
    const triplets = 'triplets' in pattern ? pattern.triplets : [];
    const tokens = 'tokens' in pattern ? pattern.tokens : patternTokens(pattern);
    if (!counts.length || tokens.length !== counts.length) return `<code>${escapeHtml(patternNotation(pattern))}</code>`;
    const strum = pattern.technique === 'strumming';
    const accents = patternAccents(pattern);
    const head = strum ? '' : '<td class="pgrid-label"></td>';
    // Zelle im Raster; vor einem Schlag mit Linie (pgrid-beat, die Akkordzeilen haben keine).
    // Bearbeitbar: Die Zählzeit sagt im Tooltip, was ein Klick tut (editPattern() in dialogs/leadsheet.js): bei einem
    // Anschlag betonen.
    const countTitle = slot => {
        const token = tokens[slot] ?? '.';
        return (strum ? token !== '.' : !!parseStep(token)?.length) ? 'Klicken zum Betonen' : '';
    };
    const cell = (html, kind, slot, cls = '', titled = true) => {
        const classes = [cls, barStarts[slot] ? 'pgrid-bar' : beats[slot] ? 'pgrid-beat' : ''].filter(Boolean).join(' ');
        const title = kind === 'count' && titled ? countTitle(slot) : '';
        return editable
            ? `<td data-cell="${kind}" data-slot="${slot}"${classes ? ` class="${classes}"` : ''}${
                title ? ` title="${title}"` : ''}>${html}</td>`
            : `<td${classes ? ` class="${classes}"` : ''}>${html}</td>`;
    };
    const row = (cls, cells, label = null) => `
        <tr class="${cls}">${label === null ? head
            : `<td class="pgrid-label">${escapeHtml(label)}</td>`}${cells.join('')}</tr>
    `;
    // Senkrechte Linie vor jedem Schlag, damit die Taktart zu sehen ist; in 6/8, 9/8, 12/8 je drei Achtel.
    const compound = /^(6|9|12)\/8$/.test(pattern.timeSignature);
    const beats = counts.map(c => /^\d+$/.test(c) && c !== '1' && (!compound || (Number(c) - 1) % 3 === 0));
    // Taktstrich vor dem zweiten Takt eines Patterns über zwei Takte (auch in den Akkordzeilen).
    const perBar = counts.length / patternBars(pattern);
    const barStarts = counts.map((_, k) => k > 0 && k % perBar === 0);
    // Klammer mit "3" über einer ternären Zählzeit, je Zählzeit eine Zelle
    const starts = triplets.length ? counts.map((c, k) => /^\d+$/.test(c) ? k : -1).filter(k => k >= 0) : [];
    const tripletCells = starts.map((k, i) => `<td colspan="${(starts[i + 1] ?? counts.length) - k}"${k ? ' class="pgrid-beat"' : ''}>${
        triplets.some(t => t.slot === k) ? '<span class="pgrid-bracket"><b>3</b></span>' : ''}</td>`);
    // Fette Zählzeit: der betonte Schlag; mit Betonungsmuster der Taktart (meterAccents()) Haupt- und Nebenbetonung.
    const meter = 'meter' in pattern ? pattern.meter : '';
    const countClass = (label, k) => !meter ? (accents[k] ? 'pgrid-strong' : '')
        : {S: 'pgrid-strong', M: 'pgrid-middle'}[/^\d+$/.test(label) ? meter[Number(label) - 1] : ''] ?? '';
    let body;
    if (strum) {
        body = row('pgrid-token', tokens.map((t, k) => cell(STROKE_SIGNS[t.toLowerCase()] ?? escapeHtml(t), 'stroke', k)));
    } else {
        const steps = tokens.map(t => parseStep(t) ?? []);
        const used = pickFingers(tokens.join(' '));
        // Abgedämpfte Saiten als x.
        const muted = dampedFingers(tokens);
        // Nur eine Bass-Zeile, solange nur ein Bass gespielt oder gedämpft wird (welcher, ist gleich); bearbeitbar immer
        // beide.
        // Gleich hoch (uniform): immer beide.
        const both = editable || uniform || (used.has('p') && used.has('q'));
        const onlyQ = !both && used.has('q');
        body = PICK_ROWS.filter(([finger]) => both || (finger === 'q' ? onlyQ : finger !== 'p' || !onlyQ))
            .map(([finger, label, shown]) => row('pgrid-string', steps.map((notes, k) =>
                notes.some(n => n.finger === finger) ? cell(`<span>${shown}</span>`, finger, k)
                    : muted[k].includes(finger) ? cell('<span>x</span>', finger, k, 'pgrid-x') : cell('', finger, k)), label))
            .join('');
    }
    return `
        <table class="pgrid${strum ? ' pgrid-strum' : ' pgrid-pick'}${editable ? ' pgrid-edit' : ''}">
            ${chords.map((line, n) => row('pgrid-chord', [...counts.map((c, k) => {
                const names = line.filter(m => m.slot === k).map(m => m.name).join(' ');
                const td = `<td${barStarts[k] ? ' class="pgrid-bar"' : ''}>`;
                if (chordInputs) {
                    return `${td}<input type="text" class="pgrid-chord-input" data-ls="patternChord" data-ls-line="${n}"
                        data-ls-slot="${k}" value="${escapeHtml(names)}" spellcheck="false"
                        aria-label="Akkord auf ${escapeHtml(c)} (Zeile ${n + 1})"></td>`;
                }
                return `${td}${names ? `<span>${escapeHtml(names)}</span>` : ''}</td>`;
            }), chordInputs ? `<td class="pgrid-chord-remove"><button type="button" class="ebtn"
                data-ls-action="patternChordRemove" data-ls-line="${n}" title="Akkordzeile entfernen"
                aria-label="Akkordzeile entfernen">${svgIcon('trash')}</button></td>` : ''])).join('')}
            ${strum && (editable || uniform || accents.some(Boolean)) ? row('pgrid-accent', accents.map((a, k) =>
                cell(a ? '&gt;' : '', 'count', k, '', false))) : ''}
            ${tripletCells.length ? row('pgrid-triplet', tripletCells) : ''}
            ${body}
            ${row('pgrid-count', counts.map((c, k) => cell(escapeHtml(c), 'count', k, countClass(c, k))))}
        </table>
    `;
}

/**
 * Vergleichsschlüssel eines Takts einer Tab: Anschläge mit Zeit, Dauer, Saite, Bund, gedämpft, gebunden.
 * @param {import('../../../types/alphatab').model.Bar} bar Takt eines Notensystems
 * @returns {string}
 */
function barKey(bar) {
    return bar.voices.map(v => v.beats.map(b => b.isRest ? `r${b.playbackStart}` : `${b.playbackStart}:${
        b.playbackDuration}:${b.notes.map(n => `${n.string}/${n.fret}/${n.isDead ? 'x' : ''}${n.isTieDestination ? 't' : ''}`)
        .join(',')}`).join(' ')).join('|');
}

/** Längster Block gleicher Takte, der beim Zusammenfassen als Ganzes wiederholt werden darf (zwei Phrasen à 4 Takte). */
const REPEAT_MAX_BARS = 8;

/**
 * Fasst Wiederholungen in einem Taktbereich zusammen: Folgt ein Block aus 1 bis REPEAT_MAX_BARS Takten mehrmals
 * gleich aufeinander, steht er einmal da, mit der Zahl der Durchgänge. Gewählt wird an jeder Stelle der Block, der die
 * meisten Takte einspart, bei Gleichstand der kürzere ("Takt 3 zweimal, dann weiter mit Takt 5").
 * @param {Staff} staff Notensystem
 * @param {number} from erster Takt
 * @param {number} to letzter Takt
 * @returns {{from: number, to: number, times: number}[]} Blöcke in Spielreihenfolge
 */
export function tabUnits(staff, from, to) {
    const last = Math.min(to, staff.bars.length - 1);
    const keys = [];
    for (let i = from; i <= last; i++) keys.push(barKey(staff.bars[i]));
    const units = [];
    for (let k = 0; k < keys.length;) {
        let best = {size: 1, times: 1};
        for (let size = 1; size <= REPEAT_MAX_BARS && k + 2 * size <= keys.length; size++) {
            let times = 1;
            while (k + (times + 1) * size <= keys.length
            && keys.slice(k + times * size, k + (times + 1) * size).every((key, j) => key === keys[k + j])) times++;
            if (times > 1 && (times - 1) * size > (best.times - 1) * best.size) best = {size, times};
        }
        units.push({from: from + k, to: from + k + best.size - 1, times: best.times});
        k += best.size * best.times;
    }
    return units;
}

/** Ticks einer Viertel (wie alphaTab). */
const QUARTER_TICKS = 960;

/**
 * Raster der Zählzeiten eines Takts: Sechzehntel, wenn ein Anschlag auf einer Sechzehntel liegt, sonst Achtel; passt
 * ein Anschlag in keins von beiden (Triolennoten), nur die Schläge der Taktart. Für die Zählzeiten unter den Tabs von
 * alphaTab (ui/sheetview.js).
 * @param {MasterBar} mb Takt
 * @param {number[]} times Zeiten der Anschläge im Takt
 * @returns {number} Raster für countLabels()
 */
export function countGrid(mb, times) {
    const fits = grid => times.every(t => t % (QUARTER_TICKS * 4 / grid) === 0);
    return fits(8) ? Math.max(8, mb.timeSignatureDenominator) : fits(16) ? 16 : mb.timeSignatureDenominator;
}

/**
 * Griffbilder des Songs in der Reihenfolge des ersten Anschlags, mit der Entscheidung, ob sie auf das Blatt kommen.
 * Regel: alle; sheet.chords weicht davon ab.
 * @param {Score} score Noten
 * @param {Sheet} sheet Angaben
 * @param {?import('../lib/chords.js').ChordCatalog} chordCatalog Akkord-Katalog (Standardgriff zuerst), null ohne
 * @returns {{name: string, grip: string, shown: boolean}[]}
 */
export function sheetChords(score, sheet, chordCatalog) {
    // Ohne eigenen Griff in den Noten gilt der Standardgriff des Katalogs; ohne beides gibt es kein Griffbild.
    return buildTextModel(score).chords.flatMap(({name, grip}) => {
        const standard = chordCatalog?.[name.toLowerCase()]?.[0] ?? '';
        if (!grip && !standard) return [];
        return [{name, grip: grip || standard, shown: sheet.chords[name] ?? true}];
    });
}

/**
 * Markdown in kleinem Umfang für die Anmerkung: Überschrift (#, ##, ###), Aufzählung (- oder *),
 * nummerierte Liste (1.), Absatz (Leerzeile), Zeilenumbruch, **fett**, *kursiv* bzw. _kursiv_, [Text](https://…).
 * Eigener kleiner Umsetzer statt einer Bibliothek: Mehr braucht das Feld nicht. HTML im Text wird nicht ausgeführt
 * (escapeHtml zuerst), Links nur mit http(s).
 * @param {string} text Markdown
 * @returns {string} HTML
 */
export function markdownHtml(text) {
    const inline = line => escapeHtml(line)
        .replace(/\[([^\]]+)]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url}">${label}</a>`)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?!\w)/g, '$1<em>$2</em>')
        .replace(/(^|\W)_(?!\s)(.+?)_(?!\w)/g, '$1<em>$2</em>');
    const out = [];

    /** @type {?{tag: string, lines: string[]}} */
    let block = null;
    const flush = () => {
        if (!block) return;
        out.push(block.tag === 'p' ? `<p>${block.lines.map(inline).join('<br>')}</p>`
            : `<${block.tag}>${block.lines.map(l => `<li>${inline(l)}</li>`).join('')}</${block.tag}>`);
        block = null;
    };
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trimEnd();
        const heading = line.match(/^(#{1,3})\s+(.*)$/);
        const bullet = line.match(/^\s*[-*]\s+(.*)$/);
        const number = line.match(/^\s*\d+[.)]\s+(.*)$/);
        if (!line.trim()) {
            flush();
        } else if (heading) {
            flush();
            out.push(`<h${heading[1].length + 3}>${inline(heading[2])}</h${heading[1].length + 3}>`);
        } else if (bullet || number) {
            const tag = bullet ? 'ul' : 'ol';
            if (block?.tag !== tag) {
                flush();
                block = {tag, lines: []};
            }
            block.lines.push((bullet ?? number)[1]);
        } else {
            if (block?.tag !== 'p') {
                flush();
                block = {tag: 'p', lines: []};
            }
            block.lines.push(line.trim());
        }
    }
    flush();
    return out.join('');
}

/**
 * QR-Code einer URL als SVG (qrcode-generator, Fehlerkorrektur M). Die URL wird als ASCII kodiert (new URL() maskiert
 * Umlaute).
 * @param {string} url Adresse
 * @returns {string} SVG, skalierbar
 */
export function qrSvg(url) {
    let href = url.trim();
    try {
        href = new URL(href).href;
    } catch {
        // keine vollständige URL: so, wie sie ist
    }
    const qr = qrcode(0, 'M');
    qr.addData(href);
    qr.make();
    return qr.createSvgTag({cellSize: 1, margin: 0, scalable: true});
}

/**
 * Seite 1 "Spielanleitung": Kopf wie im Player (Cover, Titel, Interpret, Tonart, Taktart, Tempo, Capo, Tuning,
 * Feeling; rechts die QR-Codes), Anmerkung, Griffbilder ("Akkorde"), Strumming Patterns, Picking Patterns,
 * Taktfolgen. Die Überschriften von Akkorden, Patterns und Taktfolgen sehen gleich aus (ls-h).
 * Die Größen sind relativ zur Breite der Seite (CSS .ls-page), so passt die verkleinerte Vorschau zum Ausdruck.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {Sheet} sheet Angaben für das Leadsheet
 * @param {?import('../lib/chords.js').ChordCatalog} chordCatalog Akkord-Katalog, null ohne
 * @param {{compact?: boolean, head?: SongHead}} [options] compact: Wiederholungen in den Tabs zusammenfassen
 *   (tabUnits(), hier nur für die Spielfolge in Worten); head: Titel und Interpret (ohne Angabe die der Noten)
 * @returns {string} HTML
 */
export function renderInstructions(alphaTab, score, sheet, chordCatalog, options = {}) {
    const head = options.head ?? {title: score.title, artist: score.artist};
    const staff = guitarStaff(score);
    const mb = score.masterBars[0];
    const bar = staff.bars[0];
    const minor = bar.keySignatureType === alphaTab.model.KeySignatureType.Minor;
    const key = keyName(bar.keySignature, minor);
    // Tuning nur, wenn es vom Standard-Tuning abweicht, die abweichenden Saiten fett (wie im Kopf des Players,
    // describeScoreInfo()). Auch "alles einen Halbton tiefer" gehört hierher: Die Griffe sind dieselben, aber man muss
    // umstimmen.
    const strings = staff.tuning.length ? compareTuning(alphaTab, staff.tuning) : [];
    const tuning = strings.some(s => s.changed)
        ? 'Tuning ' + strings.map(s => {
            // Ohne Oktave ("E2" → "E") wie im Kopf der Playerseite (capoTuningParts()).
            const name = escapeHtml(s.name.replace(/\d+$/, ''));
            return s.changed ? `<strong>${name}</strong>` : name;
        }).join(' ')
        : '';
    // Wechselt das Tempo, steht der Bereich da.
    const tempos = [score.tempo, ...score.masterBars.flatMap(m => m.tempoAutomations.map(a => a.value))]
        .filter(t => t > 0).map(Math.round);
    const tempo = !tempos.length ? '' : Math.min(...tempos) === Math.max(...tempos) ? `${tempos[0]} BPM`
        : `${Math.min(...tempos)}–${Math.max(...tempos)} BPM`;
    // Den Capo übersieht man leicht, deshalb fett.
    const facts = [
        escapeHtml(`Tonart ${key}`),
        // Die Taktarten nur, wenn der Song nicht durchgehend im 4/4 steht (wie im Kopf der Playerseite).
        timeSignatures(score) === '4/4' ? '' : `Taktart ${timeSignatures(score)}`,
        tempo,
        staff.capo ? `<strong>Capo ${staff.capo}</strong>` : '',
        tuning,
        Number(mb.tripletFeel) ? escapeHtml(TRIPLET_FEELS[Number(mb.tripletFeel)]) : '',
    ].filter(Boolean);
    const links = sheet.links.filter(l => l.url.trim());
    const qrs = links.map(l => `
        <figure class="ls-qr">${qrSvg(l.url)}
            <figcaption>${escapeHtml(l.label || 'Link')}</figcaption>
        </figure>
    `).join('');
    // Strumming und Picking Patterns je unter einer gemeinsamen Überschrift ("Strumming Pattern" bzw. "Picking Pattern"),
    // nebeneinander, jedes mit seiner eigenen, kleineren Überschrift. Alle gleich hoch: Strumming Patterns mit der Zeile
    // für die Betonung, Picking Patterns mit beiden Bass-Zeilen, sobald eines beide Bässe benutzt.
    const shown = sheet.patterns.filter(p => p.shown);
    const patterns = Object.entries(TECHNIQUES).map(([technique, title]) => {
        const group = shown.filter(p => p.technique === technique);
        const uniform = technique === 'strumming' || group.some(usesBothBasses);
        const row = group.map(p => `
        <div class="ls-pattern">
            ${p.when.trim() ? `<h4 class="ls-pattern-h">${escapeHtml(p.when.trim())}</h4>` : ''}
            ${patternGridHtml(p, false, uniform, p.chords ?? [])}
        </div>`).join('');
        return row ? `<div class="ls-patterns"><h3 class="ls-h">${escapeHtml(title)}</h3>
            <div class="ls-patterns-row">${row}</div></div>` : '';
    }).join('');
    const grips = sheetChords(score, sheet, chordCatalog).filter(c => c.shown);
    const chords = grips.map(c => chordDiagramSvg(c.name, c.grip)).join('');
    // Griffbilder je Zeile: höchstens CHORDS_PER_ROW, auf mehrere Zeilen gleichmäßig verteilt (9 → 5 + 4).
    const chordCols = Math.ceil(grips.length / Math.ceil(grips.length / CHORDS_PER_ROW)) || 1;
    // Die Tab selbst zeichnet alphaTab nachträglich in den Platzhalter.
    // Jede Tab hält den Platz für eine Überschrift frei, damit Tabs nebeneinander auf einer Höhe liegen; in Zeilen ohne
    // Überschrift fällt er nach dem Setzen weg (alignTabTitles()).
    const tabs = sheet.tabs.map((tab, k) => {
        const track = tabTrack(score, tab.track);
        // Ersetzte Takte teilen die Tab-Stelle (tabPieces()). Über der Tab steht nur ihre Beschriftung, wenn sie eine hat.
        const pieces = tabPieces(tab, sheet.cuts);
        return `
            <div class="ls-tab">
                ${tab.label ? `<h4 class="ls-pattern-h">${escapeHtml(tab.label)}</h4>`
                    : '<h4 class="ls-pattern-h ls-h-empty">&nbsp;</h4>'}
                ${!track ? '<p class="ls-soft">Keine Spur mit Saiten.</p>' : pieces.map(piece => 'hint' in piece
                    ? (piece.hint ? `<p class="ls-tab-hint">${escapeHtml(piece.hint)}</p>` : '')
                    : `<div class="ls-at" data-tab="${k}" data-from="${piece.from}" data-to="${piece.to}"></div>`).join('')}
                ${tab.subtitle ? `<p class="ls-tab-subtitle">${escapeHtml(tab.subtitle)}</p>` : ''}
            </div>
        `;
    }).join('');
    return `
        <div class="ls-head">
            ${head.cover ? `<img class="ls-cover" src="${escapeHtml(head.cover)}" alt="">` : ''}
            <div class="ls-head-text">
                <h1>${escapeHtml(head.title || 'Ohne Titel')}</h1>
                ${head.artist ? `<div class="ls-artist">${escapeHtml(head.artist)}</div>` : ''}
                <div class="ls-facts">${facts.join(' · ')}</div>
            </div>
            ${qrs ? `<div class="ls-qrs">${qrs}</div>` : ''}
        </div>
        ${sheet.instructions.trim() ? `<div class="ls-md">${markdownHtml(sheet.instructions)}</div>` : ''}
        ${chords ? `<h3 class="ls-h ls-chords-head">Akkorde</h3><div class="ls-chords"
            style="--ls-chord-cols: ${chordCols}">${chords}</div>` : ''}
        ${patterns}
        ${tabs ? `<h3 class="ls-h ls-tabs-head">Tabulatur</h3><div class="ls-tabs">${tabs}</div>` : ''}
    `;
}

/**
 * Notensystem der Gitarre für Capo und Tuning im Kopf: das der Akkordspur (nach ihr richtet "Capo angleichen" die
 * anderen Spuren aus), sonst das erste mit sechs Saiten, sonst das erste mit Saiten. Nicht einfach die erste Spur, die
 * ist oft der Gesang.
 * @param {Score} score Noten
 * @returns {Staff}
 */
function guitarStaff(score) {
    const stringed = stringedStaves(score);
    const chords = chordsTrack(score)?.staves[0];
    return (chords && stringed.includes(chords) ? chords : null) ?? stringed.find(st => st.tuning.length === 6)
        ?? stringed[0] ?? score.tracks[0].staves[0];
}

/**
 * Spuren mit Saiten, deren Capo von dem auf dem Blatt abweicht (löst der Konfliktlöser beim Import, siehe
 * conflicts.js).
 * @param {Score} score Noten
 * @returns {{track: string, capo: number}[]} leer, wenn alle gleich sind; sonst alle Spuren mit Saiten (track: Name
 *   wie in der Oberfläche)
 */
export function capoMismatch(score) {
    const stringed = stringedStaves(score);
    return new Set(stringed.map(st => st.capo)).size > 1
        ? stringed.map(st => ({track: trackName(st.track), capo: st.capo})) : [];
}

/**
 * Ein Abschnitt auf der Textseite: so wie aus buildTextModel() oder als Verweis auf ein gleiches Vorkommen davor
 * (lines leer, note "-/-" bzw. "-/- ×2", comment der Kommentar dazu aus Sheet.sectionNotes).
 * @typedef {{name: string, lines: import('../lib/textmodel.js').TextLine[], note?: string, comment?: string}} SheetSection
 */

/**
 * Gleiche Abschnittsnamen nur einmal: Ein Abschnitt, dessen Name ohne Nummer einem früheren gleicht (sectionGroup():
 * "Chorus 2" wie "Chorus", "Refrain" wie "Chorus", ohne Rücksicht auf Groß- und Kleinschreibung), steht nur mit Namen
 * und "-/-" da, egal was in Noten und Text steht. Durchnummerierte Abschnitte ("Verse 1", "Chorus 2", "Verse A2")
 * bleiben immer stehen (isNumbered()), ebenso Abschnitte ohne Namen. Hinter "-/-" steht der Kommentar zum Abschnitt,
 * wenn es einen gibt (Sheet.sectionNotes).
 * Folgen gleiche Wiederholungen ohne Kommentar direkt aufeinander, stehen sie als eine Zeile da ("Chord -/- ×2").
 * @param {import('../lib/textmodel.js').TextSection[]} list Abschnitte aus buildTextModel()
 * @param {Object<string, string>} [notes] Kommentar je vollem Abschnittsnamen
 * @returns {{sections: SheetSection[], merged: {name: string, count: number}[], skipped: {name: string, like: string}[]}}
 *   merged: Abschnitte, die nur einmal ausgeschrieben sind, mit der Zahl ihrer Vorkommen; skipped: nicht
 *   ausgeschriebene Abschnitte mit dem Namen des ausgeschriebenen
 */
export function collapseSections(list, notes = {}) {
    /** @type {Map<string, {name: string, count: number}>} */
    const written = new Map();

    /** @type {{name: string, like: string}[]} */
    const skipped = [];
    const sections = list.map(s => {
        const key = sectionGroup(s.name);
        if (!key || isNumbered(s.name) || !s.lines.length) return {...s};
        const seen = written.get(key);
        if (!seen) {
            written.set(key, {name: s.name, count: 1});
            return {...s};
        }
        seen.count++;
        skipped.push({name: s.name, like: seen.name});
        const comment = notes[s.name];
        return {name: s.name, lines: [], note: '-/-', ...comment ? {comment} : {}, key};
    });
    // Gleiche Wiederholungen ohne Kommentar direkt hintereinander: eine Zeile "Chord -/- ×2".

    /** @type {(SheetSection & {key?: string, times?: number})[]} */
    const joined = [];
    for (const s of sections) {
        const last = joined.at(-1);
        if (s.key && !s.comment && last?.key === s.key && last.note?.startsWith('-/-') && !last.comment) {
            last.times = (last.times ?? 1) + 1;
            last.note = `-/- ×${last.times}`;
        } else joined.push(s);
    }
    return {
        sections: joined.map(({key, times, ...s}) => s),
        merged: [...written.values()].filter(w => w.count > 1),
        skipped
    };
}

/**
 * Abschnitte, die auf dem Blatt nicht ausgeschrieben werden und anders heißen als der ausgeschriebene ("Chorus
 * (leise)" nach "Chorus"): Für sie bietet der Leadsheet-Editor einen Kommentar an (Sheet.sectionNotes).
 * Durchnummerierte Abschnitte werden immer ausgeschrieben, für sie gibt es keinen.
 * @param {Score} score Noten
 * @param {Sheet} sheet Angaben für das Leadsheet
 * @returns {{name: string, like: string}[]}
 */
export function skippedSections(score, sheet) {
    if (!sheet.layout.mergeSections) return [];
    const {skipped} = collapseSections(applyCuts(buildTextModel(score).sections, score, sheet.cuts));
    const seen = new Set();
    return skipped.filter(s => s.name.toLowerCase() !== s.like.toLowerCase() && !seen.has(s.name) && seen.add(s.name));
}

/**
 * Fußzeile der Seite mit den Tabs: der Hinweis auf alphaTab mit dem offiziellen Logo, einmal je Seite, gut lesbar,
 * am Bildschirm mit Link.
 */
const CREDIT_HTML = creditHtml('ls-credit');

/**
 * Nimmt die ersetzten Takte (SheetCut) aus den Abschnitten von "Text & Akkorde" und setzt an ihre Stelle eine Zeile
 * mit dem Hinweis (TextLine.hint). Gerechnet wird in Zeit: Jeder Takt des Bereichs hat in der Spielfolge
 * (playTimeline()) seinen Zeitraum, aufeinander folgende Takte bilden einen Block; Silben, Akkorde und Takte, die
 * in einem Block beginnen, fallen weg. Wird ein Bereich wiederholt gespielt, ist jeder Durchgang ein eigener Block
 * mit eigenem Hinweis. Ein Bereich, in dem nichts steht (z. B. außerhalb des Songs), bleibt ohne Wirkung.
 * Fällt ein Abschnitt ganz weg, fällt auch seine Überschrift weg, und sein Hinweis schließt an den Abschnitt davor
 * an: So steht unter dem Chorus "2-mal spielen" statt einer zweiten Überschrift "Chorus" mit dem Hinweis darunter.
 * @param {import('../lib/textmodel.js').TextSection[]} list Abschnitte aus buildTextModel()
 * @param {Score} score Noten
 * @param {SheetCut[]} cuts ersetzte Takte
 * @returns {import('../lib/textmodel.js').TextSection[]} neue Liste
 */
export function applyCuts(list, score, cuts) {
    if (!cuts.length) return list;

    /** @type {{t: number, end: number, text: string, used: boolean}[]} */
    const blocks = [];
    for (const cut of cuts) {
        let last = null;
        for (const {mb, t, end} of playTimeline(score)) {
            if (mb.index < cut.from || mb.index > cut.to) continue;
            if (last && last.end === t) last.end = end;
            else blocks.push(last = {t, end, text: cut.text.trim(), used: false});
        }
    }
    const blockAt = t => blocks.find(b => t >= b.t && t < b.end);

    /** @type {import('../lib/textmodel.js').TextSection[]} */
    const out = [];
    for (const section of list) {
        /** @type {import('../lib/textmodel.js').TextLine[]} */
        const lines = [];
        for (const line of section.lines) {
            const items = line.bars ?? line.parts ?? [];
            const kept = items.filter(item => {
                const block = blockAt(item.t);
                if (!block) return true;
                // Der Hinweis steht einmal je Block, dort, wo sein erster Takt stand.
                if (!block.used && block.text) lines.push({t: block.t, parts: [], hint: block.text});
                block.used = true;
                return false;
            });
            if (kept.length === items.length) lines.push(line);
            else if (kept.length) {
                /** @type {import('../lib/textmodel.js').TextLine} */
                const rest = {...line};
                if (line.bars) rest.bars = /** @type {import('../lib/textmodel.js').BarCell[]} */ (kept);
                else rest.parts = /** @type {import('../lib/textmodel.js').LinePart[]} */ (kept);
                lines.push(rest);
            }
        }
        // Zeilen bleiben in der Reihenfolge der Zeit (der Hinweis kann vor dem Rest seiner Zeile entstanden sein).
        lines.sort((a, b) => a.t - b.t);
        const gone = section.lines.length > 0 && lines.every(l => l.hint !== undefined);
        if (gone && out.length) out.at(-1).lines.push(...lines);
        else {
            /** @type {import('../lib/textmodel.js').TextSection} */
            const rest = {...section};
            rest.lines = lines;
            out.push(rest);
        }
    }
    return out;
}

/**
 * "Text & Akkorde": als eigene Seite oder als Teil unter der Anleitung, wahlweise gleiche Abschnittsnamen nur
 * einmal (collapseSections()), ohne die ersetzten Takte (applyCuts()).
 * @param {Score} score Noten
 * @param {boolean} [own] eigene Seite: mit Titel und Interpret in der Fußzeile links
 * @param {boolean} [merge] gleiche Abschnittsnamen nur einmal ausschreiben
 * @param {SheetCut[]} [cuts] Takte, die durch einen Hinweis ersetzt sind
 * @param {Object<string, string>} [notes] Kommentar je nicht ausgeschriebenem Abschnitt (Sheet.sectionNotes)
 * @param {SongHead} [head] Titel und Interpret (aus song.json; ohne Angabe die der Noten)
 * @param {number} [barsPerRow] Takte je Taktzeile (Sheet.barsPerRow, buildTextModel())
 * @returns {{html: string, merged: {name: string, count: number}[]}}
 */
export function renderLyricsPage(score, own = false, merge = true, cuts = [], notes = {}, head = {
    title: score.title,
    artist: score.artist
}, barsPerRow = 0) {
    const model = buildTextModel(score, barsPerRow);
    const sections = applyCuts(model.sections, score, cuts);
    const {sections: list, merged} = merge ? collapseSections(sections, notes) : {sections, merged: []};
    const html = `${own ? `<div class="ls-foot"><strong>${escapeHtml(head.title || 'Ohne Titel')}</strong>${
        head.artist ? ` <span class="ls-soft">${escapeHtml(head.artist)}</span>` : ''}</div>` : ''}
    <div class="ls-text">${renderTextView({...model, sections: list})}</div>`;
    return {html, merged};
}

/** So viele Griffbilder passen auf dem Blatt in eine Zeile. */
const CHORDS_PER_ROW = 8;

/** Überschrift über Text & Akkorde (wie "Akkorde" und "Tabulatur"); auf Seite 2 nur, solange Platz ist. */
const TEXT_HEAD = '<h3 class="ls-h ls-text-head">Text</h3>';

/** Spielraum beim Vergleich mit der Seitenhöhe (Rundung beim Messen). */
const FIT_SLACK = 1.003;

/**
 * Höhe eines DIN-A4-Blatts in Pixeln, wie die Seite sie setzt (141,43cqw: min-height am Bildschirm, height im Druck).
 * Nicht aus der Breite der Seite gerechnet: Bekommt die Vorschau eine Bildlaufleiste, ist die Seite schmaler als die
 * cqw, nach denen sie gesetzt ist.
 * @param {HTMLElement} page Seite (.ls-page)
 * @returns {number}
 */
function pageHeight(page) {
    return parseFloat(getComputedStyle(page).minHeight) || page.clientHeight;
}

/**
 * Seiten des Blatts, fertig zum Setzen (layoutLeadsheet()).
 * @typedef {Object} LeadsheetParts
 * @property {{label: string, html: string, text: boolean}[]} pages Seiten: Bezeichnung (bei zwei Seiten), Inhalt,
 *   und ob Text & Akkorde darauf stehen (für die Spalten)
 * @property {{name: string, count: number}[]} merged nur einmal ausgeschriebene Abschnitte
 */

/**
 * Erzeugt die Seiten des Blatts aus Noten und Angaben, so wie es das Layout in den Angaben will (sheet.layout):
 * eine Seite (Spielanleitung, darunter Text & Akkorde) oder zwei, Tabs zusammengefasst oder nicht. Ein Song ohne
 * Liedtext (Instrumentalstück) hat kein Text & Akkorde; die Akkorde stehen dann nur über den Tabs.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {Sheet} sheet Angaben für das Leadsheet
 * @param {?import('../lib/chords.js').ChordCatalog} chordCatalog Akkord-Katalog, null ohne
 * @param {SongHead} [head] Titel und Interpret (aus song.json; ohne Angabe die der Noten, die meist keine haben)
 * @returns {LeadsheetParts}
 */
export function generateLeadsheet(alphaTab, score, sheet, chordCatalog, head = {
    title: score.title,
    artist: score.artist
}) {
    const {layout} = sheet;
    // Die Fußzeile gehört auf die Seite mit den Tabs, wenn alphaTab dort etwas zeichnet.
    const credit = sheet.tabs.some(tab => tabTrack(score, tab.track) && tabPieces(tab, sheet.cuts).some(p => 'from' in p))
        ? CREDIT_HTML : '';
    // Bild aus den Uploads als Lückenfüller: auf Seite 1 vor Text & Akkorde (fällt beim Einpassen als Erstes weg).
    const imageWidth = `width: ${sheet.image?.width ?? 0}%`;
    const image = sheet.image && head.slug ? `<figure class="ls-image" style="${imageWidth}"
        data-width="${sheet.image.width}"><img src="${escapeHtml(uploadUrl(head.slug, sheet.image.file))}" alt="">${
        sheet.image.caption ? `<figcaption>${escapeHtml(sheet.image.caption)}</figcaption>` : ''}</figure>` : '';
    const instructions = renderInstructions(alphaTab, score, sheet, chordCatalog, {
            compact: layout.compactTabs,
            head
        })
        + image + credit;
    const lyrics = !!lyricsTrack(score);
    const text = lyrics ? renderLyricsPage(score, layout.twoPages, layout.mergeSections, sheet.cuts, sheet.sectionNotes,
        head, sheet.textBarsPerRow || sheet.barsPerRow) : {html: '', merged: []};
    // Datum der gespeicherten Fassung klein unten rechts auf der letzten Seite (so passt ein Ausdruck erkennbar zu einer
    // Fassung im Verlauf), bei einer Baustelle mit ihrem Zeichen: Dann stimmt vielleicht noch nicht alles.
    const [y, m, d] = (head.saved ?? '').split(/\D/).map(Number);
    const date = `<div class="ls-date">${formatDate(d ? new Date(y, m - 1, d) : new Date())}${
        head.wip ? ` ${WIP_MARK}` : ''}</div>`;
    // Der Text steht unter einer Überschrift; auf Seite 2 entfällt sie, wenn der Text den Platz braucht
    // (fitTextPages()).
    const wrap = `<div class="ls-text-wrap">${lyrics ? TEXT_HEAD : ''}${text.html}</div>${date}`;
    return {
        pages: layout.twoPages ? [{label: 'Seite 1', html: instructions, text: false},
                {label: 'Seite 2', html: wrap, text: lyrics}]
            : [{label: '', html: instructions + wrap, text: lyrics}],
        merged: text.merged,
    };
}

/**
 * Setzt das Blatt nach dem Layout und lässt es in view stehen (die Seiten als .ls-page; view muss ein Container
 * sein, siehe CSS .els-sheet bzw. #lsPrint). Entschieden wird hier nichts mehr: Die Spalten kommen aus dem
 * Layout. Gemessen wird nur, ob jede Seite auf ein DIN-A4-Blatt passt.
 * @param {HTMLElement} view Behälter
 * @param {LeadsheetParts} parts Seiten aus generateLeadsheet()
 * @param {SheetLayout} layout Layout aus den Angaben
 * @returns {number[]} je Seite ihre Länge in Seiten, wenn sie nicht passt (sonst 0)
 */
export function layoutLeadsheet(view, parts, layout) {
    view.innerHTML = parts.pages.map(p => `${p.label ? `<div class="ls-page-label">${escapeHtml(p.label)}</div>` : ''}
    <div class="ls-page${p.text && layout.columns ? ' ls-cols2' : ''}">${p.html}</div>`).join('');
    return measureLeadsheet(view);
}

/** Abschnitte ohne Text schon dem Namen nach (sectionGroup()). */
const SOLO_GROUPS = /^(solo|instrumental|interlude)/;

/** Abstand zwischen den Teilen des Blatts (--ls-gap in css/player.css) in em: üblich, knapp bei Platzmangel. */
const GAP = {max: 1.4, tight: .6};

/**
 * Bis zu dieser Breite in % der Seite wird das Bild verkleinert; passt es auch so nicht, fällt es weg
 * (fitTextPages()). Ist es kleiner eingestellt, gilt seine Breite.
 */
const IMAGE_MIN_WIDTH = 20;

/**
 * Steht das Bild als letztes auf seiner Seite, kommt es in die Mitte des freien Platzes: gleicher Abstand zum Teil
 * darüber wie zur Fußzeile.
 * @param {HTMLElement} view Behälter mit den gesetzten Seiten
 * @returns {void}
 */
function centerImage(view) {
    const image = /** @type {?HTMLElement} */ (view.querySelector('.ls-image'));
    const free = imageFree(image);
    if (!image || free === null || free <= 0) return;
    const above = parseFloat(getComputedStyle(image).marginTop);
    const cqw = pageHeight(/** @type {HTMLElement} */ (image.closest('.ls-page'))) / 141.43;
    image.style.marginTop = `${((above + free + IMAGE_SLACK) / 2 / cqw).toFixed(3)}cqw`;
}

/** Reserve unter dem Bild in Pixeln (Rundung). */
const IMAGE_SLACK = 4;

/**
 * Freier Platz unter dem Bild bis zur Fußzeile, wenn es als letztes auf seiner Seite steht.
 * @param {?HTMLElement} image Bild (.ls-image)
 * @returns {?number} Pixel; null, wenn nach dem Bild noch etwas kommt
 */
function imageFree(image) {
    const page = /** @type {?HTMLElement} */ (image?.closest('.ls-page'));
    if (!image || !page) return null;
    const flow = [...page.children].filter(el => getComputedStyle(el).position !== 'absolute');
    if (flow.at(-1) !== image) return null;
    return pageHeight(page) - parseFloat(getComputedStyle(page).paddingBottom) - (image.offsetTop + image.offsetHeight)
        - IMAGE_SLACK;
}

/**
 * Ob unter dem Bild so viel Platz bleibt wie darüber (sonst stünde es an der Fußzeile an).
 * @param {HTMLElement} image Bild (.ls-image)
 * @returns {boolean}
 */
function imageRoom(image) {
    const free = imageFree(image);
    return free === null || free >= parseFloat(getComputedStyle(image).marginTop);
}

/**
 * Ergebnis des Einpassens (fitTextPages()).
 * @typedef {Object} TextFit
 * @property {number} first Zahl der Abschnitte auf Seite 1
 * @property {string[]} plain Abschnitte ohne Akkorde, die noch auf dem Blatt stehen
 * @property {string[]} skipped weggelassene Abschnitte ohne Text (Solos, "Chord -/-")
 * @property {string[]} cut weggelassene Verse (gekürzte Fassung)
 * @property {number} [moved] so viele Teile sind von Seite 1 auf Seite 2 gerutscht (moveLastPiece())
 * @property {boolean} [image] das Bild ist weggefallen (kein Platz, auch nicht in der kleinsten Größe)
 */

/**
 * Passt das Blatt ein (README, "Leadsheet-Editor"): Jede Maßnahme greift nur, solange es nötig ist.
 * 1. Die Abstände zwischen den Teilen sind GAP.max; läuft Seite 1 über, GAP.tight.
 * 2. Nur bei zwei Seiten: Läuft Seite 1 weiter über, rutschen ihre letzten Teile auf Seite 2 vor den Text
 *    (moveLastPiece(): Taktfolgen, dann Patterns, je einzeln). Kopf, Anmerkung und Akkorde bleiben.
 * 3. Nur bei zwei Seiten: Läuft Seite 2 weiter über, entfällt dort die Überschrift "Text". Ist nichts gerutscht, rücken
 *    danach die ersten Abschnitte unten auf Seite 1, solange dort Platz ist; die Überschrift steht dann dort. Ein
 *    Abschnitt ohne Akkorde und Text (Intro aus dem Auftakt) rückt nur zusammen mit dem nächsten.
 * 4. Die letzten Abschnitte stehen ohne Akkorde da, von hinten, solange ein gleichnamiger (sectionGroup()) sie noch
 *    zeigt.
 * 5. Abschnitte ohne Text fallen weg, von hinten: Solos und Wiederholungen davon ("Chord -/-").
 * 6. Gekürzte Fassung: Verse fallen weg, von hinten (nie der erste); im Kopf steht dann "(Gekürzte Fassung)".
 * 7. Das Bild füllt die Lücke auf Seite 1 (vor dem Text dort), sonst am Ende von Seite 2, kleiner bis
 *    IMAGE_MIN_WIDTH (kleiner eingestellt: nicht verkleinert); passt es nirgends, fällt es weg.
 * 8. Der übrige Platz auf Seite 1 verteilt sich gleichmäßig auf die Überschriften dort und den unteren Rand, je
 *    Abstand höchstens SPREAD_MAX-mal so groß wie üblich; geht der letzte Teil auf Seite 2 weiter (Text, Tabulatur,
 *    Patterns), endet er bündig unten (spreadHeads()).
 * Erst aufrufen, wenn die Tabs gezeichnet sind (fillSheetTabs()), denn sie bestimmen, wie viel Platz auf Seite 1 ist.
 * @param {HTMLElement} view Behälter mit den gesetzten Seiten
 * @param {SheetLayout} layout Layout aus den Angaben
 * @returns {TextFit}
 */
export function fitTextPages(view, layout) {
    /** @type {TextFit} */
    const result = {first: 0, plain: [], skipped: [], cut: []};
    const [first, second] = /** @type {HTMLElement[]} */ ([...view.querySelectorAll('.ls-page')]);
    if (!first) return result;
    // Seite mit Text & Akkorde: bei zwei Seiten die zweite, sonst die eine.
    const own = layout.twoPages ? second : first;
    const text = own?.querySelector('.ls-text');
    const fits = page => page.scrollHeight <= pageHeight(page) * FIT_SLACK;
    const setGap = value => first.style.setProperty('--ls-gap', `${value}em`);
    // Das Bild kommt erst zum Schluss dazu (7.).
    const image = /** @type {?HTMLElement} */ (view.querySelector('.ls-image'));
    image?.remove();

    // 1. Abstände.
    setGap(GAP.max);
    if (!fits(first)) setGap(GAP.tight);

    // 2. Teile von Seite 1 auf Seite 2.
    if (layout.twoPages && own) {
        const shells = new Map();
        let top = /** @type {HTMLElement} */ (own.firstElementChild);
        while (!fits(first)) {
            const moved = moveLastPiece(first, shells, top);
            if (!moved) break;
            top = moved;
            result.moved = (result.moved ?? 0) + 1;
        }
        if (result.moved) {
            alignTabTitles(view);
            // Die Fußzeile von alphaTab gehört auf die Seite mit den Tabs (sobald dort welche stehen).
            const credit = first.querySelector(':scope > .ls-credit');
            if (credit && own.querySelector(':scope > .ls-tabs')) own.append(credit);
        }
    }

    const block = document.createElement('div');
    block.className = `ls-text-first${layout.columns ? ' ls-cols2' : ''}`;
    block.innerHTML = `${TEXT_HEAD}<div class="ls-text"></div>`;
    const upper = /** @type {HTMLElement} */ (block.querySelector('.ls-text'));
    // 3. Überschrift auf Seite 2 nur, solange der Text Platz hat.
    const head = layout.twoPages ? own?.querySelector(':scope > .ls-text-wrap > h3.ls-text-head') : null;
    if (text && head && !fits(own)) head.remove();
    if (text && !fits(own)) {
        // Seite 1 auffüllen.
        const sectionsOf = box => /** @type {HTMLElement[]} */ ([...box.querySelectorAll(':scope > .tv-section')]);
        /** @type {(el: HTMLElement) => boolean} ob ein Abschnitt Akkorde zeigt (ohne Taktstriche, eigene Elemente) */
        const named = el => [...el.querySelectorAll('.tv-chord')].some(c => [...c.childNodes]
            .some(n => n.nodeType === Node.TEXT_NODE && !!n.textContent?.trim()));
        /** @type {(el: HTMLElement) => boolean} ob ein Abschnitt Akkorde oder Text zeigt */
        const filled = el => named(el) || [...el.querySelectorAll('.tv-syl')].some(syl => !!syl.textContent?.trim());
        /**
         * Die ersten Abschnitte des Texts bis einschließlich des ersten mit Akkorden oder Text: Einer ohne beides
         * (z. B. ein Intro, das nur aus dem Auftakt besteht) rückt nie allein auf Seite 1.
         * @returns {HTMLElement[]} leer, wenn keiner mehr Akkorde oder Text zeigt
         */
        const leading = () => {
            const list = sectionsOf(text);
            const end = list.findIndex(filled);
            return end < 0 ? [] : list.slice(0, end + 1);
        };
        if (layout.twoPages && !result.moved) {
            first.append(block);
            for (let unit = leading(); unit.length && !fits(own); unit = leading()) {
                upper.append(...unit);
                if (!fits(first)) {
                    text.prepend(...unit);
                    break;
                }
            }
        }
        const all = () => [...sectionsOf(upper), ...sectionsOf(text)];
        const groupOf = el => sectionGroup(el.dataset.name ?? '');
        const chorded = el => !el.classList.contains('ls-nochords') && named(el);

        // 4. Die letzten Abschnitte ohne Akkorde, solange ein gleichnamiger sie noch zeigt.
        for (const el of all().reverse()) {
            if (fits(own)) break;
            if (!chorded(el) || !all().some(o => o !== el && groupOf(o) === groupOf(el) && chorded(o))) continue;
            el.classList.add('ls-nochords');
        }

        /**
         * Lässt Abschnitte weg, der Reihe nach, bis die Seite mit dem Text passt.
         * @param {HTMLElement[]} list Abschnitte
         * @param {string[]} names hier landen ihre Namen
         * @returns {void}
         */
        const drop = (list, names) => {
            for (const el of list) {
                if (fits(own)) return;
                if (!names.includes(el.dataset.name)) names.push(el.dataset.name);
                el.remove();
            }
        };

        // 5. Abschnitte ohne Text von hinten: geschriebene ohne Silben, Solos und ihre Wiederholungen ("-/-").
        const wordless = new Set(all().filter(el => SOLO_GROUPS.test(groupOf(el)) || el.querySelector('.tv-line')
            && ![...el.querySelectorAll('.tv-syl')].some(syl => syl.textContent.trim())).map(groupOf));
        drop(all().filter(el => wordless.has(groupOf(el))).reverse(), result.skipped);

        // 6. Gekürzte Fassung: Verse von hinten, nie der erste.
        drop(all().filter(el => VERSE_GROUPS.test(groupOf(el))).slice(1).reverse(), result.cut);
        if (result.cut.length) {
            for (const title of view.querySelectorAll('.ls-head h1')) {
                title.insertAdjacentHTML('beforeend', ' <span class="ls-short">(Gekürzte Fassung)</span>');
            }
        }

        // Was nicht mehr auf Seite 1 muss, zurück auf Seite 2; bleibt dort keiner mit Akkorden oder Text, alle.
        for (let rest = sectionsOf(upper); rest.length; rest = sectionsOf(upper)) {
            const unit = rest.slice(0, -1).some(filled) ? rest.slice(-1) : rest;
            text.prepend(...unit);
            if (!fits(own)) {
                upper.append(...unit);
                break;
            }
        }
        result.first = sectionsOf(upper).length;
        result.plain = all().filter(el => el.classList.contains('ls-nochords')).map(el => el.dataset.name ?? '');
    }
    if (!result.first) block.remove();
    // Steht der Text doch ganz auf Seite 2 und fehlt nichts, passt vielleicht die Überschrift wieder.
    if (head && !head.isConnected && !result.first && !result.plain.length && !result.skipped.length
        && !result.cut.length && text) {
        text.before(head);
        if (!fits(own)) head.remove();
    }
    // Ist jetzt wieder Platz, gilt der übliche Abstand.
    setGap(GAP.max);
    if (!fits(first) || !fits(own)) setGap(GAP.tight);

    // 7. Das Bild: auf Seite 1 vor dem Text dort, sonst ans Ende von Seite 2, so groß wie es passt.
    if (image) {
        const full = Number(image.dataset.width);
        const pages = layout.twoPages ? [first, own] : [first];
        const placed = pages.some(page => {
            const before = page !== first ? null : result.first ? block
                : /** @type {?HTMLElement} */ (page.querySelector(':scope > .ls-text-wrap'));
            if (before) before.before(image);
            else page.append(image);
            for (let width = full; width >= Math.min(full, IMAGE_MIN_WIDTH); width -= 5) {
                image.style.width = `${width}%`;
                if (fits(first) && fits(own) && imageRoom(image)) return true;
            }
            image.remove();
            return false;
        });
        if (!placed) result.image = true;
    }
    spreadHeads(first);
    centerImage(view);
    return result;
}

/** Höchstens so oft der übliche Abstand (--ls-gap) über einer Überschrift auf Seite 1 (spreadHeads()). */
const SPREAD_MAX = 3;

/**
 * Seite 1 gleichmäßig (fitTextPages(), Schritt 8): Der Platz unter ihrem letzten Teil bis zum unteren Rand kommt zu
 * gleichen Teilen über jede Überschrift der Seite (Akkorde, Patterns, Tabulatur, Text) und über das Bild dort,
 * zusätzlich zum üblichen Abstand (--ls-gap). Der untere Rand zählt dabei wie eine Überschrift: derselbe Abstand
 * darüber, je Abstand höchstens SPREAD_MAX-mal so groß wie üblich, der Rest bleibt unten frei. Ausnahme: Der letzte
 * Teil geht auf Seite 2 weiter (Text, Tabulatur, Patterns). Er steht dann bündig unten, und der ganze Platz verteilt
 * sich ohne Grenze auf die Überschriften. In cqw wie die Seite, damit es auch im Druck stimmt.
 * @param {HTMLElement} page Seite 1
 * @returns {void}
 */
function spreadHeads(page) {
    const cqw = pageHeight(page) / 141.43;
    const bottom = pageHeight(page) - parseFloat(getComputedStyle(page).paddingBottom);
    // Teile im Fluss der Seite; ein leerer Block (Text-Block eines Songs ohne Liedtext) zählt nicht.
    const flow = (/** @type {?Element} */ p) => /** @type {HTMLElement[]} */ ([...p?.children ?? []]
        .filter(el => getComputedStyle(el).position !== 'absolute' && !el.matches(':empty')));
    const last = flow(page).at(-1);
    if (!last) return;
    const next = flow(page.parentElement?.querySelectorAll('.ls-page')[1] ?? null)[0];
    // Bündig unten, wenn der letzte Teil auf Seite 2 weitergeht: der Text, oder Tabulatur und Patterns, deren Rest
    // dort ohne eigene Überschrift steht (moveLastPiece()).
    const flush = last.matches('.ls-text-first, .ls-text-wrap') || ['.ls-tabs', '.ls-patterns']
        .some(group => last.matches(group) && !!next?.matches(group) && !next.querySelector(':scope > h3'));
    // Ende des Inhalts: Eine leere Marke am Schluss zählt auch Ränder im Text mit, die über seinen Block
    // hinausreichen.
    const mark = document.createElement('div');
    page.append(mark);
    const free = bottom - (mark.getBoundingClientRect().top - page.getBoundingClientRect().top);
    mark.remove();
    // Den Abstand über einer Überschrift trägt sie selbst, bei den Patterns ihr Block; auf einer Seite die über dem
    // Text im Block .ls-text-wrap.
    const carriers = [...page.querySelectorAll(':scope > h3.ls-h, :scope > .ls-patterns, :scope > .ls-image,'
        + ' :scope > .ls-text-first > h3.ls-h, :scope > .ls-text-wrap:has(> h3.ls-text-head)')];
    if (!carriers.length) return;
    // Zählt der Rand mit, bekommt er den üblichen Abstand wie die Überschriften und einen Teil des Zuschlags; ein
    // Abstand wird dann höchstens SPREAD_MAX-mal so groß wie üblich, der Rest bleibt unten frei.
    const gap = flush ? 0 : parseFloat(getComputedStyle(/** @type {HTMLElement} */ (carriers[0])).marginTop) || 0;
    const share = (free - gap) / (carriers.length + (flush ? 0 : 1));
    const extra = (flush ? share : Math.min(share, (SPREAD_MAX - 1) * gap)) / cqw;
    if (extra <= 0) return;
    for (const el of /** @type {HTMLElement[]} */ (carriers)) el.style.marginTop = `calc(var(--ls-gap) + ${extra}cqw)`;
}

/**
 * Lässt den letzten Teil von Seite 1, der rutschen darf, auf Seite 2 rutschen (fitTextPages()), vor das, was dort
 * schon gerutscht ist: von der Tabulatur jede Taktfolge, dann von den Patterns (Picking vor Strumming) jedes
 * einzeln; die Überschrift rutscht mit dem ersten. Kopf, Anmerkung und Akkorde bleiben.
 * @param {HTMLElement} first Seite 1
 * @param {Map<HTMLElement, HTMLElement>} shells je Gruppe auf Seite 1 ihr Gegenstück auf Seite 2
 * @param {HTMLElement} top oberstes Element auf Seite 2 (davor kommt das Gerutschte)
 * @returns {?HTMLElement} neues oberstes Element auf Seite 2; null, wenn nichts mehr rutschen kann
 */
function moveLastPiece(first, shells, top) {
    const group = /** @type {?HTMLElement} */ ([...first.querySelectorAll(':scope > .ls-tabs, :scope > .ls-patterns')]
        .at(-1));
    if (!group) return null;
    const tabs = group.matches('.ls-tabs');
    // Kopf der Gruppe und der Behälter ihrer Stücke, auf Seite 1 und auf Seite 2.
    const heading = /** @type {?HTMLElement} */ (tabs ? group.previousElementSibling : group.querySelector(':scope > h3'));
    const items = tabs ? group : /** @type {HTMLElement} */ (group.querySelector(':scope > .ls-patterns-row'));
    let shell = shells.get(group);
    if (!shell) {
        shell = document.createElement('div');
        shell.className = group.className;
        if (!tabs) shell.innerHTML = `<div class="${items.className}"></div>`;
        top.before(shell);
        shells.set(group, shell);
    }
    const target = tabs ? shell : /** @type {HTMLElement} */ (shell.firstElementChild);
    const piece = /** @type {?HTMLElement} */ (items.lastElementChild);
    if (piece) target.prepend(piece);
    if (items.children.length) return shell;
    // Das letzte Stück: die Überschrift mit, die leere Gruppe weg.
    if (heading?.matches('h3')) {
        if (tabs) shell.before(heading);
        else shell.prepend(heading);
    }
    group.remove();
    return tabs && heading ? heading : shell;
}

/**
 * Misst das gesetzte Blatt: je Seite ihre Länge in Seiten, wenn sie nicht auf ein DIN-A4-Blatt passt. Eigene
 * Funktion, weil die Tabs erst nach dem Setzen dazukommen (alphaTab zeichnet sie nachträglich, fillSheetTabs() in
 * ui/sheetview.js); gemessen wird danach.
 * @param {HTMLElement} view Behälter mit den gesetzten Seiten
 * @returns {number[]} je Seite ihre Länge in Seiten, wenn sie nicht passt (sonst 0)
 */
export function measureLeadsheet(view) {
    return [...view.querySelectorAll('.ls-page')].map(page => {
        const length = page.scrollHeight / pageHeight(page);
        return length <= FIT_SLACK ? 0 : length;
    });
}

/**
 * Druckt das Leadsheet eines Songs ohne den Leadsheet-Editor (Menü der Playerseite): Das Blatt wird unsichtbar
 * gesetzt wie in der Vorschau (generateLeadsheet(), layoutLeadsheet(), Tabs mit fillSheetTabs()) und dann gedruckt.
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {string} tex Noten als alphaTex
 * @param {*} data Angaben für das Leadsheet (score.json, wird normalisiert)
 * @param {SongHead} head Titel und Interpret (Kopf des Blatts; daraus auch der Titel des Dokuments)
 * @returns {Promise<void>} fertig, wenn der Druckdialog geöffnet ist
 */
export async function printSongLeadsheet(alphaTab, tex, data, head) {
    const score = parseScore(alphaTab, tex);
    const sheet = normalizeSheet(data);
    const chordCatalog = await loadChordCatalog().catch(() => null);
    // Unsichtbar, aber mit Breite und als Container: Die Seite rechnet in cqw, gemessen wird beim Setzen. Die Regeln
    // der Vorschau (.els-sheet, css/editor.css) gibt es auf der Playerseite nicht.
    const view = document.createElement('div');
    view.style.cssText = 'position:absolute; left:-20000px; top:0; width:800px; visibility:hidden;'
        + ' container-type:inline-size;';
    document.body.append(view);
    try {
        layoutLeadsheet(view, generateLeadsheet(alphaTab, score, sheet, chordCatalog, head), sheet.layout);
        await fillSheetTabs(view, new SheetTabs(alphaTab), tex, sheet);
        fitTextPages(view, sheet.layout);
        gridsToSvg(view);
        printLeadsheet(view, [head.artist, head.title].filter(Boolean).join(' - ') || 'Leadsheet');
    } finally {
        view.remove();
    }
}

/**
 * Druckt das Blatt so, wie es gesetzt in view steht: Die Seiten werden in einen Behälter in Papierbreite kopiert
 * (#lsPrint, Größen relativ zur Breite, siehe CSS), alles andere blendet @media print aus. Danach wird aufgeräumt.
 * @param {HTMLElement} view Vorschau mit den gesetzten Seiten (.ls-page)
 * @param {string} title Titel des Dokuments (Vorschlag für den Dateinamen beim Speichern als PDF)
 * @returns {HTMLElement} der Behälter (für Tests; nach dem Drucken wieder entfernt)
 */
export function printLeadsheet(view, title) {
    document.getElementById('lsPrint')?.remove();
    const box = document.createElement('div');
    box.id = 'lsPrint';
    for (const p of view.querySelectorAll('.ls-page')) box.append(p.cloneNode(true));
    document.body.append(box);
    document.body.classList.add('ls-printing');
    const oldTitle = document.title;
    document.title = title;
    // Bilder (Logo in der Fußzeile, QR-Code) müssen geladen sein, sonst fehlen sie auf dem Papier.
    const images = [...box.querySelectorAll('img')].filter(img => !img.complete);
    const cleanup = () => {
        box.remove();
        document.body.classList.remove('ls-printing');
        document.title = oldTitle;
        window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    // Was nicht lädt, kommt weg statt als kaputtes Bild aufs Papier (ohne Logo steht in der Fußzeile der Name).
    const ready = () => {
        for (const img of box.querySelectorAll('img')) if (!img.naturalWidth) img.remove();
        window.print();
    };
    if (!images.length) ready();
    else Promise.all(images.map(img => new Promise(done => {
        img.addEventListener('load', done, {once: true});
        img.addEventListener('error', done, {once: true});
    }))).then(ready);
    return box;
}

/**
 * Ersetzt auf den gesetzten Seiten jedes Raster eines Patterns durch seine SVG (gridSvgs()): So skalieren die Patterns
 * wie die Tabs mit dem Blatt, in der Vorschau wie im Druck. Gesetzt wird das Raster dafür in Papiergröße (eine
 * unsichtbare Seite, 210 mm breit): In der kleineren Vorschau rundet der Browser Schriftmaße und Grundlinien auf ganze
 * Pixel, das stünde vergrößert auf dem Papier und hinge von der Breite der Vorschau ab. Als letzter Schritt nach
 * fitTextPages(); deren Messung in der Vorschau weicht davon nur um Bruchteile eines Pixels ab.
 * @param {HTMLElement} view Vorschau mit den gesetzten Seiten (.ls-page)
 * @returns {void}
 */
export function gridsToSvg(view) {
    const tables = /** @type {HTMLTableElement[]} */ ([...view.querySelectorAll('.ls-page table.pgrid')]);
    if (!tables.length) return;
    const paper = document.createElement('div');
    paper.style.cssText = 'position:absolute; left:-20000px; top:0; width:210mm; container-type:inline-size;';
    paper.innerHTML = '<div class="ls-page"></div>';
    document.body.append(paper);
    const page = /** @type {HTMLElement} */ (paper.firstElementChild);
    try {
        const copies = tables.map(table => {
            const copy = /** @type {HTMLTableElement} */ (table.cloneNode(true));
            page.append(copy);
            return copy;
        });
        const svgs = gridSvgs(copies, page);
        tables.forEach((table, i) => {
            if (svgs[i]) table.outerHTML = svgs[i];
        });
    } finally {
        paper.remove();
    }
}

/** Bedienelemente im Raster (Akkordfelder, Mülleimer): Sie bleiben HTML und liegen über der SVG (gridToSvg()). */
const GRID_CONTROLS = 'input, button, select, textarea';

/**
 * Ersetzt Raster außerhalb des Blatts durch ihre SVG in px (gridSvgs()): in den Dialogen "Patterns", "Pattern
 * auswählen" und "Metrum umschreiben" und zum Bearbeiten (Leadsheet-Editor, "Rhythmus ableiten"). Anklickbar bleiben
 * sie über die Trefferflächen der SVG (data-cell, data-slot wie in der Tabelle). Bedienelemente darin (Akkordfelder,
 * Mülleimer) bleiben HTML: Sie kommen mit der SVG in einen Behälter (.pgrid .pgrid-box, damit ihre Regeln weiter
 * greifen) und liegen an ihrer Stelle darüber. Alle Raster einer Ansicht auf einmal: erst wird alles gemessen, dann
 * alles ersetzt (siehe gridSvgs()).
 * @param {Iterable<Element>} tables gesetzte Raster (zu sehen)
 * @returns {void}
 */
export function gridToSvg(tables) {
    const list = /** @type {HTMLTableElement[]} */ ([...tables]);
    // Lage der Bedienelemente, gemessen bevor sich etwas ändert.
    const measured = list.map(table => ({
        table, box: table.getBoundingClientRect(),
        placed: [...table.querySelectorAll(GRID_CONTROLS)].map(control => ({control, r: control.getBoundingClientRect()})),
    }));
    const svgs = gridSvgs(list);
    measured.forEach(({table, box, placed}, i) => {
        const svg = svgs[i];
        if (!svg) return;
        if (!placed.length) {
            table.outerHTML = svg;
            return;
        }
        const wrap = document.createElement('div');
        wrap.className = 'pgrid pgrid-box';
        wrap.innerHTML = svg;
        for (const {control, r} of placed) {
            Object.assign(/** @type {HTMLElement} */ (control).style, {
                position: 'absolute', margin: '0', boxSizing: 'border-box',
                left: `${r.left - box.left}px`, top: `${r.top - box.top}px`, width: `${r.width}px`, height: `${r.height}px`,
            });
            wrap.append(control);
        }
        table.replaceWith(wrap);
    });
}

/**
 * Ob ein Element in einem Bedienelement des Rasters liegt. Nur Bedienelemente im Raster zählen, nicht eines, in dem
 * das Raster steht (Knopf in "Pattern auswählen").
 * @param {?Element} el Element
 * @param {HTMLTableElement} table Raster
 * @returns {boolean}
 */
function inGridControl(el, table) {
    const control = el?.closest(GRID_CONTROLS);
    return !!control && table.contains(control);
}

/**
 * Leere Marken auf der Grundlinie, an denen gridSvg() misst: je Finger auf einer Saite (vorn im span) und je Text
 * (vor dem Textknoten), ohne die Regeln des Rasters (z. B. für .pgrid-string span).
 * @typedef {Object} GridMarks
 * @property {{span: HTMLElement, mark: HTMLElement}[]} fingers Finger auf den Saiten
 * @property {{node: Text, mark: HTMLElement}[]} texts Texte (ohne leere und ohne die in Bedienelementen)
 */

/**
 * Setzt die Marken eines Rasters (GridMarks).
 * @param {HTMLTableElement} table Raster
 * @returns {GridMarks}
 */
function gridMarks(table) {
    const newMark = () => {
        const mark = document.createElement('span');
        mark.style.cssText = 'all:unset; display:inline-block; width:0; height:0; vertical-align:baseline';
        return mark;
    };
    const fingers = [...table.querySelectorAll('.pgrid-string td > span')].map(span => {
        const mark = newMark();
        span.prepend(mark);
        return {span: /** @type {HTMLElement} */ (span), mark};
    });
    const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.data.replace(/[\s​]/g, '') && !inGridControl(node.parentElement, table)) {
            nodes.push(/** @type {Text} */ (node));
        }
    }
    const texts = nodes.map(node => {
        const mark = newMark();
        node.parentElement.insertBefore(mark, node);
        return {node, mark};
    });
    return {fingers, texts};
}

/** Kleinster Abstand zwischen zwei Akkordnamen in einer Zeile über dem Raster in px (staggerChords()). */
const CHORD_GAP = 4;

/**
 * Akkordzeilen über dem Raster ohne Überlappung (gridSvgs()): Ein Akkordname steht über seinem Rasterplatz zentriert
 * und darf breiter sein als die Spalte (css/base.css .pgrid-chord). Ragte er links oder rechts über das Raster hinaus,
 * rückt er nach innen, bis er mit ihm abschließt. Stößt er an den Namen davor, rückt er in eine eigene Zeile darüber,
 * an denselben Rasterplatz; dort wieder der erste, an dem er vorbeipasst. Erst wird alles gemessen, dann umgestellt
 * (die Namen liegen absolut, die Spalten ändern sich dadurch nicht).
 * @param {HTMLTableElement[]} tables gesetzte Raster
 * @returns {void}
 */
function staggerChords(tables) {
    const lines = tables.flatMap(table => {
        const box = table.getBoundingClientRect();
        return [...table.querySelectorAll('tr.pgrid-chord')].map(tr => ({
            tr: /** @type {HTMLTableRowElement} */ (tr),
            names: [...tr.querySelectorAll(':scope > td > span')].map(span => {
                const r = span.getBoundingClientRect();
                // Verschiebung nach rechts (> 0) bzw. links (< 0), damit der Name im Raster bleibt.
                const shift = Math.max(0, box.left - r.left) - Math.max(0, r.right - box.right);
                return {span: /** @type {HTMLElement} */ (span), shift,
                    r: {left: r.left + shift, right: r.right + shift}};
            }),
        }));
    });
    for (const {tr, names} of lines) {
        for (const {span, shift} of names) {
            if (shift) span.style.left = `calc(${getComputedStyle(span).left} + ${shift}px)`;
        }
        // Rechter Rand je Zeile (0 = die eigene, 1 = die darüber …).
        /** @type {number[]} */
        const ends = [];
        const levels = names.map(({r}) => {
            let level = ends.findIndex(end => r.left >= end + CHORD_GAP);
            if (level < 0) level = ends.length;
            ends[level] = r.right;
            return level;
        });
        let top = tr;
        for (let level = 1; level < ends.length; level++) {
            const extra = /** @type {HTMLTableRowElement} */ (tr.cloneNode(true));
            for (const td of extra.cells) td.replaceChildren();
            top.before(extra);
            top = extra;
            names.forEach(({span}, k) => {
                const cell = /** @type {HTMLTableCellElement} */ (span.parentElement);
                if (levels[k] === level) extra.cells[cell.cellIndex].append(span);
            });
        }
    }
}

/**
 * SVGs mehrerer Raster (gridSvg()). Gemessen wird erst, wenn alle Marken (gridMarks()) stehen, und entfernt werden sie
 * erst danach: Abwechselnd geändert und gemessen müsste der Browser die Stile und Lagen der ganzen Seite bei jeder
 * Marke neu berechnen (in einem Dialog über der Bearbeitungsseite Sekunden je Raster).
 * @param {HTMLTableElement[]} tables gesetzte Raster
 * @param {?HTMLElement} [page] Seite (.ls-page), auf der 100cqw gemessen wird
 * @returns {string[]} je Raster die SVG; leer, wenn es nicht gesetzt ist
 */
function gridSvgs(tables, page = null) {
    // 100cqw, gemessen auf der Seite (im Druckbehälter die Papierbreite).
    let pageWidth = null;
    if (page) {
        const probe = document.createElement('div');
        probe.style.cssText = 'all:unset; display:block; width:100cqw; height:0';
        page.append(probe);
        pageWidth = probe.getBoundingClientRect().width;
        probe.remove();
    }
    staggerChords(tables);
    const marks = tables.map(table => gridMarks(table));
    try {
        return tables.map((table, i) => gridSvg(table, marks[i], pageWidth));
    } finally {
        for (const {fingers, texts} of marks) for (const {mark} of [...fingers, ...texts]) mark.remove();
    }
}

/**
 * Zeichnet ein gesetztes Raster eines Patterns (.pgrid, patternGridHtml()) als SVG nach. Gesetzt wird nichts neu:
 * Lage und Größe jeder Zelle und jedes Zeichens, Schrift und Farbe kommen aus dem Raster, wie es auf der Seite steht.
 * Übernommen werden Hintergrundfarben, Rahmen (Schlagstriche), einfarbige Verläufe (die Saitenlinien, an ihrer
 * Position und in ihrer Größe) und die Texte (auch die Zeichen der Notenschrift) auf ihrer Grundlinie, nicht die
 * Bedienelemente (GRID_CONTROLS). Nur die Finger auf den Saiten stehen genauer als gesetzt: mittig auf der Saite.
 * Jede Zelle mit data-cell bekommt eine Trefferfläche (.pgrid-hit) mit ihren data-Attributen und ihrem Tooltip, unter
 * der Zeichnung (die selbst keine Klicks annimmt). Klassen und data-Attribute der Tabelle trägt die SVG, so greifen
 * Regeln für ihren Platz (z. B. margin-top: auto in einer Karte) weiter. Mit Seite ist die SVG in cqw so breit wie das
 * Raster im Verhältnis zur Seite; im Druckbehälter (#lsPrint, Container in Papierbreite) wächst sie mit dem Blatt wie
 * die Tabs. Ohne Seite so breit wie das Raster in px. Ändert nichts an der Seite, misst nur.
 * @param {HTMLTableElement} table gesetztes Raster (nicht unbedingt zu sehen)
 * @param {GridMarks} marks seine Marken (gridMarks()), stehen schon
 * @param {?number} pageWidth 100cqw der Seite in px; null ohne Seite
 * @returns {string} SVG; leer, wenn das Raster nicht gesetzt ist (dann bleibt die Tabelle)
 */
function gridSvg(table, marks, pageWidth) {
    const box = table.getBoundingClientRect();
    if (!box.width || pageWidth === 0) return '';
    const num = v => Number(v.toFixed(3));
    const parts = [];
    const rect = (x, y, width, height, fill) => {
        if (width > 0 && height > 0) parts.push(`<rect x="${num(x)}" y="${num(y)}" width="${num(width)}" height="${
            num(height)}" fill="${fill}"/>`);
    };
    const transparent = color => !color || color === 'transparent' || /rgba\(.*,\s*0\)$/.test(color);
    const data = el => [...el.attributes].filter(a => a.name.startsWith('data-'))
        .map(a => ` ${a.name}="${escapeHtml(a.value)}"`).join('');
    const hits = [];
    // Finger genau mittig auf die Saite: die Mitte seiner x-Höhe auf die Mitte der Zelle (dort liegt die Saite). Beim
    // Setzen rundet der Browser die Schriftmaße auf ganze Pixel, so stünde er je nach Größe bis zu .7px daneben; hier
    // die ungerundeten Maße der Schrift. Um so viel rückt der Finger samt Hintergrund (je span: Verschiebung in px).
    /** @type {Map<Element, number>} */
    const shift = new Map();
    const measure = document.createElement('canvas').getContext('2d');
    for (const {span, mark} of marks.fingers) {
        const cell = /** @type {HTMLElement} */ (span.parentElement).getBoundingClientRect();
        const style = getComputedStyle(span);
        const baseline = mark.getBoundingClientRect().top;
        measure.font = `${style.fontWeight} 100px ${style.fontFamily}`;
        const xHeight = measure.measureText('x').actualBoundingBoxAscent * parseFloat(style.fontSize) / 100;
        shift.set(span, cell.top + cell.height / 2 + xHeight / 2 - baseline);
    }
    // Die Marken selbst haben keine Größe und fallen unten weg.
    for (const el of [table, ...table.querySelectorAll('*')]) {
        if (inGridControl(el, table)) continue;
        // Nicht nach visibility: Beim Druck von der Playerseite ist das ganze Blatt unsichtbar gesetzt.
        const style = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const x = r.left - box.left, y = r.top - box.top + (shift.get(el) ?? 0);
        if (el instanceof HTMLElement && el.dataset.cell !== undefined) {
            hits.push(`<rect class="pgrid-hit" x="${num(x)}" y="${num(y)}" width="${num(r.width)}" height="${
                num(r.height)}" fill="transparent"${data(el)}>${el.title ? `<title>${escapeHtml(el.title)}</title>`
                : ''}</rect>`);
        }
        if (!transparent(style.backgroundColor)) rect(x, y, r.width, r.height, style.backgroundColor);
        // Einfarbiger Verlauf als Linie (Saiten): Größe und Lage aus background-size/-position (px oder Prozent).
        const line = style.backgroundImage.match(/^linear-gradient\((rgba?\([^)]*\)), \1\)$/);
        if (line) {
            const [w, h] = style.backgroundSize.split(' ').map((v, i) => v.endsWith('%')
                ? parseFloat(v) / 100 * (i ? r.height : r.width) : parseFloat(v));
            const [px, py] = style.backgroundPosition.split(' ').map(v => v.endsWith('%') ? parseFloat(v) / 100 : 0);
            rect(x + (r.width - w) * px, y + (r.height - h) * py, w, h, line[1]);
        }
        for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
            const width = parseFloat(style[`border${side}Width`]);
            if (!width || style[`border${side}Style`] === 'none') continue;
            const color = style[`border${side}Color`];
            if (side === 'Top') rect(x, y, r.width, width, color);
            if (side === 'Bottom') rect(x, y + r.height - width, r.width, width, color);
            if (side === 'Left') rect(x, y, width, r.height, color);
            if (side === 'Right') rect(x + r.width - width, y, width, r.height, color);
        }
    }
    // Texte: links an ihrer Stelle, auf ihrer Grundlinie (an der Marke davor).
    for (const {node, mark} of marks.texts) {
        const parent = /** @type {HTMLElement} */ (node.parentElement);
        const style = getComputedStyle(parent);
        // Ohne Leerraum an den Enden (im HTML zusammengefallen, in der SVG stünde er da).
        const start = node.data.search(/[^\s​]/);
        const text = node.data.slice(start).replace(/[\s​]+$/, '');
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        const r = range.getBoundingClientRect();
        if (!r.width) continue;
        const baseline = mark.getBoundingClientRect().top + (shift.get(parent) ?? 0);
        parts.push(`<text x="${num(r.left - box.left)}" y="${num(baseline - box.top)}" font-family="${
            escapeHtml(style.fontFamily)}" font-size="${style.fontSize}" font-weight="${style.fontWeight}" font-style="${
            style.fontStyle}" fill="${style.color}" xml:space="preserve">${escapeHtml(text)}</text>`);
    }
    const size = px => pageWidth ? `${num(px / pageWidth * 100)}cqw` : `${num(px)}px`;
    // Breite der Saitenbeschriftung (Picking Patterns): Auf dem Blatt steht sie links über, zentriert wird das Raster
    // (css/player.css .ls-patterns-row .pgrid-svg).
    const label = table.querySelector('td.pgrid-label')?.getBoundingClientRect().width ?? 0;
    return `<svg class="pgrid-svg ${escapeHtml(table.className)}" viewBox="0 0 ${num(box.width)} ${num(box.height)
        }" style="display:block; width:${size(box.width)}; height:auto; overflow:visible${
        label ? `; --pgrid-label:${size(label)}` : ''}" role="img"${data(table)
        } xmlns="http://www.w3.org/2000/svg">${hits.join('')}<g pointer-events="none">${parts.join('')}</g></svg>`;
}


// --------------------------------------------------------------------------------------------------------------------
// Tabs von alphaTab
// --------------------------------------------------------------------------------------------------------------------
//
// Tabs auf dem Leadsheet, gezeichnet von alphaTab.
//
// Ablauf: alphaTab zeichnet die Takte einer Spur (display.startBar/barCount, nur Tab mit Notenhälsen) in einen
// unsichtbaren Behälter fester Breite. Das Ergebnis, mehrere SVG-Stücke, wird zu einer SVG mit viewBox
// zusammengesetzt. So skaliert die Tab mit der Breite der Seite (Vorschau und Druck haben verschiedene Breiten,
// siehe printLeadsheet()) und lässt sich als fertiges HTML kopieren. Die Stücke bleiben, wie alphaTab sie liefert.
//
// - Zusammenfassen (tabUnits()): Wiederholte Blöcke stehen einmal zwischen Wiederholungszeichen. Dazu
//   werden in einer Kopie der Noten die wiederholten Takte gelöscht und die Zeichen gesetzt. Die Taktnummern stimmen
//   in der Kopie nicht mehr und werden ausgeblendet; die Spielfolge steht in Worten in der Überschrift der Tab-Stelle.
// - Zählzeiten: Die kennt alphaTab nicht. Sie stehen als Text unter jeder Zeile, an den Stellen, an denen alphaTab
//   die Schläge gezeichnet hat (boundsLookup), dazwischen gleichmäßig verteilt. Sie zeigen auch den Unterschied
//   zwischen Halber und Viertel, die in den Notenhälsen der Tab (ohne Notenkopf) gleich aussehen.
//
// Zeichnen dauert etwa 0,2 s je Zeichnung; fertige Zeichnungen werden gemerkt, solange die Noten dieselben sind.
//
// --------------------------------------------------------------------------------------------------------------------

/**
 * Was gezeichnet wird: Takte from bis to einer Spur (Name wie in SheetTab oder Index).
 * @typedef {{from: number, to: number, track: string | number}} TabRange
 */

/**
 * Darstellung einer Zeichnung.
 * @typedef {Object} TabOptions
 * @property {boolean} [compact] Wiederholungen zusammenfassen (Leadsheet)
 * @property {boolean} [counts] Zählzeiten unter den Zeilen
 * @property {boolean} [chords] Akkordnamen über den Zeilen, aus allen Spuren (mergeChords())
 * @property {boolean} [lyrics] Liedtext unter den Zeilen, aus der Textspur (lyricsTrack())
 * @property {number} [barsPerRow] Takte pro Zeile (Sheet.barsPerRow, tabRowBreaks()); 0 ohne
 * @property {number} [scale] größte Größe der Zeichnung (eine aus TAB_SCALES, fillSheetTabs()); ohne Angabe 1
 */

const VENDOR_URL = new URL('../../vendor/alphatab/', import.meta.url).href;

/**
 * Breite, in der alphaTab zeichnet (px). Sie bestimmt, wie groß die Bundzahlen im Verhältnis zur Seite sind (die
 * Tab füllt immer die Breite): 13 px Schrift auf 800 px sind rund 1,6 % der Breite, etwas kleiner als der Text
 * des Blatts bei 12 pt, so passen meist vier Takte in eine Zeile.
 */
const RENDER_WIDTH = 800;

/** Zusätzlicher Abstand unter jeder Zeile für die Zählzeiten (px in der Zeichnung). */
const COUNT_SPACE = 17;

/** Kleinster Abstand zweier Zählzeiten (px in der Zeichnung); enger stehen in dem Takt nur die Schlagzahlen. */
const COUNT_MIN_GAP = 12;

/** Zusätzlicher Abstand der Zählzeiten unter der Tab, wenn darüber der Liedtext steht (sonst berühren sie sich). */
const LYRICS_COUNT_GAP = 6;

/** Angaben über den Noten, die auf der Tab-Stelle nichts verloren haben (stehen im Kopf des Blatts). */
const HIDDEN_ELEMENTS = ['ScoreTitle', 'ScoreSubTitle', 'ScoreArtist', 'ScoreAlbum', 'ScoreWords', 'ScoreMusic',
    'ScoreWordsAndMusic', 'ScoreCopyright', 'GuitarTuning', 'ChordDiagrams', 'EffectCapo', 'TrackNames', 'EffectMarker',
    'EffectTempo', 'EffectLyrics', 'EffectDynamics'];

/** Schrift für Texte in der Tab (Akkordnamen, Taktnummern) wie im Player. */
const TEXT_FONT = '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

/**
 * Größen, in denen eine Tab mit Takten pro Zeile der Reihe nach versucht wird, bis jede Zeile so viele Takte hat
 * (SheetTabs.draw()). Kleiner wären Bundzahlen und Akkordnamen im Druck kaum noch zu lesen.
 */
const TAB_SCALES = [1, .9, .8, .7];

/**
 * Abstand zwischen den Angaben über der Tab (Akkordname, Anschlag, Text) in px, wie im Player (EFFECT_GAP in
 * pages/player.js); mit der Vorgabe von alphaTab (2) stieß der Akkordname an das Abschlagzeichen.
 */
const TAB_EFFECT_GAP = 8;

/** Höchste Wartezeit auf eine Zeichnung. */
const RENDER_TIMEOUT = 15000;

/**
 * Löst Bögen, die über den Rand des gezeichneten Bereichs hinausgehen: Haltebögen, Hammer-on/Pull-off und
 * Bindebögen, deren anderes Ende vor dem ersten oder hinter dem letzten Takt liegt. alphaTab 1.8.4 bricht sonst
 * beim Zeichnen ab ("Cannot read properties of null (reading 'staff')"), weil es das Ende außerhalb des Bereichs
 * nicht findet. Eine angebundene Note am Anfang steht dann als gewöhnliche Note da.
 * @param {Score} score Noten (eine Kopie nur fürs Zeichnen)
 * @param {number} track Index der Spur
 * @param {number} from erster gezeichneter Takt
 * @param {number} to letzter gezeichneter Takt
 * @returns {void}
 */
function cutEdgeArcs(score, track, from, to) {
    const barOf = note => note.beat.voice.bar.index;
    const outside = note => !!note && (barOf(note) < from || barOf(note) > to);
    for (const staff of score.tracks[track].staves) for (const index of new Set([from, to])) {
        for (const voice of staff.bars[index]?.voices ?? []) for (const beat of voice.beats) {
            if (outside(beat.effectSlurOrigin?.notes[0])) beat.effectSlurOrigin = null;
            if (outside(beat.effectSlurDestination?.notes[0])) {
                beat.effectSlurDestination = null;
                beat.isEffectSlurOrigin = false;
            }
            for (const note of beat.notes) {
                if (note.isTieDestination && (!note.tieOrigin || outside(note.tieOrigin))) {
                    if (note.tieOrigin) note.tieOrigin.tieDestination = null;
                    note.tieOrigin = null;
                    note.isTieDestination = false;
                }
                if (outside(note.tieDestination)) {
                    note.tieDestination.isTieDestination = false;
                    note.tieDestination.tieOrigin = null;
                    note.tieDestination = null;
                }
                if (outside(note.hammerPullOrigin)) {
                    note.hammerPullOrigin.isHammerPullOrigin = false;
                    note.hammerPullOrigin.hammerPullDestination = null;
                    note.hammerPullOrigin = null;
                }
                if (outside(note.hammerPullDestination)) {
                    note.hammerPullDestination.hammerPullOrigin = null;
                    note.hammerPullDestination = null;
                    note.isHammerPullOrigin = false;
                }
                if (outside(note.slurOrigin)) {
                    note.slurOrigin.slurDestination = null;
                    note.slurOrigin = null;
                    note.isSlurDestination = false;
                }
                if (outside(note.slurDestination)) {
                    note.slurDestination.isSlurDestination = false;
                    note.slurDestination.slurOrigin = null;
                    note.slurDestination = null;
                }
                if (outside(note.effectSlurOrigin)) note.effectSlurOrigin = null;
                if (outside(note.effectSlurDestination)) {
                    note.effectSlurDestination = null;
                    note.isEffectSlurOrigin = false;
                }
            }
        }
    }
}

/**
 * Holt Akkorde und Liedtext in die gezeichnete Spur, denn alphaTab zeigt nur die der Spur selbst: je Akkord (aus
 * allen Spuren, mergeChords()) bzw. Silbe (aus der Textspur, lyricsTrack()) der Schlag der Tab-Spur, der an dieser
 * Stelle klingt (der letzte bis dahin im Takt). Fallen mehrere Akkorde auf denselben Schlag (z. B. eine ganze Pause
 * in der Tab-Spur, Am auf 1 und C auf 4+ in der Rhythmus-Spur), steht dort der erste. Was nicht gewünscht ist, fällt
 * in der Spur weg.
 * @param {Score} score Noten (eine Kopie nur fürs Zeichnen)
 * @param {Track} track gezeichnete Spur
 * @param {number} from erster gezeichneter Takt
 * @param {number} to letzter gezeichneter Takt
 * @param {boolean} chords Akkorde zeigen
 * @param {boolean} lyrics Liedtext zeigen
 * @returns {void}
 */
function borrowChordsAndLyrics(score, track, from, to, chords, lyrics) {
    const staff = track.staves[0];
    const merged = chords ? mergeChords(score) : [];
    const textTrack = lyrics ? lyricsTrack(score) : null;
    // Silben der Textspur, bevor die Tab-Spur (vielleicht dieselbe) ihre verliert.
    const syllables = [];
    for (let i = from; textTrack && i <= to; i++) {
        for (const beat of textTrack.staves[0].bars[i]?.voices[0]?.beats ?? []) {
            const text = beat.lyrics?.[0]?.trim();
            if (text) syllables.push({bar: i, at: beat.playbackStart, text: beat.lyrics[0]});
        }
    }
    const beatAt = (bar, at) => (staff.bars[bar]?.voices[0]?.beats ?? []).filter(b => b.playbackStart <= at).at(-1) ?? null;
    for (let i = from; i <= to; i++) for (const beat of staff.bars[i]?.voices[0]?.beats ?? []) {
        beat.chordId = null;
        beat.lyrics = null;
    }
    let n = 0;
    for (const {tick, chord} of merged) {
        const mb = score.masterBars.find(m => m.index >= from && m.index <= to && m.start <= tick
            && tick < m.start + m.calculateDuration());
        const beat = mb ? beatAt(mb.index, tick - mb.start) : null;
        if (!beat || beat.chordId) continue;
        const id = `sheet${n++}`;
        staff.addChord(id, chord);
        beat.chordId = id;
    }
    for (const {bar, at, text} of syllables) {
        const beat = beatAt(bar, at);
        if (beat) beat.lyrics = [beat.lyrics ? `${beat.lyrics[0]} ${text}` : text];
    }
}

/**
 * Takte einer Tab-Stelle, mit denen eine neue Zeile beginnt: alle max Takte ab ihrem ersten Takt, ohne Rücksicht auf
 * Abschnitte (eine Tab ist ein kurzer Auszug, eine Zeile je Abschnitt kostete Platz). Ein Auftakt am Anfang des Songs
 * zählt nicht mit und steht vorn in der ersten Zeile.
 * @param {Score} score Noten der Zeichnung (SheetTabs.prepare())
 * @param {number} from Index des ersten Takts der Tab
 * @param {number} count Anzahl der Takte
 * @param {number} max Takte pro Zeile
 * @returns {Set<number>} Indizes der Takte
 */
function tabRowBreaks(score, from, count, max) {
    const first = from === 0 && score.masterBars[0]?.isAnacrusis ? 1 : from;
    /** @type {Set<number>} */
    const breaks = new Set();
    for (let i = first + max; i < from + count; i += max) breaks.add(i);
    return breaks;
}

/**
 * Zeichnet Tab-Stellen mit alphaTab und merkt sich die Ergebnisse.
 */
export class SheetTabs {
    /**
     * @param {AlphaTabModule} alphaTab alphaTab-Modul
     */
    constructor(alphaTab) {
        this.alphaTab = alphaTab;

        /** Noten, zu denen die gemerkten Zeichnungen gehören. */
        this.tex = '';

        /** @type {Map<string, string>} Schlüssel (key()) → SVG */
        this.cache = new Map();

        /** Zeichnungen laufen nacheinander (ein Behälter). */
        this.queue = Promise.resolve();
    }

    /**
     * Schlüssel einer Zeichnung.
     * @param {TabRange} tab Takte
     * @param {TabOptions} options Darstellung
     * @returns {string}
     */
    key(tab, options) {
        return JSON.stringify([tab.from, tab.to, tab.track, !!options.compact, !!options.counts, !!options.chords,
            !!options.lyrics, options.barsPerRow ?? 0, options.scale ?? 1]);
    }

    /**
     * Gemerkte Zeichnung, wenn es sie zu diesen Noten gibt.
     * @param {string} tex Noten als alphaTex
     * @param {TabRange} tab Takte
     * @param {TabOptions} options Darstellung
     * @returns {?string} SVG
     */
    cached(tex, tab, options) {
        return tex === this.tex ? this.cache.get(this.key(tab, options)) ?? null : null;
    }

    /**
     * Zeichnet Takte einer Spur.
     * @param {string} tex Noten als alphaTex
     * @param {TabRange} tab Takte
     * @param {TabOptions} [options] Darstellung
     * @returns {Promise<string>} SVG (bzw. ein Hinweis, wenn die Spur fehlt oder alphaTab scheitert)
     */
    render(tex, tab, options = {}) {
        const known = this.cached(tex, tab, options);
        if (known) return Promise.resolve(known);
        const job = this.queue.then(async () => {
            if (tex !== this.tex) {
                this.tex = tex;
                this.cache.clear();
            }
            const again = this.cache.get(this.key(tab, options));
            if (again) return again;
            let svg;
            try {
                svg = await this.draw(tex, tab, options);
            } catch (err) {
                console.error(err);
                svg = `<p class="ls-soft">Die Tab konnte nicht gezeichnet werden (${escapeHtml(err.message)}).</p>`;
            }
            // Nur merken, wenn die Noten inzwischen nicht gewechselt haben.
            if (tex === this.tex) this.cache.set(this.key(tab, options), svg);
            return svg;
        });
        this.queue = job.catch(() => {
        });
        return job;
    }

    /**
     * Noten für die Zeichnung: frisch eingelesen (alphaTab ändert das Modell beim Zeichnen nicht, aber die Kopie für
     * das Zusammenfassen wird umgebaut). Zusammengefasst: wiederholte Takte gelöscht, Wiederholungszeichen gesetzt.
     * @param {string} tex Noten als alphaTex
     * @param {TabRange} tab Takte
     * @param {TabOptions} options Darstellung
     * @returns {?{score: Score, track: number, from: number, count: number, renumbered: boolean}} null ohne Spur mit
     *   Saiten; renumbered: Die Taktnummern stimmen nicht mehr
     */
    prepare(tex, tab, options) {
        const alphaTab = this.alphaTab;
        const compact = !!options.compact;
        let score = parseScore(alphaTab, tex);
        const track = typeof tab.track === 'number' ? score.tracks[tab.track] ?? null : tabTrack(score, tab.track);
        if (!track) return null;
        // Die Spur als Tab, auch wenn sie in den Noten anders gezeigt wird (eine Begleitspur nur mit Schlagnotation
        // hat für alphaTab sonst keine Zeile, es bricht dann ab). Vor dem Schreiben, damit es die Kopie fürs
        // Zusammenfassen übernimmt.
        const asTab = t => t.staves.forEach(staff => {
            staff.showTablature = true;
            staff.showStandardNotation = false;
            staff.showSlash = false;
            staff.showNumbered = false;
        });
        asTab(track);
        const to = Math.min(tab.to, score.masterBars.length - 1);
        borrowChordsAndLyrics(score, track, tab.from, to, !!options.chords, !!options.lyrics);
        const units = compact ? tabUnits(track.staves[0], tab.from, to) : [];
        if (!units.some(u => u.times > 1)) {
            cutEdgeArcs(score, track.index, tab.from, to);
            return {score, track: track.index, from: tab.from, count: to - tab.from + 1, renumbered: false};
        }
        // Von hinten, damit die Indizes davor gültig bleiben. Die Lage der Blöcke in der Kopie: Jeder Block steht
        // einmal da, die folgenden rücken auf.
        const size = u => u.to - u.from + 1;
        let at = tab.from + units.reduce((sum, u) => sum + size(u) * u.times, 0);
        const marks = [];
        for (const u of [...units].reverse()) {
            at -= size(u) * u.times;
            for (let i = at + size(u) * u.times - 1; i >= at + size(u); i--) deleteBar(score, i);
            if (u.times > 1) marks.push({start: at, end: at + size(u) - 1, times: u.times});
        }
        for (const m of marks) {
            score.masterBars[m.start].isRepeatStart = true;
            score.masterBars[m.end].repeatCount = m.times;
        }
        // Über alphaTex, damit das Modell wieder in sich stimmt (Verkettung der Takte, Zeiten).
        score = parseScore(alphaTab, writeScore(alphaTab, score));
        asTab(score.tracks[track.index]);
        const count = units.reduce((sum, u) => sum + size(u), 0);
        cutEdgeArcs(score, track.index, tab.from, tab.from + count - 1);
        return {score, track: track.index, from: tab.from, count, renumbered: true};
    }

    /**
     * Zeichnet mit alphaTab und setzt die Stücke zu einer SVG zusammen, in der Größe options.scale. Mit Takten pro
     * Zeile stehen die Umbrüche nach tabRowBreaks(); passen die Zeilen nicht in die Breite, wird die Tab verkleinert
     * (TAB_SCALES). Die Größe, in der sie so passt, steht an der SVG (data-scale). Passt es auch in der kleinsten
     * Größe nicht, bricht alphaTab in der Größe options.scale selbst um. Wo die oberste Saite der ersten Zeile liegt,
     * steht ebenfalls an der SVG (data-staff, in Einheiten der Zeichnung; alignTabStaffs()).
     * @param {string} tex Noten als alphaTex
     * @param {TabRange} tab Takte
     * @param {TabOptions} options Darstellung
     * @returns {Promise<string>} SVG
     */
    async draw(tex, tab, options) {
        const plan = this.prepare(tex, tab, options);
        if (!plan) return '<p class="ls-soft">Keine Spur mit Saiten.</p>';
        const breaks = options.barsPerRow ? tabRowBreaks(plan.score, plan.from, plan.count, options.barsPerRow) : null;
        const top = options.scale ?? 1;
        /** @type {?{api: import('../../../types/alphatab').AlphaTabApi, host: HTMLElement}} */
        let done = null;
        // Größe, in der die Umbrüche passen; 0, wenn es keine gibt oder sie nirgends passen.
        let fitted = 0;
        try {
            if (breaks) {
                setRowBreaks(plan.score, breaks);
                // Hat auch die letzte Zeile die Takte pro Zeile, geht sie wie die übrigen über die ganze Breite (ein
                // Auftakt am Anfang des Songs zählt nicht mit, wie in tabRowBreaks()).
                const first = plan.from === 0 && plan.score.masterBars[0]?.isAnacrusis ? 1 : plan.from;
                const last = Math.max(first, ...breaks);
                const justify = plan.from + plan.count - last === options.barsPerRow;
                for (const scale of TAB_SCALES.filter(size => size <= top)) {
                    done = await this.drawAt(plan, options, scale, justify);
                    // Jede Zeile beginnt an einem der Umbrüche: alphaTab musste nirgends selbst umbrechen.
                    const systems = (done.api.boundsLookup ?? done.api.renderer.boundsLookup)?.staffSystems ?? [];
                    if (systems.every(system => system.bars[0].index === plan.from || breaks.has(system.bars[0].index))) {
                        fitted = scale;
                        break;
                    }
                    this.release(done);
                    done = null;
                }
                if (!done) setRowBreaks(plan.score, new Set());
            }
            done ??= await this.drawAt(plan, options, top);
            const below = options.lyrics ? LYRICS_COUNT_GAP : 0;
            const svg = this.compose(done.host, options.counts ? this.counts(done.api, below) : '', RENDER_WIDTH, below);
            const first = (done.api.boundsLookup ?? done.api.renderer.boundsLookup)?.staffSystems[0]?.bars[0]?.bars[0];
            const attrs = `${fitted ? ` data-scale="${fitted}"` : ''}${
                first ? ` data-staff="${first.visualBounds.y.toFixed(1)}"` : ''}`;
            return svg.replace('<svg ', `<svg${attrs} `);
        } finally {
            if (done) this.release(done);
        }
    }

    /**
     * Zeichnet die vorbereiteten Takte (prepare()) in einer Größe, in einen eigenen unsichtbaren Behälter.
     * @param {{score: Score, track: number, from: number, count: number, renumbered: boolean}} plan Takte
     * @param {TabOptions} options Darstellung
     * @param {number} scale Größe (1 = wie gewohnt)
     * @param {boolean} [justify] auch die letzte Zeile über die ganze Breite
     * @returns {Promise<{api: import('../../../types/alphatab').AlphaTabApi, host: HTMLElement}>} alphaTab nach dem
     *   Zeichnen und sein Behälter; freigeben mit release()
     */
    async drawAt(plan, options, scale, justify = false) {
        const alphaTab = this.alphaTab;
        const lyrics = !!options.lyrics;
        // Unsichtbar, aber mit Breite: alphaTab zeichnet nur in ein Element, das Platz einnimmt.
        const host = document.createElement('div');
        host.style.cssText = `position:absolute; left:-20000px; top:0; width:${RENDER_WIDTH}px; visibility:hidden;`;
        document.body.append(host);
        const api = new alphaTab.AlphaTabApi(host, {
            core: {fontDirectory: VENDOR_URL + 'font/', enableLazyLoading: false, useWorkers: false},
            display: {
                staveProfile: 'Tab',
                startBar: plan.from + 1,
                barCount: plan.count,
                layoutMode: 'Page',
                scale,
                justifyLastSystem: justify,
                padding: [2, 0],
                effectBandPaddingBottom: TAB_EFFECT_GAP,
                resources: {barNumberColor: plan.renumbered ? '#00000000' : '#666666'},
                ...options.counts ? {systemPaddingBottom: 10 + COUNT_SPACE + (lyrics ? LYRICS_COUNT_GAP : 0)} : {},
            },
            notation: {rhythmMode: 'ShowWithBars'},
        });
        try {
            for (const element of HIDDEN_ELEMENTS) {
                const id = alphaTab.NotationElement[element];
                if (id !== undefined) api.settings.notation.elements.set(id, false);
            }
            if (!options.chords) {
                api.settings.notation.elements.set(alphaTab.NotationElement.EffectChordNames, false);
            }
            if (lyrics) api.settings.notation.elements.set(alphaTab.NotationElement.EffectLyrics, true);
            // Texte in der Schrift der Seite statt Georgia/Arial (wie im Player), Akkordnamen gerade und fett.
            const {Font, FontStyle, FontWeight} = alphaTab.model;
            const fonts = api.settings.display.resources.elementFonts;
            for (const [element, font] of fonts) fonts.set(element, new Font(TEXT_FONT, font.size, font.style, font.weight));
            fonts.set(alphaTab.NotationElement.EffectChordNames, new Font(TEXT_FONT, 13, FontStyle.Plain, FontWeight.Bold));
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Zeitüberschreitung')), RENDER_TIMEOUT);
                api.renderFinished.on(() => {
                    clearTimeout(timer);
                    resolve();
                });
                api.error.on(err => {
                    clearTimeout(timer);
                    reject(err);
                });
                api.renderScore(plan.score, [plan.track]);
            });
        } catch (err) {
            this.release({api, host});
            throw err;
        }
        return {api, host};
    }

    /**
     * Gibt eine Zeichnung von drawAt() frei.
     * @param {{api: import('../../../types/alphatab').AlphaTabApi, host: HTMLElement}} drawn alphaTab und Behälter
     * @returns {void}
     */
    release({api, host}) {
        api.destroy();
        host.remove();
    }

    /**
     * Setzt die Stücke von alphaTab zu einer SVG zusammen, jedes an seinem Platz und unverändert.
     * @param {HTMLElement} host Behälter, in den alphaTab gezeichnet hat
     * @param {string} extra weitere SVG-Elemente (Zählzeiten)
     * @param {number} width Breite der Zeichnung
     * @param {number} [below] zusätzlicher Abstand der Zählzeiten (counts())
     * @returns {string} SVG
     */
    compose(host, extra, width, below = 0) {
        const box = host.getBoundingClientRect();
        let height = 0;
        let inner = '';
        for (const svg of host.querySelectorAll('svg')) {
            const r = svg.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            // Hinweis auf alphaTab in der Fußzeile anzeigen.
            if (svg.textContent.trim() === ATTRIBUTION_TEXT) continue;
            const piece = /** @type {SVGSVGElement} */ (svg.cloneNode(true));
            piece.setAttribute('x', String(r.left - box.left));
            piece.setAttribute('y', String(r.top - box.top));
            piece.setAttribute('width', String(r.width));
            piece.setAttribute('height', String(r.height));
            piece.removeAttribute('style');
            inner += piece.outerHTML;
            height = Math.max(height, r.bottom - box.top);
        }
        if (!inner) throw new Error('alphaTab hat nichts gezeichnet');
        // Die Notenzeichen (Klasse "at") bekommen ihre Schrift bei alphaTab über ein Stylesheet, das nur in dessen
        // Behälter gilt und mit ihm verschwindet. Hier dieselbe Schrift (Bravura, in css/base.css als GbBravura) in der
        // Größe, die alphaTab gesetzt hat.
        const glyph = host.querySelector('svg .at');
        const size = glyph ? getComputedStyle(glyph).fontSize : '34px';
        // Platz für die Zählzeiten unter der letzten Zeile.
        if (extra) height += COUNT_SPACE + below;
        return `<svg class="ls-at-svg" viewBox="0 0 ${width} ${Math.ceil(height)}" role="img" style="--at-glyph:${size}" xmlns="http://www.w3.org/2000/svg">${inner}${extra}</svg>`;
    }

    /**
     * Zählzeiten unter jeder Zeile: je Takt die Zeichen aus countGrid(), an der Stelle ihres Schlags; zwischen zwei
     * gezeichneten Schlägen gleichmäßig nach der Zeit verteilt. Stehen sie in einem Takt enger als COUNT_MIN_GAP,
     * bleiben dort nur die Schlagzahlen.
     * @param {import('../../../types/alphatab').AlphaTabApi} api alphaTab nach dem Zeichnen
     * @param {number} [below] zusätzlicher Abstand unter der Zeile (Platz für den Liedtext darüber)
     * @returns {string} SVG-Elemente
     */
    counts(api, below = 0) {
        const lookup = api.boundsLookup ?? api.renderer.boundsLookup;
        const score = api.score;
        let svg = '';
        for (const system of lookup?.staffSystems ?? []) {
            const y = system.visualBounds.y + system.visualBounds.h + 12 + below;
            for (const masterBar of system.bars) {
                const bar = masterBar.bars[0];
                if (!bar) continue;
                const mb = score?.masterBars[masterBar.index];
                if (!mb) continue;
                const length = mb.calculateDuration();
                // Stützpunkte: Zeit im Takt → x, am Ende der rechte Rand des Takts.
                const points = bar.beats.filter(b => !b.beat.graceType)
                    .map(b => ({t: b.beat.playbackStart, x: b.onNotesX}))
                    .sort((a, b) => a.t - b.t);
                if (!points.length) continue;
                points.push({t: length, x: masterBar.visualBounds.x + masterBar.visualBounds.w});
                const xAt = t => {
                    const k = Math.max(1, points.findIndex(p => p.t > t));
                    const a = points[k - 1];
                    const b = points[k] ?? a;
                    return b.t === a.t ? a.x : a.x + (b.x - a.x) * (t - a.t) / (b.t - a.t);
                };
                // Ein Auftakt ist das Ende eines vollen Takts: gezählt wird ab seiner Stelle darin (z. B. "2 +").
                const full = mb.calculateDuration(false);
                const offset = full - length;
                const grid = countGrid(mb, points.slice(0, -1).map(p => p.t + offset));
                const labels = countLabels(`${mb.timeSignatureNumerator}/${mb.timeSignatureDenominator}`, grid);
                const placed = labels.map((label, i) => ({label, t: i * full / labels.length - offset}))
                    .filter(c => c.label && c.t >= 0).map(c => ({label: c.label, x: xAt(c.t)}));
                // Zu eng für alle Zeichen (zusammengefasster Takt): nur die Schlagzahlen.
                const tight = placed.some((c, i) => i && c.x - placed[i - 1].x < COUNT_MIN_GAP);
                for (const {label, x} of placed) {
                    if (tight && !/\d/.test(label)) continue;
                    svg += `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" class="ls-at-count">${label}</text>`;
                }
            }
        }
        return svg;
    }
}

/**
 * Zeichnet Noten mit alphaTab als SVG: Notensystem mit Schlüssel und Vorzeichen, darunter die Tab. Für kleine
 * Vorschauen im Editor (Dialog "Transponieren"); gezeichnet wird die erste Spur in einer Zeile (ohne Umbruch).
 * @param {AlphaTabModule} alphaTab alphaTab-Modul
 * @param {Score} score Noten
 * @param {number} width Breite des Behälters in px (die Zeichnung ist so breit wie die Noten)
 * @returns {Promise<string>} SVG (bzw. ein Hinweis, wenn alphaTab scheitert)
 */
export async function renderMiniScore(alphaTab, score, width) {
    // Unsichtbar, aber mit Breite: alphaTab zeichnet nur in ein Element, das Platz einnimmt.
    const host = document.createElement('div');
    host.style.cssText = `position:absolute; left:-20000px; top:0; width:${width}px; visibility:hidden;`;
    document.body.append(host);
    const api = new alphaTab.AlphaTabApi(host, {
        core: {fontDirectory: VENDOR_URL + 'font/', enableLazyLoading: false, useWorkers: false},
        display: {
            staveProfile: 'ScoreTab', layoutMode: 'Horizontal', scale: 0.5, padding: [2, 0],
            resources: {barNumberColor: '#00000000'}
        },
        notation: {rhythmMode: 'ShowWithBars'},
    });
    try {
        for (const element of HIDDEN_ELEMENTS) {
            const id = alphaTab.NotationElement[element];
            if (id !== undefined) api.settings.notation.elements.set(id, false);
        }
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Zeitüberschreitung')), RENDER_TIMEOUT);
            api.renderFinished.on(() => {
                clearTimeout(timer);
                resolve();
            });
            api.error.on(err => {
                clearTimeout(timer);
                reject(err);
            });
            api.renderScore(score, [0]);
        });
        // Alles in einer Zeile: Die Breite ist die des Inhalts (nicht der Behälter).
        const left = host.getBoundingClientRect().left;
        const used = Math.ceil(Math.max(0, ...[...host.querySelectorAll('svg')].map(svg => svg.getBoundingClientRect().right - left)));
        // Mit fester Größe (Breite und Höhe der Zeichnung): Sie wächst nicht, wenn der Platz größer ist als die Noten.
        return new SheetTabs(alphaTab).compose(host, '', Math.max(used, 1))
            .replace(/<svg class="ls-at-svg" viewBox="0 0 (\d+) (\d+)"/, (all, w, h) => `${all} width="${w}" height="${h}" style="width:${w}px; height:${h}px"`);
    } catch (err) {
        console.error(err);
        return `<p class="ls-soft">Die Vorschau konnte nicht gezeichnet werden (${escapeHtml(err.message)}).</p>`;
    } finally {
        api.destroy();
        host.remove();
    }
}

/**
 * Schneidet die Zeichnung einer Tab auf ihren Inhalt zu und gibt ihrer Taktfolge (.ls-tab) die passende Breite in
 * Prozent der Zeile: alphaTab zeichnet über die ganze Breite, eine kurze Tab steht links. So stehen kurze Tabs
 * nebeneinander, solange Platz ist (css/player.css .ls-tabs), im selben Maßstab wie über die ganze Breite.
 * @param {HTMLElement} slot Platzhalter mit der Zeichnung (fillSheetTabs())
 * @returns {void}
 */
function fitTabWidth(slot) {
    const svg = slot.querySelector('svg.ls-at-svg');
    const [, , width, height] = (svg?.getAttribute('viewBox') ?? '').split(' ').map(Number);
    if (!svg || !width) return;
    // Rechter Rand des Inhalts: was alphaTab gezeichnet hat (getBBox(), die Stücke sind so breit wie die Zeile) und
    // die Zählzeiten. Nur messbar, solange die Seite zu sehen ist; sonst bleibt die Tab über die ganze Breite.
    let right = 0;
    for (const piece of /** @type {NodeListOf<SVGGraphicsElement>} */ (svg.querySelectorAll(':scope > svg, :scope > text'))) {
        const box = piece.getBBox();
        // Ein Stück (svg) misst in eigenen Koordinaten ab seinem x, eine Zählzeit (text) schon in denen der Zeichnung.
        const offset = piece.tagName === 'svg' ? Number(piece.getAttribute('x') ?? 0) : 0;
        if (box.width) right = Math.max(right, offset + box.x + box.width);
    }
    if (!right || right >= width) return;
    right = Math.ceil(right) + 2;
    svg.setAttribute('viewBox', `0 0 ${right} ${height}`);
    const tab = /** @type {?HTMLElement} */ (slot.closest('.ls-tab'));
    if (!tab) return;
    const share = right / width * 100;
    tab.style.width = `${Math.max(parseFloat(tab.style.width) || 0, share)}%`;
}

/**
 * Füllt die Platzhalter der Tab-Stellen in einem gesetzten Blatt (.ls-at[data-tab][data-from][data-to], siehe
 * renderInstructions() in js/ui/sheetview.js): gemerkte Zeichnungen sofort, die übrigen, sobald alphaTab sie gezeichnet
 * hat. Alle Tabs stehen in derselben Größe: Muss eine verkleinert werden, damit ihre Zeilen die Takte pro Zeile haben
 * (SheetTabs.draw()), werden die übrigen mit demselben Faktor neu gezeichnet.
 * @param {HTMLElement} view Behälter mit den Seiten
 * @param {SheetTabs} tabs Zeichner
 * @param {string} tex Noten als alphaTex
 * @param {Sheet} sheet Angaben für das Leadsheet
 * @returns {Promise<void>} fertig, wenn alle Tab-Stellen stehen
 */
export async function fillSheetTabs(view, tabs, tex, sheet) {
    const options = {
        compact: sheet.layout.compactTabs, counts: sheet.layout.tabCounts,
        chords: sheet.layout.tabChords, lyrics: sheet.layout.tabLyrics, barsPerRow: sheet.barsPerRow
    };
    /** @type {{slot: HTMLElement, tab: TabRange, own: TabOptions}[]} */
    const jobs = [];
    for (const slot of /** @type {NodeListOf<HTMLElement>} */ (view.querySelectorAll('.ls-at[data-tab]'))) {
        const whole = sheet.tabs[Number(slot.dataset.tab)];
        if (!whole) continue;
        // Das Stück der Tab-Stelle, das hier steht (ersetzte Takte teilen sie, tabPieces() in js/lib/sheetmodel.js).
        const tab = /** @type {TabRange} */ ({...whole, from: Number(slot.dataset.from), to: Number(slot.dataset.to)});
        // Eigene Takte pro Zeile der Tab vor denen des Songs.
        jobs.push({slot, tab, own: {...options, barsPerRow: whole.barsPerRow || options.barsPerRow}});
    }
    /**
     * Zeichnet eine Tab-Stelle in der größten Größe scale (gemerkt sofort).
     * @param {{slot: HTMLElement, tab: TabRange, own: TabOptions}} job Tab-Stelle
     * @param {number} scale größte Größe
     * @returns {Promise<void>}
     */
    const fill = async ({slot, tab, own}, scale) => {
        const options = {...own, scale};
        slot.innerHTML = tabs.cached(tex, tab, options) ?? await tabs.render(tex, tab, options);
    };
    const open = jobs.map(job => fill(job, 1));
    useCreditLogos(view);
    // Auch das Bild muss geladen sein, bevor fitTextPages() misst.
    for (const img of view.querySelectorAll('.ls-image img')) {
        open.push(/** @type {HTMLImageElement} */ (img).decode().catch(() => undefined));
    }
    await Promise.all(open);
    // Die kleinste Größe, in der eine Tab ihre Zeilen hält, gilt für alle.
    const sizeOf = job => Number(job.slot.querySelector('svg')?.dataset.scale) || 1;
    const scale = Math.min(1, ...jobs.map(sizeOf));
    await Promise.all(jobs.filter(job => sizeOf(job) !== scale).map(job => fill(job, scale)));
    // Breiten erst jetzt, alle in der endgültigen Größe (eine Tab mit mehreren Stücken nimmt die breiteste).
    for (const {slot} of jobs) /** @type {?HTMLElement} */ (slot.closest('.ls-tab'))?.style.removeProperty('width');
    for (const {slot} of jobs) fitTabWidth(slot);
    alignTabTitles(view);
    alignTabStaffs(view);
}

/**
 * Platz für Überschriften der Tabs je Zeile: Steht in einer Zeile nebeneinanderstehender Tabs keine Überschrift, fällt
 * der freigehaltene Platz weg. Welche Tabs in einer Zeile stehen, zeigt erst das Setzen (gleicher Abstand nach oben).
 * @param {HTMLElement} view Behälter mit den Seiten
 * @returns {void}
 */
function alignTabTitles(view) {
    for (const list of view.querySelectorAll('.ls-tabs')) {
        /** @type {Map<number, HTMLElement[]>} */
        const rows = new Map();
        for (const tab of /** @type {NodeListOf<HTMLElement>} */ (list.querySelectorAll(':scope > .ls-tab'))) {
            rows.set(tab.offsetTop, [...rows.get(tab.offsetTop) ?? [], tab]);
        }
        for (const row of rows.values()) {
            const titled = row.some(tab => tab.querySelector('h4.ls-pattern-h:not(.ls-h-empty)'));
            for (const tab of row) tab.querySelector('h4.ls-h-empty')?.toggleAttribute('hidden', !titled);
        }
    }
}

/**
 * Richtet nebeneinanderstehende Tabs an ihrer obersten Saite aus: Jede Tab ist eine eigene Zeichnung, und alphaTab
 * lässt über den Saiten unterschiedlich viel Platz (z. B. eine Zeile mehr für "sl." über einem Slide). Die höher
 * stehenden rücken nach unten, bis die erste Zeile aller Tabs einer Reihe auf einer Höhe liegt. Nur messbar, solange die
 * Seite zu sehen ist; sonst bleiben sie, wie sie sind.
 * @param {HTMLElement} view Behälter mit den Seiten
 * @returns {void}
 */
function alignTabStaffs(view) {
    for (const list of view.querySelectorAll('.ls-tabs')) {
        /** @type {Map<number, HTMLElement[]>} */
        const rows = new Map();
        for (const tab of /** @type {NodeListOf<HTMLElement>} */ (list.querySelectorAll(':scope > .ls-tab'))) {
            /** @type {?HTMLElement} */ (tab.querySelector('.ls-at'))?.style.removeProperty('padding-top');
            rows.set(tab.offsetTop, [...rows.get(tab.offsetTop) ?? [], tab]);
        }
        for (const row of rows.values()) {
            if (row.length < 2) continue;
            // Lage der obersten Saite je Tab in px auf dem Bildschirm (die Vorschau ist verkleinert: zoom).
            const staffs = row.map(tab => {
                const slot = /** @type {?HTMLElement} */ (tab.querySelector('.ls-at'));
                const svg = slot?.querySelector('svg.ls-at-svg');
                const height = Number((svg?.getAttribute('viewBox') ?? '').split(' ')[3]);
                const box = svg?.getBoundingClientRect();
                if (!slot || !box?.height || !height || !svg.hasAttribute('data-staff')) return null;
                const zoom = slot.getBoundingClientRect().height / slot.offsetHeight;
                return {slot, zoom, top: box.top + Number(svg.getAttribute('data-staff')) * box.height / height};
            });
            if (staffs.some(s => !s?.zoom)) continue;
            const lowest = Math.max(...staffs.map(s => s.top));
            // Innenabstand, kein äußerer: der fiele mit dem der Überschrift darüber zusammen.
            for (const {slot, zoom, top} of staffs) {
                if (lowest - top > 0.1) slot.style.paddingTop = `${((lowest - top) / zoom).toFixed(2)}px`;
            }
        }
    }
}

