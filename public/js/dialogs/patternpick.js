/**
 * Dialog "Pattern auswählen" (Knopf "…" an einem Pattern im Leadsheet-Editor): zeigt die unterschiedlichen Rhythmen
 * einer Spur, je Takt abgeleitet (deriveBar() in lib/patterns.js), die häufigsten zuerst, gefiltert nach Abschnitt.
 * Wahlweise "Mit Akkorden": Über dem Raster steht je Akkordfolge seiner Takte eine Akkordzeile (wie im Dialog
 * "Rhythmus ableiten" mit "Rhythmen anhand der Akkorde unterscheiden"); ein gleicher Rhythmus bleibt eine Karte.
 * Nur zum Ansehen und Auswählen: Ein Klick übernimmt den Rhythmus (mit Akkorden auch die Akkordzeilen), geändert
 * wird er danach im Leadsheet-Editor.
 */

import {escapeHtml} from '../lib/format.js';
import {chordsTrack, hasStrings, markedTrackName, markWip, parseScore} from '../lib/notation.js';
import {chordTimeline, deriveBar, TECHNIQUES} from '../lib/patterns.js';
import {rowChordLines, sectionParts} from '../lib/rhythmhint.js';
import {gridToSvg, patternGridHtml} from '../ui/sheetview.js';
import {closeOverlay, isOverlayOpen, openOverlay, openStackedOverlay} from '../ui/overlay.js';

/** @typedef {import('../../../types/alphatab').model.Score} Score */
/** @typedef {import('../../../types/alphatab').model.Track} Track */
/** @typedef {import('../lib/patterns.js').DerivedPattern} DerivedPattern */

/** Spurnamen, die die Technik verraten (Vorauswahl der Spur). */
const TRACK_NAMES = {strumming: /strum|rhyth|begleit/i, picking: /pick|finger|zupf/i};

/**
 * Ein Rhythmus der Spur mit den Takten, in denen er vorkommt.
 * @typedef {Object} PickRhythm
 * @property {DerivedPattern} pattern Rhythmus
 * @property {number[]} bars Takte (Index)
 */

/**
 * Spuren, aus denen sich Patterns ablesen lassen: sechs Saiten.
 * @param {Score} score Noten
 * @returns {Track[]}
 */
function pickTracks(score) {
    return score.tracks.filter(t => hasStrings(t.staves[0]) && t.staves[0].tuning.length === 6);
}

/**
 * Vorausgewählte Spur: die, deren Name die Technik verrät, sonst die Akkordspur, sonst die erste.
 * @param {Score} score Noten
 * @param {'strumming'|'picking'} technique Technik
 * @returns {?Track}
 */
function defaultTrack(score, technique) {
    const tracks = pickTracks(score);
    const chords = chordsTrack(score);
    return tracks.find(t => TRACK_NAMES[technique].test(t.name)) ?? (tracks.includes(chords) ? chords : tracks[0]) ?? null;
}

/**
 * Die unterschiedlichen Rhythmen einer Spur, je Takt abgeleitet; gleiche zusammengefasst, die häufigsten zuerst.
 * @param {Score} score Noten (frisch eingelesen, mit Abspielzeiten)
 * @param {Track} track Spur
 * @param {'strumming'|'picking'} technique Technik
 * @returns {PickRhythm[]}
 */
function trackRhythms(score, track, technique) {
    /** @type {Map<string, PickRhythm>} */
    const found = new Map();
    for (const bar of track.staves[0].bars) {
        const pattern = deriveBar(bar, technique);
        if (!pattern) continue;
        const key = `${pattern.timeSignature}|${pattern.grid}|${pattern.tokens.join(' ')}`;
        const entry = found.get(key) ?? {pattern, bars: []};
        entry.bars.push(bar.index);
        found.set(key, entry);
    }
    return [...found.values()].sort((a, b) => b.bars.length - a.bars.length);
}

/**
 * Gewählter Rhythmus; mit "Mit Akkorden" auch seine Akkordzeilen (Rasterplatz und Name, wie SheetPattern.chords).
 * @typedef {DerivedPattern & {chords?: {slot: number, name: string}[][]}} PickedPattern
 */

/**
 * Öffnet die Auswahl über dem Leadsheet-Editor.
 * @param {import('../pages/editor.js').NoteEditor} editor Bearbeitungsseite
 * @param {'strumming'|'picking'} technique Technik
 * @returns {Promise<?PickedPattern>} der gewählte Rhythmus; null bei "Abbrechen"
 */
