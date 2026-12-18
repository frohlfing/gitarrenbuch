/**
 * Leadsheet-Editor der Bearbeitungsseite: links die Eingaben für das Blatt (Patterns, Tab-Stellen, Griffbilder,
 * Links, Hinweise), rechts die Vorschau (ui/sheetview.js). Er arbeitet auf einem Entwurf der Angaben; erst "Anwenden"
 * übernimmt ihn in die Angaben der Bearbeitungsseite (NoteEditor.sheet), als ein Schritt für "Rückgängig", "Abbrechen"
 * verwirft ihn. Gespeichert wird mit den Noten (score.json). Er ändert nur das Blatt, nie die Noten; Tab-Stellen und
 * ersetzte Takte wandern mit, wenn auf der Bearbeitungsseite Takte eingefügt oder gelöscht werden (captureTabs() und
 * remapTabs() in lib/sheetmodel.js).
 */

import {hasStrings, markedTrackName} from '../lib/notation.js';
import {BARS_PER_ROW_MAX, sections, tabTrack, TEXT_BARS_PER_ROW_MAX} from '../lib/sheetmodel.js';
import {
    capoMismatch,
    fillSheetTabs,
    generateLeadsheet,
    layoutLeadsheet,
    fitTextPages,
    gridsToSvg,
    gridToSvg,
    patternGridHtml,
    printLeadsheet,
    sheetChords,
    skippedSections,
    SheetTabs
} from '../ui/sheetview.js';
import {
    formatStep,
    parseStep,
    patternBars,
    patternError,
    patternSlots,
    patternTokens,
    slotCount,
    withAccent
} from '../lib/patterns.js';
import {coverUrl, loadChordCatalog} from '../lib/api.js';
import {buildTextModel} from '../lib/textmodel.js';
import {chordDiagramSvg} from '../ui/chorddiagram.js';
import {closeOverlay} from '../ui/overlay.js';
import {pickPattern} from './patternpick.js';
import {findSong} from '../lib/songs.js';
import {escapeHtml} from '../lib/format.js';
import {svgIcon} from '../ui/icons.js';
import {openUploads} from './uploads.js';

/** Endungen der Bilder, die als Bild auf das Blatt können (Sheet.image). */
const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'];

/** @typedef {import('../lib/patterns.js').Pattern} Pattern */
/** @typedef {import('../lib/patterns.js').PickNote} PickNote */
/** @typedef {import('../lib/sheetmodel.js').Sheet} Sheet */
/** @typedef {import('../../../types/alphatab').model.Track} Track */
/** @typedef {import('../../../types/alphatab').model.Bar} Bar */
/** @typedef {import('../../../types/alphatab').model.Score} Score */

/** Übliche Abschnittsnamen für die Auswahlliste (dazu die des Songs). */
export const SECTION_NAMES = ['Intro', 'Verse', 'Pre-Chorus', 'Chorus', 'Bridge', 'Solo', 'Interlude', 'Outro'];

/** Reihenfolge beim Klicken auf einen Rasterplatz eines Strumming Patterns. */
const STROKE_CYCLE = ['.', 'd', 'u', 'x'];

/** @typedef {import('./patternpick.js').PickedPattern} PickedPattern */

/**
 * Setzt einen gewählten Rhythmus (ein Takt, pickPattern()) in einen Takt eines Patterns über mehrere Takte; die
 * übrigen Takte bleiben. Hat er eine andere Taktart, sind die übrigen Takte danach leer (ohne Akkorde). Bei anderem
 * Raster kommt das Pattern ins feinere: Achtel werden Sechzehntel; Sechzehntel werden nur Achtel, wenn zwischen den
 * Achteln nichts steht (auch kein Akkord), sonst bekommt der gewählte Takt Sechzehntel. Mit Akkorden gewählt, ersetzen
 * sie in diesem Takt die bisherigen.
 * @param {Pattern & {chords?: {slot: number, name: string}[][]}} p Pattern (wird geändert)
 * @param {number} bar Takt im Pattern (0 = erster)
 * @param {PickedPattern} chosen gewählter Rhythmus
 * @returns {void}
 */
function pickIntoBar(p, bar, chosen) {
    const bars = patternBars(p);
    /** @type {(lines: {slot: number, name: string}[][], f: function(number): number) => {slot: number, name: string}[][]} */
    const moveChords = (lines, f) => lines.map(line => line.map(c => ({slot: f(c.slot), name: c.name})));
    let tokens = patternTokens(p);
    let picked = chosen.tokens;
    let pickedChords = chosen.chords ?? null;
    if (chosen.timeSignature !== p.timeSignature) {
        p.timeSignature = chosen.timeSignature;
        p.grid = chosen.grid;
        tokens = [];
        delete p.chords;
    } else if (chosen.grid > p.grid) {
        tokens = tokens.flatMap(t => [t, '.']);
        if (p.chords) p.chords = moveChords(p.chords, slot => slot * 2);
        p.grid = chosen.grid;
    } else if (chosen.grid < p.grid) {
        const coarse = tokens.every((t, i) => i % 2 === 0 || t === '.')
            && (p.chords ?? []).every(line => line.every(c => c.slot % 2 === 0));
        if (coarse) {
            tokens = tokens.filter((_, i) => i % 2 === 0);
            if (p.chords) p.chords = moveChords(p.chords, slot => slot / 2);
            p.grid = chosen.grid;
        } else {
            picked = picked.flatMap(t => [t, '.']);
            if (pickedChords) pickedChords = moveChords(pickedChords, slot => slot * 2);
        }
    }
    const per = slotCount(p.timeSignature, p.grid) ?? picked.length;
    while (tokens.length < per * bars) tokens.push('.');
    tokens.length = per * bars;
    tokens.splice(bar * per, per, ...picked);
    if (p.technique === 'strumming') p.strokes = tokens.join('');
    else p.steps = tokens.join(' ');
    if (!pickedChords) return;
    const from = bar * per;
    const lines = p.chords ?? [];
    p.chords = Array.from({length: Math.max(lines.length, pickedChords.length)}, (_, n) => [
        ...(lines[n] ?? []).filter(c => c.slot < from || c.slot >= from + per),
        ...(pickedChords[n] ?? []).map(c => ({slot: c.slot + from, name: c.name})),
    ].sort((x, y) => x.slot - y.slot));
}

/**
 * Spuren mit Saiten (für Tabs und Patterns).
 * @param {Score} score Noten
 * @param {boolean} [six] nur mit sechs Saiten (Patterns)
 * @returns {import('../../../types/alphatab').model.Track[]}
 */
