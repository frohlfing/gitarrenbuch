/**
 * Die Ansicht "Text & Akkorde" als HTML (Inhalt aus buildTextModel() in lib/textmodel.js).
 */

import {chordDiagramSvg} from './chorddiagram.js';
import {escapeHtml} from '../lib/format.js';

/** @typedef {import('../lib/textmodel.js').LinePart} LinePart */
/** @typedef {import('../lib/textmodel.js').TextLine} TextLine */
/** @typedef {import('../lib/textmodel.js').TextModel} TextModel */

// noinspection JSUnusedGlobalSymbols: für Leadsheet und Druck, noch ohne Aufrufer

/**
 * Alle Griffbilder des Songs in der Reihenfolge des ersten Anschlags. Für Leadsheet und Druck gedacht; der Player
 * zeigt nur den aktuellen Akkord.
 * @param {TextModel} model Inhalt aus buildTextModel()
 * @returns {string} HTML, leer ohne Griffbilder
 */
export function renderChordDiagrams(model) {
    return model.chords.filter(c => c.grip).map(c => chordDiagramSvg(c.name, c.grip)).join('');
}

/**
 * Zeichnet die Ansicht als HTML: je Abschnitt die Zeilen (die Griffbilder darüber zeichnet renderChordDiagrams()).
 * Jede Silbe steht mit ihren Akkorden in einem eigenen Block (Akkord oben, Silbe unten), so sitzt der Akkord auch in
 * Proportionalschrift genau über ihr, und lange Zeilen brechen auf schmalen Bildschirmen zwischen den Silben um. Jeder
 * Teil trägt seine Zeit (data-t, Ticks in Abspielreihenfolge), ein Taktanfang zusätzlich data-bar; daran hebt der
 * Player beim Abspielen den aktuellen Takt und die aktuelle Silbe hervor. Taktzeilen sehen aus wie die
 * Akkordzeile einer Textzeile, nur ohne Text. In einem Takt ohne Silbe steht jeder Akkord an seiner Stelle im Takt
 * (placedHtml()): "|C  |" am Taktanfang, "| C |" in der Mitte, "|  C|" am Ende; der Takt bleibt so breit wie mit den
 * Namen hintereinander. Ändert sich mit einem Takt die Taktart, steht sie klein hinter seinem Strich (tsHtml()), in
 * Songs mit mehreren Taktarten auch am ersten Takt jedes Abschnitts. Ein Abschnitt kann einen Zusatz neben dem Namen
 * tragen (note, z. B. "-/-" auf dem Leadsheet für einen Abschnitt, der schon da war, siehe collapseSections() in
 * js/ui/sheetview.js).
 * @param {{sections: {name: string, lines: TextLine[], note?: string}[]}} model Inhalt aus buildTextModel()
 * @returns {string} HTML
 */
