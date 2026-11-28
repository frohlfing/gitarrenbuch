/**
 * Probeweise Darstellung des Leadsheets: Größen und Varianten zum Ausprobieren (Reiter "Seite" im Leadsheet-Editor).
 * Gilt für alle Songs, nur in diesem Browser (localStorage), und wirkt auf Vorschau und Druck (layoutLeadsheet() in
 * ui/sheetview.js setzt Klassen und CSS-Variablen auf jede Seite, die Regeln stehen in css/player.css unter
 * "Probeweise Darstellung"). Leere Felder lassen die übliche Darstellung.
 */

import {escapeHtml} from '../lib/format.js';

/** Schlüssel im localStorage. */
const STORAGE_KEY = 'gitarrenbuch.sheetTest';

/**
 * Ein Feld der probeweisen Darstellung.
 * @typedef {Object} SheetTestField
 * @property {string} key Name in den Einstellungen
 * @property {string} label Beschriftung
 * @property {'number'|'check'} type Zahl oder Kontrollkästchen
 * @property {string} [unit] Einheit hinter dem Feld
 * @property {string} [placeholder] üblicher Wert (steht grau im leeren Feld)
 * @property {string} [css] CSS-Variable, die eine Zahl setzt (mit Einheit unit)
 * @property {string} [cls] Klasse der Seite, solange das Feld gesetzt ist
 */

/** @type {SheetTestField[]} */
export const SHEET_TEST_FIELDS = [
    {key: 'chordHeight', label: 'Griffbild-Höhe', type: 'number', unit: 'em', placeholder: '6.5', css: '--t-chord-h', cls: 't-chord-h'},
    {key: 'chordName', label: 'Akkordname im Griffbild', type: 'number', unit: 'px', placeholder: '14', css: '--t-chord-name', cls: 't-chord-name'},
    {key: 'heading', label: 'Überschriften', type: 'number', unit: 'em', placeholder: '1', css: '--t-heading', cls: 't-heading'},
    {key: 'notesGap', label: 'Abstand für Anmerkung oben/unten', type: 'number', unit: 'em', placeholder: '1.3', css: '--t-notes-gap', cls: 't-notes-gap'},
    {key: 'headGap', label: 'Abstand Überschrift – Griffbilder/Pattern/Tab', type: 'number', unit: 'em', placeholder: '0.25', css: '--t-head-gap', cls: 't-head-gap'},
    {key: 'headingLine', label: 'Überschriften mit Linie über die ganze Breite', type: 'check', cls: 't-heading-line'},
    {key: 'lyrics', label: 'Schrift Liedtext', type: 'number', unit: 'em', placeholder: '1', css: '--t-lyrics', cls: 't-lyrics'},
    {key: 'lyricsCenter', label: 'Liedtext zentrieren', type: 'check', cls: 't-lyrics-center'},
    {key: 'title', label: 'Schrift Titel', type: 'number', unit: 'em', placeholder: '2.1', css: '--t-title', cls: 't-title'},
    {key: 'artist', label: 'Schrift Interpret', type: 'number', unit: 'em', placeholder: '1.25', css: '--t-artist', cls: 't-artist'},
    {key: 'titleGap', label: 'Abstand Titel – Interpret', type: 'number', unit: 'em', placeholder: '0', css: '--t-title-gap', cls: 't-title-gap'},
    {key: 'footer', label: 'Schrift Fußzeile', type: 'number', unit: 'pt', placeholder: '9.5', css: '--t-footer', cls: 't-footer'},
    {key: 'center', label: 'Griffbilder, Patterns und Tabs zentrieren', type: 'check', cls: 't-center'},
];

/**
 * Gespeicherte Einstellungen (Feld → Zahl bzw. true); fehlende Felder: übliche Darstellung.
 * @returns {Object<string, number|boolean>}
 */
export function loadSheetTest() {
    try {
        const data = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
        return /** @type {Object<string, number|boolean>} */ (data && typeof data === 'object' ? data : {});
    } catch {
        return {};
    }
}

/**
 * Speichert einen Wert (leer bzw. aus: entfernt ihn).
 * @param {string} key Feld
 * @param {number|boolean|null} value Zahl, true oder null
 * @returns {void}
 */
export function saveSheetTest(key, value) {
    const data = loadSheetTest();
    if (value === null || value === false || Number.isNaN(value)) delete data[key];
    else data[key] = value;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch {
        // Ohne Speicher gilt die Einstellung nicht; die Darstellung bleibt üblich.
    }
}

/**
 * Klassen und CSS-Variablen für eine Seite des Blatts.
 * @returns {{classes: string, style: string}} classes mit führendem Leerzeichen; style als Deklarationen
 */
export function sheetTestStyle() {
    const data = loadSheetTest();
    const set = SHEET_TEST_FIELDS.filter(f => data[f.key] !== undefined);
    return {
        classes: set.map(f => ` ${f.cls}`).join(''),
        // em als Länge; px und pt als reine Zahl (die Regel in css/player.css rechnet sie um)
        style: set.filter(f => f.css).map(f => `${f.css}:${Number(data[f.key])}${f.unit === 'em' ? 'em' : ''}`).join(';'),
    };
}

/**
 * Felder für den Reiter "Seite" (data-ls="sheetTest" mit data-ls-key).
 * @returns {string} HTML
 */
export function sheetTestHtml() {
    const data = loadSheetTest();
    // Hinter jedem Feld der übliche Wert.
    return SHEET_TEST_FIELDS.map(f => f.type === 'check' ? `
        <label class="efield-check"><input type="checkbox" data-ls="sheetTest" data-ls-key="${f.key}"${
            data[f.key] ? ' checked' : ''}> ${escapeHtml(f.label)} <span class="efield-hint">Standard: aus</span></label>` : `
        <label class="efield-check">${escapeHtml(f.label)}
            <input type="number" class="els-gap" data-ls="sheetTest" data-ls-key="${f.key}" step="0.1" min="0"
              value="${data[f.key] ?? ''}" placeholder="${escapeHtml(f.placeholder ?? '')}"> ${escapeHtml(f.unit ?? '')}
            <span class="efield-hint">Standard: ${escapeHtml(f.placeholder ?? '')}</span></label>`)
        .join('');
}