function stringedTracks(score, six = false) {
    return score.tracks.filter(t => hasStrings(t.staves[0]) && (six ? t.staves[0].tuning.length === 6
        : t.staves[0].tuning.length > 0));
}

/**
 * Ändert ein Pattern nach einem Klick ins Raster der Vorschau: Strumming Patterns wechseln je Klick nichts → ab → auf →
 * gedämpft. Picking Patterns setzen bzw. nehmen den Finger auf dieser Saite. Die Zählzeit schaltet bei einem Anschlag
 * die Betonung (Großbuchstaben), beim Picking Pattern an leerer Stelle die Pause (x).
 * @param {Pattern} pattern Pattern aus dem Formular
 * @param {string} kind angeklickte Zeile: stroke, count oder ein Finger (p, q, i, m, a)
 * @param {number} slot Rasterplatz
 * @returns {string} neuer Text für das Feld "Patterns"
 */
export function editPattern(pattern, kind, slot) {
    const slots = patternSlots(pattern) ?? 0;
    const strum = pattern.technique === 'strumming';
    const tokens = patternTokens(pattern);
    while (tokens.length < slots) tokens.push(strum ? '.' : '.');
    tokens.length = slots;
    const t = tokens[slot] ?? '.';
    if (strum) {
        const lower = t.toLowerCase();
        if (kind === 'stroke') {
            const next = STROKE_CYCLE[(STROKE_CYCLE.indexOf(lower) + 1) % STROKE_CYCLE.length];
            tokens[slot] = t !== lower && next !== '.' ? next.toUpperCase() : next;
        } else if (kind === 'count' && lower !== '.') {
            tokens[slot] = t === lower ? lower.toUpperCase() : lower;
        }
        return tokens.join('');
    }

    /** @type {PickNote[]} */
    let notes = parseStep(t) ?? [];
    if (kind === 'count' && !notes.length) {
        tokens[slot] = t === 'x' ? '.' : 'x';
    } else if (kind === 'count') {
        const accent = !notes.some(n => n.accent);
        tokens[slot] = formatStep(notes.map(n => withAccent(n, accent)));
    } else {
        const accent = notes.some(n => n.accent);
        notes = notes.some(n => n.finger === kind) ? notes.filter(n => n.finger !== kind)
            : [...notes, {finger: kind, string: '', accent}];
        tokens[slot] = formatStep(notes);
    }
    return tokens.join(' ');
}

/**
 * Rückt bei Patterns über mehrere Takte Feld und "…" jedes Takts unter seinen Takt: das erste an den ersten
 * Rasterplatz, jedes weitere an den Taktstrich davor (pgrid-bar; gemessen, solange das Raster noch eine Tabelle ist).
 * Reicht der Platz nicht, folgt es direkt auf das vorige.
 * @param {HTMLElement} list Eingaben des Leadsheet-Editors
 * @returns {void}
 */
function alignBarFields(list) {
    for (const card of list.querySelectorAll('.els-pattern')) {
        const pairs = /** @type {HTMLElement[]} */ ([...card.querySelectorAll('.els-pattern-bar')]);
        if (pairs.length < 2) continue;
        const counts = card.querySelector('table.pgrid .pgrid-count');
        if (!counts) continue;
        const starts = [counts.querySelector('td:not(.pgrid-label)'), ...counts.querySelectorAll('td.pgrid-bar')];
        pairs.forEach((pair, b) => {
            const start = starts[b];
            if (!start) return;
            const gap = start.getBoundingClientRect().left - pair.getBoundingClientRect().left;
            if (gap > 0) pair.style.marginLeft = `${gap}px`;
        });
    }
}

/**
 * Setzt den Mülleimer jeder Akkordzeile unter den Mülleimer des Patterns (mittig darunter), wie breit das Raster auch
 * ist. Die Bedienelemente liegen nach gridToSvg() absolut über der SVG.
 * @param {HTMLElement} list Eingaben des Leadsheet-Editors
 * @returns {void}
 */
function alignChordRemove(list) {
    for (const card of list.querySelectorAll('.els-pattern')) {
        const remove = card.querySelector('[data-ls-action="patternRemove"]')?.getBoundingClientRect();
        if (!remove) continue;
        for (const button of /** @type {NodeListOf<HTMLElement>} */ (card.querySelectorAll('.pgrid-box [data-ls-action="patternChordRemove"]'))) {
            const box = button.offsetParent?.getBoundingClientRect();
            if (!box) continue;
            button.style.left = `${remove.left + remove.width / 2 - box.left - button.offsetWidth / 2}px`;
        }
    }
}

/**
 * Leadsheet-Editor eines NoteEditor.
 */
export class LeadsheetTab {
    /**
     * @param {import('../pages/editor.js').NoteEditor} editor Bearbeitungsseite
     */
    constructor(editor) {
        this.editor = editor;

        /**
         * Akkord-Katalog (Standardgriffe, für die Regel der Griffbilder), null bis geladen bzw. ohne.
         * @type {?import('../lib/chords.js').ChordCatalog}
         */
        this.chordCatalog = null;

        /**
         * Gewählter Reiter links: Seite, Akkorde, Strumming, Picking oder Tabulatur.
         * @type {'page'|'chords'|'strumming'|'picking'|'tabs'}
         */
        this.listTab = 'page';

        /**
         * Entwurf der Angaben, solange der Leadsheet-Editor offen ist (begin()); null sonst.
         * @type {?Sheet}
         */
        this.draft = null;

        /** Zeitgeber für die Vorschau beim Tippen in einem Feld (typing()). */
        this.typingTimer = 0;

        /** Zeitgeber für die Vorschau beim Tippen der Anmerkung. */
        this.instructionsTimer = 0;
    }

    /**
     * Inhalt des Leadsheet-Editors (editor.js), null, solange er nicht zu sehen ist.
     * @returns {?HTMLElement}
     */
    get tab() {
        return /** @type {?HTMLElement} */ (document.querySelector('.dialog .etab-leadsheet'));
    }

    /**
     * Beginnt einen Entwurf: eine Kopie der Angaben der Bearbeitungsseite (beim Öffnen des Leadsheet-Editors).
     * @returns {void}
     */
    begin() {
        this.draft = structuredClone(this.editor.sheet);
    }

    /**
     * Ändert den Entwurf und zeichnet neu. In die Angaben der Bearbeitungsseite kommt er erst mit "Anwenden".
     * @param {function(Sheet): *} fn Änderung; darf den Entwurf direkt ändern
     * @returns {void}
     */
    change(fn) {
        if (!this.draft) return;
        fn(this.draft);
        this.render();
    }