export function renderTextView(model) {
    if (!model.sections.length) return '<p class="empty">Dieser Song hat weder Text noch Akkorde.</p>';
    const barline = '<span class="tv-barline">|</span>';
    // Platzhalter so breit wie ein Taktstrich: Ein Auftakt ohne Akkord in einer Taktzeile behält seinen Platz.
    const spacer = '<span class="tv-barline tv-nobar">|</span>';

    /**
     * Ob die Akkorde eines Takts ohne Silbe an ihre Stelle im Takt rücken: sobald einer nicht am Taktanfang steht
     * (der erste später oder mehrere im Takt). Ein Akkord allein am Taktanfang steht wie gewohnt hinter dem Strich.
     * @type {(p: LinePart) => boolean}
     */
    const placed = p => !p.text && !!p.length && !!p.at?.length && (p.at[0] > 0 || p.at.length > 1);

    /**
     * Akkorde an ihrer Stelle im Takt. Die Breite gibt eine unsichtbare Kopie der Namen hintereinander vor (tv-ghost,
     * mit dem Abstand zum nächsten Takt), so bleibt der Takt so breit wie ohne Platzierung. Darüber liegt je Akkord
     * ein Abschnitt bis zum nächsten bzw. bis zum Taktende, so breit wie sein Anteil an der Zeit (flex-grow bei
     * Breite 0, aber nie schmaler als der Name), davor ein leerer bis zum ersten.
     * @type {(p: LinePart) => string} HTML
     */
    const placedHtml = p => {
        const shares = [...p.at.map(at => at / p.length), 1];
        const segment = (grow, html = '') => `<span class="tv-at" style="flex: ${Number(grow.toFixed(3))} 1 0">${html}</span>`;
        const spots = (shares[0] > 0 ? segment(shares[0]) : '')
            + p.chords.map((name, k) => segment(shares[k + 1] - shares[k], escapeHtml(name))).join('');
        return `<span class="tv-place"><span class="tv-ghost">${escapeHtml(p.chords.join(' '))}</span>`
            + `<span class="tv-spots">${spots}</span></span>`;
    };

    /**
     * Taktart hinter dem Taktstrich, klein und übereinander wie in den Noten (z. B. 3 über 4).
     * @type {(ts: string) => string} HTML
     */
    const tsHtml = ts => {
        const [num, den] = ts.split('/');
        return `<span class="tv-ts" title="Taktart ${escapeHtml(ts)}"><span>${escapeHtml(num)}</span><span>${
            escapeHtml(den)}</span></span>`;
    };

    /** @type {(p: LinePart, keep: boolean) => string} keep: ohne Strich und Akkord den Platz des Strichs freihalten */
    const chordHtml = (p, keep) => (p.bar ? barline + (p.ts ? tsHtml(p.ts) : '') : keep && !p.chords.length ? spacer : '')
        + (placed(p) ? placedHtml(p) : escapeHtml(p.chords.join(' ')));
    const line = l => {
        if (l.hint !== undefined) return `<div class="tv-line tv-hint">${escapeHtml(l.hint)}</div>`;
        const parts = l.bars ? l.bars.map(b => ({
            t: b.t, text: '', bar: !b.anacrusis, chords: b.chords, at: b.at, length: b.length, ts: b.ts,
        })) : l.parts;
        // Ein Strich schließt die Zeile, wenn mit ihr ein Takt endet.
        const close = l.closed ? `<span class="tv-part tv-empty"><span class="tv-chord">${barline}</span><span class="tv-syl"> </span></span>` : '';
        return `<div class="tv-line${l.bars ? ' tv-barrow' : ''}">${parts.map(p => {
            // Silben mit Bindestrich gehören zum nächsten Wort: ohne Leerzeichen anschließen. Dehnt ein Akkord oder
            // Taktstrich die Silbe, füllt ein Strich die Lücke im Wort (tv-stretch).
            const joined = p.text.endsWith('-');
            // Ein Takt ohne Silbe braucht trotzdem die Höhe einer Textzeile, sonst rutscht sein Akkord nach unten.
            const word = joined ? p.text.slice(0, -1) : p.text ? p.text + ' ' : ' ';
            const classes = ['tv-part', joined && (p.chords.length || p.bar) ? 'tv-stretch' : '', p.text ? '' : 'tv-empty',
                placed(p) ? 'tv-placed' : ''];
            return `<span class="${classes.filter(Boolean).join(' ')}" data-t="${p.t}"${p.bar ? ' data-bar' : ''}>`
                + `<span class="tv-chord">${chordHtml(p, !!l.bars)}</span>`
                + `<span class="tv-syl">${escapeHtml(word)}</span></span>`;
        }).join('')}${close}</div>`;
    };
    return `
    ${model.sections.map(s => `
      <section class="tv-section" data-name="${escapeHtml(s.name ?? '')}">
        ${s.name ? `<h3><span class="tv-name">${escapeHtml(s.name)}</span>${s.note ? ` <span class="tv-note">${escapeHtml(s.note)}</span>` : ''}${
            s.comment ? ` <span class="tv-comment">${escapeHtml(s.comment)}</span>` : ''}</h3>`
        : ''}
        ${s.lines.map(line).join('')}
      </section>`).join('')}
  `;
}
