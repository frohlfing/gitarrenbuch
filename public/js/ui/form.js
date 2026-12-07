/**
 * Kleine Helfer für Formulare in Dialogen und Panels.
 */

import {escapeHtml} from '../lib/format.js';

/** Breite der Pfeile rechts in einem Zahlenfeld in Pixeln (stepFromPlaceholder()). */
const SPIN_WIDTH = 20;

/**
 * Pfeil hoch oder runter in einem leeren Zahlenfeld mit einer Zahl als Platzhalter (z. B. Takte pro Zeile einer Tab,
 * Tempo am Cursor), per Taste oder mit der Maus an den Pfeilen im Feld: Das Feld zählt vom Platzhalter aus weiter,
 * nicht vom kleinsten Wert. Für keydown und pointerdown auf einem Behälter der Felder.
 * @param {Event} event Tastendruck oder Mausdruck
 * @returns {void}
 */
export function stepFromPlaceholder(event) {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.type !== 'number' || input.value !== '') return;
    if (event instanceof KeyboardEvent) {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    } else if (!(event instanceof PointerEvent) || event.offsetX < input.clientWidth - SPIN_WIDTH) {
        // Klick in den Text, nicht auf die Pfeile.
        return;
    }
    const preset = Number(input.placeholder);
    if (!Number.isInteger(preset) || preset <= 0) return;
    input.value = String(preset);
    // Mit der Taste zählt der Browser danach wie gewohnt einen Schritt weiter. Mit der Maus nicht: Ändert sich der
    // Wert beim Drücken, trifft der Klick den Pfeil nicht mehr; also selbst zählen (obere Hälfte hoch, untere runter)
    // und melden wie der Browser.
    if (!(event instanceof PointerEvent)) return;
    event.preventDefault();
    input.focus();
    if (event.offsetY < input.clientHeight / 2) input.stepUp();
    else input.stepDown();
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new Event('change', {bubbles: true}));
}

/**
 * Kurzform für document.getElementById(), typisiert als Eingabefeld.
 * @param {string} id ID des Elements
 * @returns {?HTMLInputElement} das Element oder null
 */
export function byId(id) {
    return /** @type {?HTMLInputElement} */ (document.getElementById(id));
}

/**
 * Textfeld mit Beschriftung im Formular eines Dialogs (.form-field).
 * HTML eines einzeiligen Formularfelds mit Label.
 * @param {string} id ID des Eingabefelds
 * @param {string} label Beschriftung (HTML)
 * @param {*} value Vorbelegung, null/undefined ergibt ''
 * @param {string} [attrs] zusätzliche Attribute des input-Elements
 * @returns {string} HTML
 */
export function formField(id, label, value, attrs = '') {
    return `
        <div class="form-field">
            <label for="${id}">${label}</label>
            <input type="text" id="${id}" value="${escapeHtml(value ?? '')}" ${attrs}>
        </div>
    `;
}