    /**
     * Ändert den Entwurf aus einem Textfeld und zeichnet nur die Vorschau neu: Das Feld zeigt den Wert schon, und eine
     * neu gezeichnete Liste schluckte den Klick ins nächste Feld (change kommt erst, wenn der Fokus schon weg ist).
     * @param {function(Sheet): *} fn Änderung; darf den Entwurf direkt ändern
     * @returns {void}
     */
    changeText(fn) {
        if (!this.draft) return;
        fn(this.draft);
        void this.renderPreview();
    }

    /**
     * "Anwenden": übernimmt den Entwurf als einen Schritt für "Rückgängig" und schließt den Leadsheet-Editor.
     * @returns {void}
     */
    commit() {
        const draft = this.draft;
        if (!draft) return;
        // Leere Akkordzeilen fallen weg.
        for (const p of draft.patterns) {
            if (p.chords) p.chords = p.chords.filter(line => line.length);
            if (!p.chords?.length) delete p.chords;
        }
        this.editor.changeSheet(sheet => Object.assign(sheet, structuredClone(draft)));
        this.draft = null;
        closeOverlay();
    }

    /**
     * "Abbrechen": verwirft den Entwurf und schließt den Leadsheet-Editor.
     * @returns {void}
     */
    cancel() {
        this.draft = null;
        closeOverlay();
    }

    /**
     * Lädt den Akkord-Katalog und zeichnet danach neu.
     * @returns {Promise<void>}
     */
    async loadCatalog() {
        this.chordCatalog = await loadChordCatalog().catch(() => null);
        this.render();
    }

    /**
     * Zeichnet Eingaben und Vorschau neu.
     * @returns {void}
     */
    render() {
        this.renderList();
        void this.renderPreview();
    }

