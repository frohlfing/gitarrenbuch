/**
 * Leadsheet-Editor der Bearbeitungsseite: links die Eingaben für das Blatt (Patterns, Tab-Stellen, Griffbilder,
 * Links, Hinweise), rechts die Vorschau (ui/sheetview.js). Er arbeitet auf einem Entwurf der Angaben; erst "Anwenden"
 * übernimmt ihn in die Angaben der Bearbeitungsseite (NoteEditor.sheet), als ein Schritt für "Rückgängig", "Abbrechen"
 * verwirft ihn. Gespeichert wird mit den Noten (score.json). Er ändert nur das Blatt, nie die Noten; Tab-Stellen und
 * ersetzte Takte wandern mit, wenn auf der Bearbeitungsseite Takte eingefügt oder gelöscht werden (captureTabs() und
 * remapTabs() in lib/sheetmodel.js). Dazu "Abschnitte vergleichen" (Menü "Bereinigen").
 */

import * as edit from '../lib/notation.js';
import {hasStrings, isWip, parseScore, trackName} from '../lib/notation.js';
import {FONT_SIZES, GAP_RANGE, sectionGroup, sections, tabTrack} from '../lib/sheetmodel.js';
import {
    barCellHtml,
    capoMismatch,
    compareSectionBars,
    fillCompareTabs,
    fillSheetTabs,
    generateLeadsheet,
    layoutLeadsheet,
    fitTextPages,
    patternGridHtml,
    printLeadsheet,
    sectionBars,
    sheetChords,
    skippedSections,
    SheetTabs
} from '../ui/sheetview.js';
import {formatStep, parseStep, patternError, patternTokens, slotCount, withAccent} from '../lib/patterns.js';
import {coverUrl, loadChordCatalog, WIP_MARK} from '../lib/api.js';
import {buildTextModel} from '../lib/textmodel.js';
import {chordDiagramSvg} from '../ui/chorddiagram.js';
import {closeOverlay, isOverlayOpen, openOverlay, openStackedOverlay} from '../ui/overlay.js';
import {pickPattern} from './patternpick.js';
import {findSong} from '../lib/songs.js';
import {creditHtml} from '../ui/credit.js';
import {escapeHtml} from '../lib/format.js';
import {svgIcon} from '../ui/icons.js';
import {saveSheetTest, sheetTestHtml} from '../ui/sheettest.js';
import {openUploads} from './uploads.js';

/** Endungen der Bilder, die als Bild auf das Blatt können (Sheet.image). */
const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'];

/** @typedef {import('../lib/patterns.js').Pattern} Pattern */
/** @typedef {import('../lib/patterns.js').PickNote} PickNote */
/** @typedef {import('../lib/sheetmodel.js').Sheet} Sheet */
/** @typedef {import('../ui/sheetview.js').BarDiffRow} BarDiffRow */
/** @typedef {import('../../../types/alphatab').model.Track} Track */
/** @typedef {import('../../../types/alphatab').model.Bar} Bar */
/** @typedef {import('../../../types/alphatab').model.Score} Score */

/** Übliche Abschnittsnamen für die Auswahlliste (dazu die des Songs). */
export const SECTION_NAMES = ['Intro', 'Verse', 'Pre-Chorus', 'Chorus', 'Bridge', 'Solo', 'Interlude', 'Outro'];

/** Reihenfolge beim Klicken auf einen Rasterplatz eines Strumming Patterns. */
const STROKE_CYCLE = ['.', 'd', 'u', 'x'];

/**
 * Spuren mit Saiten (für Tabs und Patterns).
 * @param {Score} score Noten
 * @param {boolean} [six] nur mit sechs Saiten (Patterns)
 * @param {boolean} [wip] auch Baustellen
 * @returns {import('../../../types/alphatab').model.Track[]}
 */