export function pickPattern(editor, technique) {
    const score = parseScore(editor.alphaTab, editor.tex);
    markWip(score, editor.sheet.wip);
    const tracks = pickTracks(score);
    let track = defaultTrack(score, technique);
    const parts = sectionParts(score);
    const labels = [...new Set(parts.map(p => p.label))];
    const events = chordTimeline(score);
    let filter = '';
    // "Mit Akkorden": die Akkordzeilen über dem Raster.
    let withChords = false;
    const html = `
        <h2>${escapeHtml(TECHNIQUES[technique])} auswählen</h2>
        <div class="pp-tools">
            <label class="form-field">Spur
                <select id="ppTrack">${tracks.map(t => `<option value="${t.index}"${t === track ? ' selected' : ''}>${
                    escapeHtml(markedTrackName(t))}</option>`).join('')}</select></label>
            <label class="form-field">Abschnitt
                <select id="ppFilter"><option value="">Alle</option>${labels.map(l =>
                    `<option value="${escapeHtml(l)}">${escapeHtml(l)}</option>`).join('')}</select></label>
            <div class="rh-switches">
                <label class="rh-switch"
                  title="Je Akkordfolge der Takte eine Akkordzeile über dem Raster; beim Übernehmen kommen sie mit">
                    <input type="checkbox" role="switch" class="switch" id="ppChords"> Mit Akkorden
                </label>
            </div>
        </div>
        <div class="pp-list" id="ppList"></div>
        <div class="struct-actions">
            <button class="btn" type="button" id="ppCancel">Abbrechen</button>
        </div>
    `;
    if (isOverlayOpen()) openStackedOverlay(html);
    else openOverlay(html);
    const list = /** @type {HTMLElement} */ (document.getElementById('ppList'));

    /** Rhythmen der gewählten Spur, so wie gezeigt (Index = data-pp). @type {PickRhythm[]} */
    let shown = [];
    const draw = () => {
        const inFilter = new Set(filter ? parts.filter(p => p.label === filter)
            .flatMap(p => Array.from({length: p.to - p.from + 1}, (_, k) => p.from + k)) : []);
        shown = (track ? trackRhythms(score, track, technique) : [])
            .map(r => filter ? {...r, bars: r.bars.filter(i => inFilter.has(i))} : r)
            .filter(r => r.bars.length).sort((a, b) => b.bars.length - a.bars.length);
        const where = r => [...new Set(r.bars.map(i => parts.find(p => i >= p.from && i <= p.to)?.label)
            .filter(Boolean))].join(', ');
        list.innerHTML = shown.map((r, k) => `
            <button type="button" class="pp-item" data-pp="${k}" title="Diesen Rhythmus übernehmen">
                ${patternGridHtml(r.pattern, false, false, withChords ? rowChordLines(score, events, r) : [])}
                <span class="efield-hint">${r.bars.length} ${r.bars.length === 1 ? 'Takt' : 'Takte'}${
                    where(r) ? ` · ${escapeHtml(where(r))}` : ''}</span>
            </button>
        `).join('') || '<p class="efield-hint">In dieser Spur gibt es hier keinen Rhythmus.</p>';
        // Die Raster als SVG wie überall (gesetzt sind sie jetzt).
        gridToSvg(list.querySelectorAll('table.pgrid'));
    };
    draw();
    return new Promise(resolve => {
        document.getElementById('ppTrack').addEventListener('change', e => {
            track = score.tracks[Number((/** @type {HTMLSelectElement} */ (e.target)).value)] ?? null;
            draw();
        });
        document.getElementById('ppFilter').addEventListener('change', e => {
            filter = (/** @type {HTMLSelectElement} */ (e.target)).value;
            draw();
        });
        document.getElementById('ppChords')?.addEventListener('change', e => {
            withChords = (/** @type {HTMLInputElement} */ (e.target)).checked;
            draw();
        });
        document.getElementById('ppCancel').addEventListener('click', () => {
            closeOverlay();
            resolve(null);
        });
        list.addEventListener('click', e => {
            const item = /** @type {?HTMLElement} */ ((/** @type {HTMLElement} */ (e.target)).closest('[data-pp]'));
            if (!item) return;
            const rhythm = shown[Number(item.dataset.pp)];
            closeOverlay();
            if (!rhythm) return resolve(null);
            const chords = withChords ? rowChordLines(score, events, rhythm) : [];
            resolve(chords.length ? {...rhythm.pattern, chords} : rhythm.pattern);
        });
    });
}