    /**
     * Zeichnet die Eingaben links neu (nicht, während in einem ihrer Felder geschrieben wird).
     * @returns {void}
     */
    renderList() {
        const ed = this.editor;
        const list = /** @type {?HTMLElement} */ (this.tab?.querySelector('.els-list'));
        if (!list || !ed.score || !this.draft || list.contains(document.activeElement)
            && document.activeElement.matches('input, select, textarea')) return;
        const score = ed.score;
        const sheet = this.draft;
        const button = (action, k, label, title, disabled = false) => `
            <button type="button" class="ebtn" data-ls-action="${action}" data-ls-index="${k}" title="${title}" aria-label="${title}"${disabled ? ' disabled' : ''}>
                ${label}
            </button>
        `;
        // Patterns als Karten zum direkten Bearbeiten (alle kommen aufs Blatt, in dieser Reihenfolge): Überschrift frei,
        // daneben ↑/↓ (Reihenfolge innerhalb der Technik) und Entfernen, Raster zum Anklicken, Akkordzeilen über dem
        // Raster, Anschläge als Text; "…" wählt einen Rhythmus aus dem Song, "+ Akkordzeile" steht rechts. Ein Pattern über zwei Takte hat je Takt ein Feld und ein "…" (data-ls-bar), jedes
        // Paar unter seinem Takt (alignBarFields()).
        const patternsOf = technique => sheet.patterns.map((p, k) => {
            if (p.technique !== technique) return '';
            // Stelle unter den Patterns derselben Technik (für ↑/↓).
            const same = sheet.patterns.flatMap((q, i) => q.technique === technique ? [i] : []);
            const at = same.indexOf(k);
            const strum = technique === 'strumming';
            const bars = patternBars(p);
            const per = slotCount(p.timeSignature, p.grid) ?? 0;
            const tokens = patternTokens(p);
            const help = strum ? 'Anschläge: d ab, u auf, x gedämpft, . nichts; groß = betont'
                : 'Fingersatz: p, q Daumen, i, m, a; . klingen lassen, x Pause; groß = betont';
            const fields = Array.from({length: bars}, (_, b) => {
                const own = bars > 1 && per ? tokens.slice(b * per, (b + 1) * per) : tokens;
                const of = bars > 1 ? ` (Takt ${b + 1})` : '';
                return `
                        <span class="els-pattern-bar">
                          <input type="text" class="els-pattern-tokens els-tokens-${technique}${bars > 1 ? ' els-tokens-bar' : ''}"
                            data-ls="patternTokens" data-ls-index="${k}" data-ls-bar="${b}"
                            value="${escapeHtml(own.join(strum ? '' : ' '))}" spellcheck="false" aria-label="${help}${of}">
                          <button type="button" class="ebtn" data-ls-action="patternPick" data-ls-index="${k}"
                            data-ls-bar="${b}" title="Rhythmus aus dem Song wählen${of}"
                            aria-label="Rhythmus aus dem Song wählen${of}">…</button>
                        </span>`;
            }).join('');
            const chordLine = `<button type="button" class="ebtn ebtn-text els-chordline" data-ls-action="patternChordLine"
                data-ls-index="${k}" title="Eine Zeile für Akkorde über dem Raster">+ Akkordzeile</button>`;
            return `
                <div class="els-pattern" data-ls-pattern="${k}">
                    <div class="els-pattern-row">
                        <input type="text" class="els-pattern-when" data-ls="patternWhen" data-ls-index="${k}"
                          value="${escapeHtml(p.when)}" placeholder="Überschrift"
                          aria-label="Überschrift auf dem Blatt">
                        ${button('patternUp', k, '↑', 'Pattern nach oben', at === 0)}
                        ${button('patternDown', k, '↓', 'Pattern nach unten', at === same.length - 1)}
                        ${button('patternRemove', k, svgIcon('trash'), 'Pattern entfernen')}
                    </div>
                    <div class="els-grid">${patternGridHtml(p, true, false, p.chords ?? [], true)}</div>
                    <div class="els-pattern-row">
                        ${fields}${chordLine}
                    </div>
                </div>
            `;
        }).join('');

        /**
         * Inhalt des Reiters Strumming bzw. Picking: die Patterns, darunter die Knöpfe für ein neues in Achteln, über
         * zwei Takte in Achteln oder in Sechzehnteln.
         * @param {'strumming'|'picking'} technique Technik
         * @returns {string} HTML
         */
        const patternPanel = technique => {
            const label = technique === 'strumming' ? 'Strumming' : 'Picking';
            const list = patternsOf(technique);
            const add = (grid, text, bars = 1) => `<button type="button" class="ebtn ebtn-text" data-ls-action="patternAdd"
                data-ls-technique="${technique}" data-ls-grid="${grid}" data-ls-bars="${bars}"
                title="Neues ${label} Pattern ${bars > 1 ? `über ${bars} Takte ` : ''}in ${text}">+ ${bars > 1 ? `${bars} ` : ''}${text}</button>`;
            return `
      ${list.trim() ? `<div class="els-patterns">${list}</div>` : ''}
      <div class="ebar-actions">${add(8, 'Achteln')}${add(8, 'Achteln', 2)}${add(16, 'Sechzehnteln')}</div>`;
        };
        const patternCount = technique => sheet.patterns.filter(p => p.technique === technique).length;
        const tracks = stringedTracks(score);
        const count = score.masterBars.length;
        const tabs = sheet.tabs.map((tab, k) => {
            const known = tracks.some(t => t.name === tab.track);
            const number = (field, value, label) => `<input type="number" min="1" max="${count}" value="${value + 1}" data-ls="${field}" data-ls-index="${k}" aria-label="${label}" class="els-num">`;
            return `
                <div class="els-tab">
                    <div class="els-tab-row">
                        <input type="text" class="els-tab-label" data-ls="tabLabel" data-ls-index="${k}" value="${escapeHtml(tab.label)}"
                          placeholder="Überschrift, z. B. Intro" aria-label="Überschrift über der Tab">
                        ${button('tabRemove', k, svgIcon('trash'), 'Taktfolge entfernen')}
                    </div>
                    <div class="els-tab-row">
                        ${number('tabFrom', tab.from, 'Erster Takt')}<span>–</span>${number('tabTo', tab.to, 'Letzter Takt')}
                    <select data-ls="tabTrack" data-ls-index="${k}" aria-label="Spur">
                        ${tracks.map(t => `<option value="${escapeHtml(t.name)}"${t.name === tab.track ? ' selected' : ''}>
                        ${escapeHtml(markedTrackName(t))}</option>`).join('')}
                        ${known ? '' : `<option value="${escapeHtml(tab.track)}" selected>${escapeHtml(tab.track || '–')} (fehlt)
                        </option>`}
                    </select>
                    <label class="els-tab-per-row" title="Takte pro Zeile in dieser Tabulatur (Auftakt ausgenommen)">
                        <span>Takte pro Zeile</span>
                        <input type="number" min="1" max="${BARS_PER_ROW_MAX}" data-ls="tabPerRow" data-ls-index="${k}"
                          value="${tab.barsPerRow ?? ''}" placeholder="${sheet.barsPerRow || 'auto'}" class="els-num">
                    </label>
                    </div>
                    <input type="text" class="els-tab-subtitle" data-ls="tabSubtitle" data-ls-index="${k}"
                      value="${escapeHtml(tab.subtitle ?? '')}" placeholder="Untertitel, z. B. 2 mal spielen"
                      aria-label="Untertitel unter der Taktfolge">
                </div>
            `;
        }).join('');
        const chords = sheetChords(score, sheet, this.chordCatalog).map(c => `
            <label class="els-chord${c.shown ? '' : ' els-off'}">
            ${chordDiagramSvg(c.name, c.grip)}
            <input type="checkbox" data-ls="chordShown" data-ls-chord="${escapeHtml(c.name)}"${c.shown ? ' checked' : ''} aria-label="Griffbild ${escapeHtml(c.name)} auf dem Blatt">
            </label>
        `).join('');
        const youtube = findSong(ed.player.slug)?.sources?.youtube ?? '';
        const links = sheet.links.map((link, k) => `
            <div class="els-link">
                <input type="text" data-ls="linkLabel" data-ls-index="${k}" value="${escapeHtml(link.label)}" placeholder="Untertitel" aria-label="Untertitel" class="els-link-label">
                <input type="url" data-ls="linkUrl" data-ls-index="${k}" value="${escapeHtml(link.url)}" placeholder="https://…" aria-label="Adresse" class="els-link-url">
                ${button('linkRemove', k, svgIcon('trash'), 'Link entfernen')}
            </div>
        `).join('');
        // Layout: Kontrollkästchen, gespeichert in den Angaben (das Blatt passt sich nicht von allein an).
        const check = (key, label, title) => `
            <label class="efield-check" title="${title}">
                <input type="checkbox" data-ls="layout" data-ls-key="${key}"${sheet.layout[key] ? ' checked' : ''}> ${label}
            </label>
        `;
        const layout = `
            <div class="els-layout">
                ${check('twoPages', 'Auf 2 Seiten drucken', 'Seite 1 Spielanleitung, Seite 2 Text & Akkorde; sonst alles auf einer')}
                ${check('columns', 'Text zweispaltig', 'Text & Akkorde in zwei Spalten')}
                ${check('mergeSections', 'Abschnitte mit "-/-" kürzen', 
                    'Bei Abschnitte mit gleichen Namen wird nur der erste vollständig gezeigt,\n' +
                         'die restlichen werden mit -/- gekürzt. Hiervon ausgenommen sind durchnummerierte Abschnitte.')}
            </div>
        `;
        // Kommentar zu jedem gekürzten Abschnitt, der anders heißt als der ausgeschriebene.
        const skipped = skippedSections(score, sheet).map(s => `
            <label class="els-skip"><span>${escapeHtml(s.name)}</span>
                <input type="text" data-ls="sectionNote" data-ls-section="${escapeHtml(s.name)}" value="${
                    escapeHtml(sheet.sectionNotes[s.name] ?? '')}" placeholder="Hinweis"
                  aria-label="Kommentar zu ${escapeHtml(s.name)} (steht hinter -/-)">
            </label>
        `).join('');
        // Je Teil ein Reiter; nur sein Inhalt rollt, die Liste selbst nicht (sonst zwei Scrollleisten übereinander).
        const panels = {
            page: ['Seite', () => `
      <h4>Anmerkung</h4>
      <textarea data-ls="instructions" rows="3" spellcheck="true" aria-label="Anmerkung" placeholder="Markdown"
        title="# Überschrift, **fett**, *kursiv*, - Aufzählung, 1. Liste, [Link](https://…)"
        >${escapeHtml(sheet.instructions)}</textarea>
      <h4>QR-Code</h4>
      ${links}
      <div class="ebar-actions">
        <button type="button" class="ebtn ebtn-text" data-ls-action="linkAdd">+ Link</button>
        ${youtube && !sheet.links.some(l => l.url === youtube) ? `<button type="button" class="ebtn ebtn-text"
          data-ls-action="linkYoutube" title="${escapeHtml(youtube)}">+ YouTube-Link aus den Stammdaten</button>` : ''}
      </div>
      <h4>Bild</h4>
      ${sheet.image ? `<div class="els-image">
        <div class="els-image-row">
            <input type="text" data-ls="imageCaption" value="${escapeHtml(sheet.image.caption ?? '')}"
              placeholder="Untertitel" aria-label="Untertitel unter dem Bild" class="els-link-label">
            <input type="text" class="els-image-name" value="${escapeHtml(sheet.image.file)}" readonly
              title="${escapeHtml(sheet.image.file)}" aria-label="Datei des Bilds">
            <label class="els-image-width" title="Maximale Bildbreite">
                <input type="number" data-ls="imageWidth" min="10" max="100" step="5" value="${sheet.image.width}"
                  aria-label="Maximale Bildbreite">%</label>
            ${button('imageRemove', 0, svgIcon('trash'), 'Bild entfernen')}
        </div>
      </div>` : `<div class="ebar-actions">
        <button type="button" class="ebtn ebtn-text" data-ls-action="imageAdd"
          title="Ein Bild aus den Uploads als Lückenfüller auf Seite 1 vor dem Liedtext">+ Bild</button>
      </div>`}
      <h4>Liedtext</h4>
      <label class="els-text-per-row" title="Takte pro Zeile in Abschnitten ohne Text (Intro, Solo), Auftakt ausgenommen; ohne Angabe wie Takte pro Zeile">
          <span>Takte ohne Text pro Zeile</span>
          <input type="number" min="1" max="${TEXT_BARS_PER_ROW_MAX}" data-ls="textPerRow"
            value="${sheet.textBarsPerRow || ''}" placeholder="${sheet.barsPerRow || 8}" class="els-num">
      </label>
      ${layout}
      ${skipped ? `<h4>Gekürzte Abschnitte</h4><div class="els-skips">${skipped}</div>` : ''}`],
            chords: ['Akkorde', () => `
      ${chords ? `<div class="els-chords">${chords}</div>` : '<p class="efield-hint">Der Song hat keine Akkorde mit '
            + 'Griff.</p>'}`],
            strumming: [`Strumming${patternCount('strumming') ? ` <span class="efield-hint">${patternCount('strumming')}</span>` : ''}`,
                () => patternPanel('strumming')],
            picking: [`Picking${patternCount('picking') ? ` <span class="efield-hint">${patternCount('picking')}</span>` : ''}`,
                () => patternPanel('picking')],
            tabs: ['Tabulatur', () => `
      <div class="els-layout">
        ${check('compactTabs', 'Wiederholungen zusammenfassen', 'Gleiche Takte direkt hintereinander nur einmal, mit '
            + 'Wiederholungszeichen')}
        ${check('tabCounts', 'Zählzeiten unter den Tabs', '1 + 2 + … unter den Notenhälsen der Tabs')}
        ${check('tabChords', 'Mit Akkorden', 'Akkordnamen über den Tabs, aus allen Spuren')}
        ${check('tabLyrics', 'Mit Liedtext', 'Liedtext unter den Tabs, aus der Textspur')}
      </div>
      ${tabs ? `<div class="els-tabs-list">${tabs}</div>` : ''}
      <div class="ebar-actions">
        <button type="button" class="ebtn ebtn-text" data-ls-action="tabAdd"
          title="Neue Taktfolge als Tab auf dem Blatt (anschließend an die letzte)">+ Taktfolge</button>
      </div>`],
        };
        const top = list.querySelector('.els-panel')?.scrollTop ?? 0;
        list.innerHTML = `
      <div class="tabs els-tabs" role="tablist">${Object.entries(panels).map(([key, [label]]) => `
        <button type="button" role="tab" data-ls-action="listTab" data-ls-tab="${key}"
          aria-selected="${key === this.listTab}">${label}</button>`).join('')}</div>
      <div class="els-panel" role="tabpanel">${panels[this.listTab][1]()}</div>`;
        alignBarFields(list);
        // Die Raster der Patterns als SVG wie auf dem Blatt, anklickbar über ihre Trefferflächen (gridClick()); die
        // Akkordfelder liegen darüber.
        gridToSvg(list.querySelectorAll('.els-pattern table.pgrid'));
        alignChordRemove(list);
        (/** @type {HTMLElement} */ (list.querySelector('.els-panel'))).scrollTop = top;
        const instructions = /** @type {?HTMLTextAreaElement} */ (list.querySelector('[data-ls="instructions"]'));
        // Vorschau beim Tippen (übernommen wird beim Verlassen des Felds, ein Schritt für "Rückgängig").
        instructions?.addEventListener('input', () => {
            clearTimeout(this.instructionsTimer);
            this.instructionsTimer = window.setTimeout(() => this.renderPreview({instructions: instructions.value}), 300);
        });
    }