function stringedTracks(score, six = false, wip = true) {
    return score.tracks.filter(t => hasStrings(t.staves[0]) && (six ? t.staves[0].tuning.length === 6
        : t.staves[0].tuning.length > 0) && (wip || !isWip(t)));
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
    const slots = slotCount(pattern.timeSignature, pattern.grid) ?? 0;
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
 * Öffnet einen Dialog der Leadsheet-Werkzeuge: aus dem Leadsheet-Editor heraus geöffnet, liegt er über ihm (Schließen
 * zeigt ihn wieder), sonst allein (Menü der Werkzeugleiste).
 * @param {string} html Inhalt
 * @returns {void}
 */
function openDialog(html) {
    if (isOverlayOpen()) openStackedOverlay(html);
    else openOverlay(html);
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
         * Gewählter Reiter links: Seite, Tabs, Griffbilder, Strumming, Picking oder Info.
         * @type {'page'|'tabs'|'chords'|'strumming'|'picking'|'notes'}
         */
        this.listTab = 'page';

        /**
         * Entwurf der Angaben, solange der Leadsheet-Editor offen ist (begin()); null sonst.
         * @type {?Sheet}
         */
        this.draft = null;

        /**
         * Abstand zwischen den Teilen von Seite 1, den das Einpassen zuletzt gewählt hat (em, für das Feld "Abstand").
         * @type {string}
         */
        this.autoGap = '';

        /** Zeitgeber für die Vorschau beim Tippen in Überschrift oder Untertitel einer Taktfolge (typing()). */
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
        // Patterns als Karten zum direkten Bearbeiten (alle kommen aufs Blatt): Überschrift frei, Raster zum Anklicken,
        // Akkordzeilen über dem Raster, Anschläge als Text; "…" wählt einen Rhythmus aus dem Song.
        const patternsOf = technique => sheet.patterns.map((p, k) => {
            if (p.technique !== technique) return '';
            const strum = technique === 'strumming';
            return `
                <div class="els-pattern" data-ls-pattern="${k}">
                    <div class="els-pattern-row">
                        <input type="text" class="els-pattern-when" data-ls="patternWhen" data-ls-index="${k}"
                          value="${escapeHtml(p.when)}" placeholder="Überschrift"
                          aria-label="Überschrift auf dem Blatt">
                        ${button('patternRemove', k, svgIcon('trash'), 'Pattern entfernen')}
                    </div>
                    <div class="els-grid">${patternGridHtml(p, true, false, p.chords ?? [], true)}</div>
                    <div class="els-pattern-row">
                        <button type="button" class="ebtn ebtn-text" data-ls-action="patternChordLine" data-ls-index="${k}"
                          title="Eine Zeile für Akkorde über dem Raster">+ Akkordzeile</button>
                        <input type="text" class="els-pattern-tokens els-tokens-${technique}" data-ls="patternTokens"
                          data-ls-index="${k}" value="${escapeHtml(patternTokens(p).join(strum ? '' : ' '))}" spellcheck="false"
                          aria-label="${strum ? 'Anschläge: d ab, u auf, x gedämpft, . nichts; groß = betont'
                : 'Fingersatz: p, q Daumen, i, m, a; . klingen lassen, x Pause; groß = betont'}">
                        ${button('patternPick', k, '…', 'Rhythmus aus dem Song wählen')}
                    </div>
                </div>
            `;
        }).join('');

        /**
         * Inhalt des Reiters Strumming bzw. Picking: die Patterns, darunter die Knöpfe für ein neues in Achteln bzw.
         * Sechzehnteln.
         * @param {'strumming'|'picking'} technique Technik
         * @returns {string} HTML
         */
        const patternPanel = technique => {
            const label = technique === 'strumming' ? 'Strumming' : 'Picking';
            const list = patternsOf(technique);
            const add = (grid, text) => `<button type="button" class="ebtn ebtn-text" data-ls-action="patternAdd"
                data-ls-technique="${technique}" data-ls-grid="${grid}" title="Neues ${label} Pattern in ${text}">+ ${text}</button>`;
            return `
      ${list.trim() ? `<div class="els-patterns">${list}</div>` : ''}
      <div class="ebar-actions">${add(8, 'Achteln')}${add(16, 'Sechzehnteln')}</div>`;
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
                        ${escapeHtml(isWip(t) ? `${trackName(t)} ${WIP_MARK} (Baustelle, nicht auf dem Blatt)`
                            : trackName(t))}</option>`).join('')}
                        ${known ? '' : `<option value="${escapeHtml(tab.track)}" selected>${escapeHtml(tab.track || '–')} (fehlt)
                        </option>`}
                    </select>
                    </div>
                    <input type="text" class="els-tab-subtitle" data-ls="tabSubtitle" data-ls-index="${k}"
                      value="${escapeHtml(tab.subtitle ?? '')}" placeholder="Untertitel, z. B. 2 mal spielen"
                      aria-label="Untertitel unter der Taktfolge">
                </div>
            `;
        }).join('');
        const chords = sheetChords(score, sheet, this.chordCatalog).map(c => `
            <label class="els-chord${c.shown ? '' : ' els-off'}" title="${c.auto ? 'Selten oder eigener Griff: vorgeschlagen'
                : 'Gängiger Akkord: nicht vorgeschlagen'}">
            ${chordDiagramSvg(c.name, c.grip)}
            <input type="checkbox" data-ls="chordShown" data-ls-chord="${escapeHtml(c.name)}"${c.shown ? ' checked' : ''} aria-label="Griffbild ${escapeHtml(c.name)} auf dem Blatt">
            </label>
        `).join('');
        const youtube = findSong(ed.player.slug)?.sources?.youtube ?? '';
        const links = sheet.links.map((link, k) => `
            <div class="els-link">
                <input type="text" data-ls="linkLabel" data-ls-index="${k}" value="${escapeHtml(link.label)}" placeholder="Bezeichnung, z. B. Original" aria-label="Bezeichnung" class="els-link-label">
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
                ${check('smallChords', 'Griffbilder klein', 'Griffbilder kleiner zeichnen')}
                ${check('mergeSections', 'Gleiche Abschnittsnamen nur einmal', 
                'Bei Abschnitte mit gleichen Namen (lfd. Nummer nicht berücksichtigt)\nwird nur der erste vollständig gezeigt, die restlichen mit -/- gekürzt,\nausgenommen Verse.')}
                <label class="efield-check" title="Grundschrift auf dem Blatt">Schrift
                    <select data-ls="layout" data-ls-key="font">${FONT_SIZES.map(pt => `<option value="${pt}"${
                        pt === sheet.layout.font ? ' selected' : ''}>${pt} pt</option>`).join('')}</select></label>
                <div class="efield-check" title="Abstand zwischen den Teilen von Seite 1 (Anmerkung, Akkorde, Patterns, Tabs) in em; sonst automatisch nach dem freien Platz">Abstand
                    <input type="number" class="els-gap" data-ls="layout" data-ls-key="gap" min="${GAP_RANGE.min}"
                      step="${GAP_RANGE.step}" value="${sheet.layout.gap || this.autoGap}"
                      aria-label="Abstand in em"${sheet.layout.gap ? '' : ' disabled'}> em
                    <label><input type="checkbox" data-ls="gapManual"${sheet.layout.gap ? ' checked' : ''}> Manuell setzen</label>
                </div>
            </div>
        `;
        // Kommentar zu jedem Abschnitt, der nicht ausgeschrieben wird und anders heißt als der ausgeschriebene.
        const skipped = skippedSections(score, sheet).map(s => `
            <label class="els-skip"><span>${escapeHtml(s.name)}</span>
                <input type="text" data-ls="sectionNote" data-ls-section="${escapeHtml(s.name)}" value="${
                    escapeHtml(sheet.sectionNotes[s.name] ?? '')}" placeholder="wie ${escapeHtml(s.like)}; z. B. …Oh my little sister…"
                  aria-label="Kommentar zu ${escapeHtml(s.name)} (steht hinter -/-)">
            </label>
        `).join('');
        // Je Teil ein Reiter; nur sein Inhalt rollt, die Liste selbst nicht (sonst zwei Scrollleisten übereinander).
        const panels = {
            page: ['Seite', () => `
      ${layout}
      ${skipped ? `<h4>Nicht ausgeschriebene Abschnitte</h4><div class="els-skips">${skipped}</div>` : ''}
      <h4>Probeweise Darstellung</h4>
      <p class="efield-hint">Zum Ausprobieren, für alle Songs in diesem Browser; leer: wie üblich.</p>
      <div class="els-layout">${sheetTestHtml()}</div>`],
            tabs: ['Tabs', () => `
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
            chords: ['Griffbilder', () => `
      ${chords ? `<div class="els-chords">${chords}</div>` : '<p class="efield-hint">Der Song hat keine Akkorde mit '
            + 'Griff.</p>'}`],
            strumming: [`Strumming${patternCount('strumming') ? ` <span class="efield-hint">${patternCount('strumming')}</span>` : ''}`,
                () => patternPanel('strumming')],
            picking: [`Picking${patternCount('picking') ? ` <span class="efield-hint">${patternCount('picking')}</span>` : ''}`,
                () => patternPanel('picking')],
            notes: ['Info', () => `
      <h4>Links</h4>
      ${links}
      <div class="ebar-actions">
        <button type="button" class="ebtn ebtn-text" data-ls-action="linkAdd">+ Link</button>
        ${youtube && !sheet.links.some(l => l.url === youtube) ? `<button type="button" class="ebtn ebtn-text"
          data-ls-action="linkYoutube" title="${escapeHtml(youtube)}">+ YouTube-Link aus den Stammdaten</button>` : ''}
      </div>
      <h4>Anmerkung</h4>
      <textarea data-ls="instructions" rows="5" spellcheck="true" aria-label="Anmerkung" placeholder="Markdown"
        title="# Überschrift, **fett**, *kursiv*, - Aufzählung, 1. Liste, [Link](https://…)"
        >${escapeHtml(sheet.instructions)}</textarea>
      <h4>Bild</h4>
      ${sheet.image ? `<div class="els-image">
        <div class="els-image-row">
            <span class="els-image-name" title="${escapeHtml(sheet.image.file)}">${escapeHtml(sheet.image.file)}</span>
            ${button('imageRemove', 0, svgIcon('trash'), 'Bild entfernen')}
        </div>
        <label class="efield-check" title="Breite in % der Seite; ist weniger Platz, wird das Bild kleiner">Skalierung max.
            <input type="number" data-ls="imageWidth" min="10" max="100" step="5" value="${sheet.image.width}"> %</label>
        <input type="text" data-ls="imageCaption" value="${escapeHtml(sheet.image.caption ?? '')}"
          placeholder="Untertitel" aria-label="Untertitel unter dem Bild">
      </div>` : `<div class="ebar-actions">
        <button type="button" class="ebtn ebtn-text" data-ls-action="imageAdd"
          title="Ein Bild aus den Uploads als Lückenfüller auf Seite 1 vor dem Liedtext">+ Bild</button>
      </div>`}`],
        };
        const top = list.querySelector('.els-panel')?.scrollTop ?? 0;
        list.innerHTML = `
      <div class="tabs els-tabs" role="tablist">${Object.entries(panels).map(([key, [label]]) => `
        <button type="button" role="tab" data-ls-action="listTab" data-ls-tab="${key}"
          aria-selected="${key === this.listTab}">${label}</button>`).join('')}</div>
      <div class="els-panel" role="tabpanel">${panels[this.listTab][1]()}</div>`;
        (/** @type {HTMLElement} */ (list.querySelector('.els-panel'))).scrollTop = top;
        // Leere Zahlenfelder: Pfeile (Knopf oder Taste) zählen vom Standardwert im Platzhalter aus, nicht von 0.
        for (const field of /** @type {NodeListOf<HTMLInputElement>} */ (list.querySelectorAll('input[type=number]'))) {
            const fromDefault = () => {
                if (field.value === '' && field.placeholder) field.value = field.placeholder;
            };
            // Nur auf den Pfeilknöpfen (rechter Rand), nicht beim Klick ins Feld.
            field.addEventListener('pointerdown', e => {
                if (e.offsetX > field.clientWidth - 20) fromDefault();
            });
            field.addEventListener('keydown', e => {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') fromDefault();
            });
        }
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
     * nur der Letzte.
     * @param {Partial<Sheet>} [draft] Angaben, die noch nicht übernommen sind (Anmerkung beim Tippen)
     * @returns {Promise<void>} fertig, wenn die Vorschau samt Tabs steht
     */
    async renderPreview(draft = {}) {
        const ed = this.editor;
        const tab = this.tab;
        const view = /** @type {?HTMLElement} */ (tab?.querySelector('.els-preview'));
        if (!view || !ed.score || !this.draft) return;
        const sheet = {...this.draft, ...draft};
        const top = view.scrollTop;
        const song = findSong(ed.player.slug);
        const parts = generateLeadsheet(ed.alphaTab, ed.score, sheet, this.chordCatalog,
            {title: song?.title ?? '', artist: song?.artist ?? '', slug: ed.player.slug,
                cover: song?.files.includes('cover') ? coverUrl(song) : ''});
        const run = this.previewRun = (this.previewRun ?? 0) + 1;
        layoutLeadsheet(view, parts, sheet.layout);
        this.sheetTabs ??= new SheetTabs(ed.alphaTab);
        const filled = fillSheetTabs(view, this.sheetTabs, ed.tex, sheet);
        view.scrollTop = top;
        await filled;
        if (run !== this.previewRun) return;
        const fit = fitTextPages(view, sheet.layout);
        // Der Abstand, den das Einpassen gewählt hat, steht im leeren Feld "Abstand" (Reiter "Seite").
        this.autoGap = fit.gap ? String(fit.gap) : '';
        const gapField = /** @type {?HTMLInputElement} */ (tab.querySelector('[data-ls-key="gap"]'));
        if (gapField?.disabled) gapField.value = this.autoGap;
        const capo = capoMismatch(ed.score);
        const warn = capo.length ? `Capo ungleich (${capo.map(c => `${c.track} ${c.capo}`).join(', ')}); auf dem Blatt `
            + 'steht der Capo der Akkordspur.' : '';
        // Was das Einpassen getan hat, links unten in einer Zeile. Wurde etwas übersprungen, steht nur das da (rot, je
        // Maßnahme der erste Abschnitt: Strophen vor Abschnitten ohne Text), sonst ob Strophen ohne Akkorde sind.
        // Seite 1 als Überlauf ist kein Hinweis wert.
        const cuts = /** @type {HTMLElement} */ (tab.querySelector('.els-cuts'));
        const skipped = [fit.cut[0], fit.skipped[0]].filter(Boolean);
        const notes = [
            warn ? `<span class="edit-warn">${escapeHtml(warn)}</span>` : '',
            fit.image ? '<span class="edit-warn">Kein Platz für das Bild</span>' : '',
            skipped.length ? `<span class="edit-warn">Übersprungen: ${escapeHtml(skipped.join(', '))}</span>`
                : fit.plain.length ? 'Letzte Verse ohne Akkorde' : '',
        ].filter(Boolean);
        cuts.innerHTML = notes.join(' · ');
        cuts.title = cuts.textContent;
        view.scrollTop = top;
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
        this.listTab = /** @type {'page'|'tabs'|'chords'|'strumming'|'picking'|'notes'} */ (button.dataset.lsTab);
        const panel = this.tab?.querySelector('.els-panel');
        if (panel) panel.scrollTop = 0;
    }

    /**
     * Tastenschlag in Überschrift oder Untertitel einer Taktfolge, der Überschrift eines Patterns oder dem Untertitel
     * des Bilds: gleich in den Entwurf und kurz danach in die Vorschau (die Liste links bleibt, wie sie ist; übernommen
     * wird beim Verlassen des Felds wie sonst, apply()).
     * @param {HTMLElement} input Feld
     * @returns {void}
     */
    typing(input) {
        if (!(input instanceof HTMLInputElement)) return;
        const [list, field] = {
            tabLabel: ['tabs', 'label'], tabSubtitle: ['tabs', 'subtitle'], patternWhen: ['patterns', 'when'],
            imageCaption: ['image', 'caption']
        }[input.dataset?.ls ?? ''] ?? [];
        /** @type {?Object<string, *>} Taktfolge, Pattern oder Bild im Entwurf */
        const item = list === 'image' ? this.draft?.image
            : list ? this.draft?.[list][Number(input.dataset.lsIndex)] : null;
        if (!item) return;
        item[field] = input.value.trim();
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
                this.change(sheet => {
                    if (value) sheet.sectionNotes[name] = value;
                    else delete sheet.sectionNotes[name];
                });
                return;
            }
            case 'patternWhen':
                this.change(sheet => {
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
                this.change(sheet => {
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
            case 'tabTrack':
                input.blur();
                this.change(sheet => {
                    sheet.tabs[k].track = input.value;
                });
                return;
            case 'tabSubtitle':
                this.change(sheet => {
                    if (!sheet.tabs[k]) return;
                    if (value) sheet.tabs[k].subtitle = value;
                    else delete sheet.tabs[k].subtitle;
                });
                return;
            case 'tabLabel':
                this.change(sheet => {
                    sheet.tabs[k].label = value;
                });
                return;
            case 'chordShown': {
                // Gespeichert wird nur die Abweichung von der Regel.
                const name = input.dataset.lsChord;
                const auto = sheetChords(ed.score, this.draft, this.chordCatalog).find(c => c.name === name)?.auto;
                input.blur();
                this.change(sheet => {
                    if (input.checked === auto) delete sheet.chords[name];
                    else sheet.chords[name] = input.checked;
                });
                return;
            }
            case 'linkLabel':
            case 'linkUrl':
                this.change(sheet => {
                    if (sheet.links[k]) sheet.links[k][input.dataset.ls === 'linkLabel' ? 'label' : 'url'] = value;
                });
                return;
            case 'layout': {
                const key = input.dataset.lsKey;
                input.blur();
                this.change(sheet => {
                    if (key === 'gap') {
                        // Leer: automatisch; sonst mindestens GAP_RANGE.min, nach oben offen.
                        const gap = Number(String(value).replace(',', '.'));
                        sheet.layout.gap = value === '' || !gap ? 0
                            : Math.round(Math.max(GAP_RANGE.min, gap) * 10) / 10;
                        return;
                    }
                    sheet.layout[key] = key === 'font' ? Number(value) : /** @type {HTMLInputElement} */ (input).checked;
                });
                return;
            }
            case 'sheetTest': {
                // Probeweise Darstellung: im Browser gespeichert, nicht im Entwurf.
                const el = /** @type {HTMLInputElement} */ (input);
                saveSheetTest(el.dataset.lsKey ?? '', el.type === 'checkbox' ? el.checked
                    : el.value === '' ? null : Number(el.value));
                void this.renderPreview();
                return;
            }
            case 'gapManual': {
                // Manuell: der gerade gezeigte Abstand wird fest und das Feld änderbar; sonst wieder automatisch.
                const manual = /** @type {HTMLInputElement} */ (input).checked;
                const field = /** @type {?HTMLInputElement} */ (this.tab?.querySelector('[data-ls-key="gap"]'));
                if (field) field.disabled = !manual;
                this.change(sheet => {
                    sheet.layout.gap = manual ? Number(this.autoGap) || 1.3 : 0;
                });
                return;
            }
            case 'imageCaption':
                this.change(sheet => {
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
                this.change(sheet => {
                    sheet.instructions = input.value.replace(/\s+$/, '');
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
                    const view = /** @type {?HTMLElement} */ (this.tab?.querySelector('.els-preview'));
                    const score = ed.score;
                    const song = findSong(ed.player.slug);
                    if (view && score) printLeadsheet(view, [song?.artist, song?.title].filter(Boolean).join(' - ') || 'Leadsheet');
                });
                return;
            }
            case 'compare':
                this.compareDialog(button.dataset.lsA === undefined ? undefined : Number(button.dataset.lsA),
                    button.dataset.lsB === undefined ? undefined : Number(button.dataset.lsB));
                return;
            case 'apply':
                this.commit();
                return;
            case 'cancel':
                this.cancel();
                return;
            case 'patternAdd': {
                const technique = /** @type {'strumming'|'picking'} */ (button.dataset.lsTechnique);
                const grid = Number(button.dataset.lsGrid);
                const mb = ed.score.masterBars[0];
                const timeSignature = mb ? `${mb.timeSignatureNumerator}/${mb.timeSignatureDenominator}` : '4/4';
                const slots = slotCount(timeSignature, grid) ?? 8;
                this.change(sheet => {
                    sheet.patterns.push({
                        technique, timeSignature, grid, when: '', shown: true,
                        ...(technique === 'strumming' ? {strokes: '.'.repeat(slots)}
                            : {steps: Array(slots).fill('.').join(' ')})
                    });
                });
                return;
            }
            case 'patternPick': {
                const technique = this.draft?.patterns[k]?.technique;
                if (!technique) return;
                void pickPattern(ed, technique).then(chosen => {
                    if (!chosen) return;
                    this.change(sheet => {
                        const p = sheet.patterns[k];
                        if (!p) return;
                        p.timeSignature = chosen.timeSignature;
                        p.grid = chosen.grid;
                        if (technique === 'strumming') p.strokes = chosen.tokens.join('');
                        else p.steps = chosen.tokens.join(' ');
                        // Akkorde passen nur zu ihrem Raster: Bei anderem Raster fallen sie weg.
                        if (p.chords?.some(line => line.some(c => c.slot >= chosen.tokens.length))) delete p.chords;
                    });
                });
                return;
            }
            case 'patternRemove':
                this.change(sheet => {
                    sheet.patterns.splice(k, 1);
                });
                return;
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
                this.listTab = /** @type {'page'|'tabs'|'chords'|'strumming'|'picking'|'notes'} */ (button.dataset.lsTab);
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
                    sheet.links.push({label: '', url: '', qr: true});
                });
                (/** @type {?HTMLInputElement} */ ([...this.tab?.querySelectorAll('[data-ls="linkLabel"]') ?? []].at(-1)))?.focus();
                return;
            case 'linkYoutube': {
                const url = findSong(ed.player.slug)?.sources?.youtube ?? '';
                if (url) this.change(sheet => {
                    sheet.links.push({label: 'YouTube', url, qr: true});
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
     * Rasterplätze; Picking Schritte, wie patternError() sie erlaubt. Sonst bleibt der vorige Stand, mit Hinweis.
     * @param {HTMLInputElement} input Feld
     * @param {number} k Pattern
     * @returns {void}
     */
    typedPattern(input, k) {
        const p = this.draft?.patterns[k];
        if (!p) return;
        const strum = p.technique === 'strumming';
        const text = strum ? input.value.replace(/\s+/g, '') : input.value.trim().split(/\s+/).filter(Boolean).join(' ');
        const error = patternError(/** @type {Pattern} */ (strum ? {...p, strokes: text} : {...p, steps: text}));
        if (error) {
            this.editor.toast(error);
            input.blur();
            this.renderList();
            return;
        }
        this.change(sheet => {
            if (strum) sheet.patterns[k].strokes = text;
            else sheet.patterns[k].steps = text;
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
        const name = last?.track ?? stringedTracks(score, false, false).find(t => !vocal(t))?.name
            ?? tabTrack(score, '')?.name ?? '';
        const label = sections(score).find(s => s.from === from)?.name ?? '';
        this.change(sheet => {
            sheet.tabs.push({from, to: from, track: name, label});
            sheet.tabs.sort((a, b) => a.from - b.from || a.to - b.to);
        });
    }

    /**
     * Dialog "Abschnitte vergleichen", wie ein Diff-Editor: die Taktpaare zweier Abschnitte, die sich unterscheiden
     * (compareSectionBars()), je Spur als Tab; → und ← übernehmen den ganzen Takt der Spur (copyBars()), je ein Schritt
     * für "Rückgängig". Ohne Angabe sind die ersten ungleichen Vorkommen einer Gruppe vorausgewählt.
     * @param {number} [a] Abschnitt links (Index in TextModel.sections)
     * @param {number} [b] Abschnitt rechts
     * @returns {void}
     */
    compareDialog(a, b) {
        const ed = this.editor;
        if (!ed.score) return;
        let list = buildTextModel(ed.score).sections;
        if (list.length < 2) {
            ed.toast('Der Song hat nur einen Abschnitt.');
            return;
        }
        if (a === undefined || b === undefined) {
            const groups = list.map(s => sectionGroup(s.name));
            const k = groups.findIndex((g, i) => g && groups.indexOf(g) < i);
            [a, b] = k >= 0 ? [groups.indexOf(groups[k]), k] : [0, 1];
        }
        openDialog('<h2>Abschnitte vergleichen</h2><div class="cmp" id="cmpBox"></div>');
        const box = /** @type {HTMLElement} */ (document.getElementById('cmpBox'));
        // Übernahmen in diesem Dialog: so oft geht "Rückgängig" hier (Strg+Z wirkt nicht, solange ein Dialog offen
        // ist).
        let taken = 0;

        /** Taktpaare des letzten Zeichnens (für die Pfeile). @type {BarDiffRow[]} */
        let barRows = [];

        /**
         * Takte eines Abschnitts für die Auswahlliste ("Takt 9–16"), wie im Reiter "Noten" gezählt (ohne
         * Wiederholungen; ein zweiter Durchgang hat dieselben Nummern).
         * @type {(s: {start: number, end: number}) => string}
         */
        const barsOf = s => {
            const bars = sectionBars(ed.score, s).map(x => x.mb.index + 1);
            return bars.length ? `Takt ${bars[0]}${bars.length > 1 ? `–${bars.at(-1)}` : ''}` : '';
        };

        /** Pfeile → und ← (attrs: welche Takte bzw. Spur). */
        const arrows = (attrs, what) => `
            <span class="cmp-arrows">
                <button type="button" class="ebtn" data-cmp-bars="right" ${attrs} title="${what} links nach rechts übernehmen" aria-label="${what} links nach rechts übernehmen">→</button>
                <button type="button" class="ebtn" data-cmp-bars="left" ${attrs} title="${what} rechts nach links übernehmen" aria-label="${what} rechts nach links übernehmen">←</button>
            </span>
        `;
        const draw = () => {
            const pick = [a, b].map(i => list[Math.min(i, list.length - 1)]);
            const one = a === b;
            const diff = compareSectionBars(ed.score, pick[0], pick[1]);
            barRows = one ? [] : diff.rows;
            const differing = barRows.filter(r => r.tracks.length);
            const options = sel => list.map((s, i) => `
                <option value="${i}"${i === sel ? ' selected' : ''}>${
                    escapeHtml(s.name || 'Anfang')} · ${barsOf(s)}</option>
            `).join('');
            const label = side => side ? `Takt ${side.index + 1}` : '–';
            const cell = (t, side, other) => `
                <div class="cmp-bar-cell"><div class="cmp-bar-track">${
                    escapeHtml(trackName(ed.score.tracks[t]))}</div>${barCellHtml(ed.score.tracks[t], side.index, side.pass,
                    other.index)}</div>
            `;
            const rows = barRows.map((r, n) => {
                if (!r.tracks.length) return `
                    <div class="cmp-bar-head"><span>${label(r.left)}</span><span class="efield-hint">
                        ohne Gegenüber</span><span>${label(r.right)}</span>
                    </div>
                `;
                return `
                    <div class="cmp-bar-head"><span>${label(r.left)}</span>${arrows(`data-cmp-row="${n}"`,
                        r.tracks.length > 1 ? 'Takt in allen Spuren' : 'Takt')}<span>${label(r.right)}</span></div>
                `
                    + r.tracks.map(t => `
                        <div class="cmp-bar-row">${cell(t, r.left, r.right)}${r.tracks.length > 1
                            ? arrows(`data-cmp-row="${n}" data-cmp-track="${t}"`, 'Takt dieser Spur') : '<span class="cmp-arrows"></span>'}${
                            cell(t, r.right, r.left)}</div>
                    `).join('');
            }).join('');
            box.innerHTML = `
                <div class="cmp-picks">
                    <select data-cmp-pick="0" aria-label="Linker Abschnitt">${options(a)}</select>
                    <span class="cmp-arrows">${differing.length > 1 ? arrows('', 'Alle verschiedenen Takte') : ''}</span>
                    <select data-cmp-pick="1" aria-label="Rechter Abschnitt">${options(b)}</select>
                </div>
                ${rows ? `<div class="cmp-bars">${rows}</div>` : `<p class="cmp-same" aria-live="polite">${one
                    ? 'Derselbe Abschnitt.' : 'Alle Takte gleich.'}</p>`}
                ${taken ? '<div class="cmp-foot"><button type="button" class="btn" data-cmp-undo>Rückgängig</button></div>' : ''}
                ${rows.includes('data-cmp-bar=') ? creditHtml('cmp-credit') : ''}
            `;
            // Die Takte zeichnet alphaTab nachträglich (fillCompareTabs() in js/ui/sheetview.js).
            this.sheetTabs ??= new SheetTabs(ed.alphaTab);
            void fillCompareTabs(box, this.sheetTabs, ed.tex);
        };

        /**
         * Pfeil gedrückt: Takte in eine Richtung übernehmen (copyBars() in notation.js), ein Schritt für "Rückgängig".
         * Ohne data-cmp-row alle verschiedenen Takte, ohne data-cmp-track alle Spuren des Taktpaars.
         * @param {HTMLButtonElement} arrow Pfeil (data-cmp-bars: Zielseite left/right)
         * @returns {void}
         */
        const takeBars = arrow => {
            const toRight = arrow.dataset.cmpBars === 'right';
            const rows = arrow.dataset.cmpRow === undefined ? barRows : [barRows[Number(arrow.dataset.cmpRow)]];
            const only = arrow.dataset.cmpTrack === undefined ? null : Number(arrow.dataset.cmpTrack);
            const copies = rows.filter(r => r?.left && r.right).flatMap(r => r.tracks.filter(t => only === null || t === only)
                .map(track => ({
                    track,
                    from: (toRight ? r.left : r.right).index,
                    to: (toRight ? r.right : r.left).index
                })));
            if (!copies.length) return;
            let count = 0;
            ed.change(() => {
                count = edit.copyBars(t => parseScore(ed.alphaTab, t), ed.score, ed.tex, copies);
            }, {label: `Takte ${toRight ? 'rechts' : 'links'} übernommen (Abschnitte vergleichen)`});
            list = buildTextModel(ed.score).sections;
            const bars = new Set(copies.map(c => c.to + 1));
            const tracks = new Set(copies.map(c => c.track));
            ed.toast(`${bars.size === 1 ? `Takt ${[...bars][0]}` : `${bars.size} Takte`} ${toRight ? 'rechts' : 'links'} `
                + `übernommen (${tracks.size === 1 ? trackName(ed.score.tracks[[...tracks][0]]) : `${tracks.size} Spuren`}`
                + `${count < copies.length ? `, ${copies.length - count} nicht möglich` : ''}).`);
            taken++;
            draw();
        };
        box.addEventListener('change', e => {
            const select = /** @type {HTMLSelectElement} */ (e.target);
            if (!select.matches('[data-cmp-pick]')) return;
            if (select.dataset.cmpPick === '0') a = Number(select.value);
            else b = Number(select.value);
            draw();
        });
        box.addEventListener('click', e => {
            const target = /** @type {HTMLElement} */ (e.target);
            if (target.closest('[data-cmp-undo]')) {
                ed.undo(ed.undoStack, ed.redoStack);
                taken--;
                list = buildTextModel(ed.score).sections;
                draw();
                return;
            }
            const arrow = /** @type {?HTMLButtonElement} */ (target.closest('[data-cmp-bars]'));
            if (arrow) takeBars(arrow);
        });
        draw();
    }
}