    /**
     * Zeichnet die Vorschau rechts neu (generateLeadsheet(), layoutLeadsheet()), nur bei offenem Dialog; darunter
     * steht, ob das Blatt passt. Gemessen wird erst, wenn alphaTab die Tabs gezeichnet hat; bei mehreren Aufrufen gilt
     * nur der Letzte. Bis das neue Blatt fertig ist, bleibt das vorige zu sehen.
     * @param {Partial<Sheet>} [draft] Angaben, die noch nicht übernommen sind (Anmerkung beim Tippen)
     * @returns {Promise<void>} fertig, wenn die Vorschau samt Tabs steht
     */
    async renderPreview(draft = {}) {
        const ed = this.editor;
        const tab = this.tab;
        // Gesetzt wird in den Container der Seiten, gescrollt wird die Vorschau darum.
        const view = /** @type {?HTMLElement} */ (tab?.querySelector('.els-sheet'));
        const scroller = /** @type {?HTMLElement} */ (tab?.querySelector('.els-preview'));
        if (!view || !scroller || !ed.score || !this.draft) return;
        const sheet = {...this.draft, ...draft};
        const top = scroller.scrollTop;
        const song = findSong(ed.player.slug);
        const parts = generateLeadsheet(ed.alphaTab, ed.score, sheet, this.chordCatalog,
            {title: song?.title ?? '', artist: song?.artist ?? '', slug: ed.player.slug, wip: Boolean(song?.wip),
                saved: song?.saved,
                cover: song?.files.includes('cover') ? coverUrl(song) : ''});
        const run = this.previewRun = (this.previewRun ?? 0) + 1;
        // Gesetzt wird unsichtbar neben der Seite, gleich breit, und erst das fertige Blatt kommt in die Vorschau:
        // Zwischenstände (das Bild, das das Einpassen gleich wieder herausnimmt, Text vor den Tabs) blitzen so nicht auf.
        const stage = document.createElement('div');
        stage.className = 'els-sheet';
        stage.setAttribute('aria-hidden', 'true');
        stage.style.cssText = `position:absolute; left:-20000px; top:0; width:${view.clientWidth}px;`;
        document.body.append(stage);
        /** @type {import('../ui/sheetview.js').TextFit} */
        let fit;
        try {
            layoutLeadsheet(stage, parts, sheet.layout);
            this.sheetTabs ??= new SheetTabs(ed.alphaTab);
            await fillSheetTabs(stage, this.sheetTabs, ed.tex, sheet);
            if (run !== this.previewRun) return;
            fit = fitTextPages(stage, sheet.layout);
            gridsToSvg(stage);
            view.replaceChildren(...stage.childNodes);
        } finally {
            stage.remove();
        }
        const capo = capoMismatch(ed.score);
        const warn = capo.length ? `Capo ungleich (${capo.map(c => `${c.track} ${c.capo}`).join(', ')}); auf dem Blatt `
            + 'steht der Capo der Akkordspur.' : '';
        // Was das Einpassen getan hat, links unten in einer Zeile (rot): was ausgeblendet ist (Bild, Abschnitte in der
        // Reihenfolge des Songs), sonst welche Abschnitte ohne Akkorde stehen. Rutschen und Abstände sind keinen Hinweis
        // wert.
        const cuts = /** @type {HTMLElement} */ (tab.querySelector('.els-cuts'));
        const gone = new Set([...fit.skipped, ...fit.cut]);
        const order = buildTextModel(ed.score).sections.map(s => s.name);
        const hidden = [fit.image ? 'Bild' : '', ...order.filter((name, i) => gone.has(name)
            && order.indexOf(name) === i)].filter(Boolean);
        const plain = [...new Set(fit.plain)];
        const notes = [
            warn ? `<span class="edit-warn">${escapeHtml(warn)}</span>` : '',
            hidden.length
                ? `<span class="edit-warn">Aufgrund Platzmangel ausgeblendet: ${escapeHtml(hidden.join(', '))}</span>`
                : plain.length
                ? `<span class="edit-warn">Aufgrund Platzmangel ohne Akkorde: ${escapeHtml(plain.join(', '))}</span>` : '',
        ].filter(Boolean);
        cuts.innerHTML = notes.join(' · ');
        cuts.title = cuts.textContent;
        scroller.scrollTop = top;
    }

    /**
     * Drücken auf einen Reiter der Liste: Er gilt sofort (siehe openLeadsheetDialog() in pages/editor.js), gezeichnet
     * wird beim Klick oder schon vorher, wenn ein Feld seine Eingabe übernimmt.
     * @param {HTMLElement} target gedrücktes Element
     * @returns {void}
     */
    pickListTab(target) {
        const button = /** @type {?HTMLElement} */ (target.closest('[data-ls-action="listTab"]'));
        if (!button || button.dataset.lsTab === this.listTab) return;
        this.listTab = /** @type {'page'|'chords'|'strumming'|'picking'|'tabs'} */ (button.dataset.lsTab);
        const panel = this.tab?.querySelector('.els-panel');
        if (panel) panel.scrollTop = 0;
    }

    /**
     * Tastenschlag in einem Text- oder Zahlenfeld (Überschriften, Untertitel, Links, Anmerkungen der Abschnitte,
     * Akkorde über dem Pattern, Bildgröße): gleich in den Entwurf und kurz danach in die Vorschau. Die Liste links
     * bleibt, wie sie ist; übernommen wird beim Verlassen des Felds wie sonst (apply()). Ausgenommen sind Felder, deren
     * Eingabe erst ganz gelesen werden muss (Takte der Taktfolge, Anschläge des Patterns).
     * @param {HTMLElement} input Feld
     * @returns {void}
     */
    typing(input) {
        if (!(input instanceof HTMLInputElement) || !this.draft) return;
        const draft = this.draft;
        const k = Number(input.dataset.lsIndex);
        const value = input.value.trim();
        switch (input.dataset.ls) {
            case 'tabLabel':
                if (draft.tabs[k]) draft.tabs[k].label = value;
                break;
            case 'tabSubtitle':
                if (draft.tabs[k]) draft.tabs[k].subtitle = value;
                break;
            case 'patternWhen':
                if (draft.patterns[k]) draft.patterns[k].when = value;
                break;
            case 'imageCaption':
                if (draft.image) draft.image.caption = value;
                break;
            case 'imageWidth':
                if (!draft.image || !(Number(value) >= 10)) return;
                draft.image.width = Math.min(100, Number(value));
                break;
            case 'linkLabel':
            case 'linkUrl':
                if (draft.links[k]) draft.links[k][input.dataset.ls === 'linkLabel' ? 'label' : 'url'] = value;
                break;
            case 'sectionNote': {
                const name = input.dataset.lsSection ?? '';
                if (value) draft.sectionNotes[name] = value;
                else delete draft.sectionNotes[name];
                break;
            }
            case 'patternChord': {
                const at = Number(input.closest('[data-ls-pattern]')?.getAttribute('data-ls-pattern'));
                const line = Number(input.dataset.lsLine);
                const slot = Number(input.dataset.lsSlot);
                const lines = draft.patterns[at]?.chords;
                if (!lines?.[line]) return;
                lines[line] = lines[line].filter(c => c.slot !== slot);
                if (value) lines[line].push({slot, name: value});
                lines[line].sort((x, y) => x.slot - y.slot);
                break;
            }
            default:
                return;
        }
        clearTimeout(this.typingTimer);
        this.typingTimer = window.setTimeout(() => void this.renderPreview(), 250);
    }

    /**
     * Übernimmt ein Feld des Dialogs in den Entwurf.
     * @param {HTMLInputElement} input Feld (data-ls, data-ls-index)
     * @returns {void}
     */
    apply(input) {
        const ed = this.editor;
        const k = Number(input.dataset.lsIndex);
        const value = input.value.trim();
        switch (input.dataset.ls) {
            case 'sectionNote': {
                const name = input.dataset.lsSection;
                this.changeText(sheet => {
                    if (value) sheet.sectionNotes[name] = value;
                    else delete sheet.sectionNotes[name];
                });
                return;
            }
            case 'patternWhen':
                this.changeText(sheet => {
                    if (sheet.patterns[k]) sheet.patterns[k].when = value;
                });
                return;
            case 'patternTokens':
                this.typedPattern(input, k);
                return;
            case 'patternChord': {
                const at = Number(input.closest('[data-ls-pattern]')?.getAttribute('data-ls-pattern'));
                const line = Number(input.dataset.lsLine);
                const slot = Number(input.dataset.lsSlot);
                this.changeText(sheet => {
                    const lines = sheet.patterns[at]?.chords;
                    if (!lines?.[line]) return;
                    lines[line] = lines[line].filter(c => c.slot !== slot);
                    if (value) lines[line].push({slot, name: value});
                    lines[line].sort((x, y) => x.slot - y.slot);
                });
                return;
            }
            case 'tabFrom':
            case 'tabTo': {
                const bar = Math.round(Number(value)) - 1;
                const last = ed.score.masterBars.length - 1;
                input.blur();
                if (value && Number.isFinite(bar)) this.change(sheet => {
                    const tab = sheet.tabs[k];
                    const n = Math.max(0, Math.min(last, bar));
                    if (input.dataset.ls === 'tabFrom') {
                        tab.from = n;
                        tab.to = Math.max(tab.to, n);
                    } else {
                        tab.to = n;
                        tab.from = Math.min(tab.from, n);
                    }
                    sheet.tabs.sort((a, b) => a.from - b.from || a.to - b.to);
                });
                this.renderList();
                return;
            }
            case 'tabPerRow': {
                // Leer oder 0: wie im Song.
                const perRow = Math.min(BARS_PER_ROW_MAX, Math.max(0, Math.round(Number(value) || 0)));
                this.change(sheet => {
                    if (!sheet.tabs[k]) return;
                    if (perRow) sheet.tabs[k].barsPerRow = perRow;
                    else delete sheet.tabs[k].barsPerRow;
                });
                return;
            }
            case 'textPerRow': {
                // Leer oder 0: wie die Takte pro Zeile.
                const perRow = Math.min(TEXT_BARS_PER_ROW_MAX, Math.max(0, Math.round(Number(value) || 0)));
                this.change(sheet => {
                    sheet.textBarsPerRow = perRow;
                });
                return;
            }
            case 'tabTrack':
                input.blur();
                this.change(sheet => {
                    sheet.tabs[k].track = input.value;
                });
                return;
            case 'tabSubtitle':
                this.changeText(sheet => {
                    if (!sheet.tabs[k]) return;
                    if (value) sheet.tabs[k].subtitle = value;
                    else delete sheet.tabs[k].subtitle;
                });
                return;
            case 'tabLabel':
                this.changeText(sheet => {
                    sheet.tabs[k].label = value;
                });
                return;
            case 'chordShown': {
                // Alle Griffbilder stehen auf dem Blatt; gespeichert werden nur die ausgeblendeten.
                const name = input.dataset.lsChord;
                input.blur();
                this.change(sheet => {
                    if (input.checked) delete sheet.chords[name];
                    else sheet.chords[name] = false;
                });
                return;
            }
            case 'linkLabel':
            case 'linkUrl':
                this.changeText(sheet => {
                    if (sheet.links[k]) sheet.links[k][input.dataset.ls === 'linkLabel' ? 'label' : 'url'] = value;
                });
                return;
            case 'layout': {
                const key = input.dataset.lsKey;
                input.blur();
                this.change(sheet => {
                    sheet.layout[key] = input.checked;
                });
                return;
            }
            case 'imageCaption':
                this.changeText(sheet => {
                    if (!sheet.image) return;
                    if (value) sheet.image.caption = value;
                    else delete sheet.image.caption;
                });
                return;
            case 'imageWidth':
                this.change(sheet => {
                    if (sheet.image) sheet.image.width = Math.min(100, Math.max(10, Math.round(Number(value) || 60)));
                });
                return;
            case 'instructions':
                clearTimeout(this.instructionsTimer);
                this.changeText(sheet => {
                    sheet.instructions =input.value.replace(/\s+$/, '');
                });
        }
    }

    /**
     * Knöpfe des Dialogs (data-ls-action): Tab-Stelle bzw. ersetzte Takte anlegen oder entfernen, drucken, Links.
     * @param {HTMLElement} button Knopf
     * @returns {void}
     */
    action(button) {
        const ed = this.editor;
        const k = Number(button.dataset.lsIndex);
        switch (button.dataset.lsAction) {
            case 'tabRemove':
                this.change(sheet => {
                    sheet.tabs.splice(k, 1);
                });
                return;
            case 'tabAdd':
                this.addTab();
                return;
            case 'print': {
                // Gedruckt wird die Vorschau, frisch gezeichnet.
                // Erst drucken, wenn alphaTab die Tabs gezeichnet hat.
                this.renderPreview().then(() => {
                    const view = /** @type {?HTMLElement} */ (this.tab?.querySelector('.els-sheet'));
                    const score = ed.score;
                    const song = findSong(ed.player.slug);
                    if (view && score) printLeadsheet(view, [song?.artist, song?.title].filter(Boolean).join(' - ') || 'Leadsheet');
                });
                return;
            }
            case 'apply':
                this.commit();
                return;
            case 'cancel':
                this.cancel();
                return;
            case 'patternAdd': {
                const technique = /** @type {'strumming'|'picking'} */ (button.dataset.lsTechnique);
                const grid = Number(button.dataset.lsGrid);
                const bars = Number(button.dataset.lsBars) || 1;
                const mb = ed.score.masterBars[0];
                const timeSignature = mb ? `${mb.timeSignatureNumerator}/${mb.timeSignatureDenominator}` : '4/4';
                const slots = (slotCount(timeSignature, grid) ?? 8) * bars;
                this.change(sheet => {
                    sheet.patterns.push({
                        technique, timeSignature, grid, ...(bars > 1 ? {bars} : {}), when: '', shown: true,
                        ...(technique === 'strumming' ? {strokes: '.'.repeat(slots)}
                            : {steps: Array(slots).fill('.').join(' ')})
                    });
                });
                return;
            }
            case 'patternPick': {
                const technique = this.draft?.patterns[k]?.technique;
                if (!technique) return;
                const bar = Number(button.dataset.lsBar) || 0;
                void pickPattern(ed, technique).then(chosen => {
                    if (!chosen) return;
                    this.change(sheet => {
                        const p = sheet.patterns[k];
                        if (!p) return;
                        if (patternBars(p) > 1) {
                            pickIntoBar(p, bar, chosen);
                            return;
                        }
                        p.timeSignature = chosen.timeSignature;
                        p.grid = chosen.grid;
                        if (technique === 'strumming') p.strokes = chosen.tokens.join('');
                        else p.steps = chosen.tokens.join(' ');
                        // Mit Akkorden gewählt: deren Zeilen. Sonst passen die bisherigen nur zu ihrem Raster: Bei
                        // anderem Raster fallen sie weg.
                        if (chosen.chords) p.chords = chosen.chords;
                        else if (p.chords?.some(line => line.some(c => c.slot >= chosen.tokens.length))) delete p.chords;
                    });
                });
                return;
            }
            case 'patternRemove':
                this.change(sheet => {
                    sheet.patterns.splice(k, 1);
                });
                return;
            case 'patternUp':
            case 'patternDown': {
                // Tauscht mit dem vorigen bzw. nächsten Pattern derselben Technik (die andere steht im eigenen Reiter).
                const step = button.dataset.lsAction === 'patternUp' ? -1 : 1;
                this.change(sheet => {
                    const technique = sheet.patterns[k]?.technique;
                    const same = sheet.patterns.flatMap((p, i) => p.technique === technique ? [i] : []);
                    const other = same[same.indexOf(k) + step];
                    if (!technique || other === undefined) return;
                    [sheet.patterns[k], sheet.patterns[other]] = [sheet.patterns[other], sheet.patterns[k]];
                });
                return;
            }
            case 'patternChordRemove': {
                const at = Number(button.closest('[data-ls-pattern]')?.getAttribute('data-ls-pattern'));
                const line = Number(button.dataset.lsLine);
                this.change(sheet => {
                    const p = sheet.patterns[at];
                    p?.chords?.splice(line, 1);
                    if (p && !p.chords?.length) delete p.chords;
                });
                return;
            }
            case 'patternChordLine':
                this.change(sheet => {
                    const p = sheet.patterns[k];
                    if (p) p.chords = [[], ...p.chords ?? []];
                });
                return;
            case 'listTab':
                this.listTab = /** @type {'page'|'chords'|'strumming'|'picking'|'tabs'} */ (button.dataset.lsTab);
                this.tab.querySelector('.els-panel')?.scrollTo(0, 0);
                this.renderList();
                return;
            case 'imageAdd':
                openUploads(ed.player.slug, {
                    title: 'Bild wählen',
                    extensions: IMAGE_EXTENSIONS,
                    onPick: (file, upload) => this.change(sheet => {
                        sheet.image = {file: upload.file, width: 60};
                    }),
                });
                return;
            case 'imageRemove':
                this.change(sheet => {
                    sheet.image = null;
                });
                return;
            case 'linkAdd':
                // Neue Zeile zum Ausfüllen; ohne Adresse lässt der Server sie beim Speichern weg.
                this.change(sheet => {
                    sheet.links.push({label: '', url: ''});
                });
                (/** @type {?HTMLInputElement} */ ([...this.tab?.querySelectorAll('[data-ls="linkLabel"]') ?? []].at(-1)))?.focus();
                return;
            case 'linkYoutube': {
                const url = findSong(ed.player.slug)?.sources?.youtube ?? '';
                if (url) this.change(sheet => {
                    sheet.links.push({label: 'YouTube', url});
                });
                return;
            }
            case 'linkRemove':
                this.change(sheet => {
                    sheet.links.splice(k, 1);
                });
        }
    }

    /**
     * Klick ins Raster eines Patterns (data-cell): Strumming wechselt nichts → ab → auf → gedämpft, Picking setzt bzw.
     * nimmt den Finger, die Zählzeit schaltet die Betonung (editPattern()).
     * @param {HTMLElement} target angeklicktes Element
     * @returns {void}
     */
    gridClick(target) {
        const cell = /** @type {?HTMLElement} */ (target.closest('.els-pattern [data-cell]'));
        if (!cell) return;
        const k = Number(cell.closest('[data-ls-pattern]')?.getAttribute('data-ls-pattern'));
        this.change(sheet => {
            const p = sheet.patterns[k];
            if (!p) return;
            const text = editPattern(p, cell.dataset.cell, Number(cell.dataset.slot));
            if (p.technique === 'strumming') p.strokes = text;
            else p.steps = text;
        });
    }

    /**
     * Getippte Anschläge eines Patterns übernehmen: Strumming nur d, u, x (groß = betont) und Punkt, so viele wie
     * Rasterplätze; Picking Schritte, wie patternError() sie erlaubt. Sonst bleibt der vorige Stand, mit Hinweis. Bei
     * einem Pattern über zwei Takte gilt das Feld für einen Takt (data-ls-bar) und wird für sich geprüft.
     * @param {HTMLInputElement} input Feld
     * @param {number} k Pattern
     * @returns {void}
     */
    typedPattern(input, k) {
        const p = this.draft?.patterns[k];
        if (!p) return;
        const strum = p.technique === 'strumming';
        const text = strum ? input.value.replace(/\s+/g, '') : input.value.trim().split(/\s+/).filter(Boolean).join(' ');
        const one = /** @type {Pattern} */ ({...p, bars: 1, ...(strum ? {strokes: text} : {steps: text})});
        const error = patternError(one);
        if (error) {
            this.editor.toast(error);
            input.blur();
            this.renderList();
            return;
        }
        const bars = patternBars(p);
        const per = slotCount(p.timeSignature, p.grid) ?? 0;
        const tokens = patternTokens(p);
        if (bars > 1) {
            while (tokens.length < per * bars) tokens.push('.');
            tokens.length = per * bars;
            tokens.splice((Number(input.dataset.lsBar) || 0) * per, per, ...patternTokens(one));
        }
        const all = bars > 1 ? tokens.join(strum ? '' : ' ') : text;
        this.change(sheet => {
            if (strum) sheet.patterns[k].strokes = all;
            else sheet.patterns[k].steps = all;
        });
    }

    /**
     * Legt eine neue Taktfolge an: ein Takt hinter der letzten (ohne Taktfolge Takt 1), in der Spur der letzten bzw.
     * der ersten brauchbaren (keine Gesangsspur), beschriftet mit dem Abschnitt, wenn sie an seinem Anfang beginnt. Takte,
     * Spur und Beschriftung lassen sich danach in ihrer Karte ändern.
     * @returns {void}
     */
    addTab() {
        const score = this.editor.score;
        const tabs = this.draft?.tabs ?? [];
        const last = tabs.at(-1);
        const from = Math.min(last ? last.to + 1 : 0, score.masterBars.length - 1);
        // Gesangsspuren sind in Guitar-Pro-Dateien oft "Gitarren" mit Saiten; als Tab taugen sie nicht.
        const vocal = t => /voc|voice|gesang|stimme|sing/i.test(t.name);
        const name = last?.track ?? stringedTracks(score).find(t => !vocal(t))?.name
            ?? tabTrack(score, '')?.name ?? '';
        const label = sections(score).find(s => s.from === from)?.name ?? '';
        this.change(sheet => {
            sheet.tabs.push({from, to: from, track: name, label});
            sheet.tabs.sort((a, b) => a.from - b.from || a.to - b.to);
        });
    }
}
