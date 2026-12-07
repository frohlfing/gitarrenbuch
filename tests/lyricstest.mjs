/**
 * Prüft die Zuordnung des Liedtexts zu den Schlägen (setLyricsText() in public/js/lib/notation.js) an allen Songs mit
 * Liedtext in data/songs, so wie das Feld "Liedtext" auf der Bearbeitungsseite sie auslöst. Geändert wird nichts: Jede
 * Probe liest die Partitur neu ein.
 *
 * Proben je Song (Grundsatz: Was am Text gleich bleibt, bleibt auf seinem Schlag; keine Änderung verschiebt andere
 * Silben):
 *   - Rundlauf: der eigene Text, gespeichert und neu eingelesen, ergibt denselben Text, keine Silbe wandert.
 *   - Auftakt: die letzten Wörter eines Abschnitts an den Anfang der ersten Zeile des nächsten (z. B. "A ve-ry mer-ry"
 *     zum Chorus, "So this is Christ-" zum Verse 1). Nichts wird rot, keine Silbe wandert, der Text steht danach so da.
 *   - Zurück: Wörter eines Auftakts (vor dem Anfang des Abschnitts gesungen) ans Ende des Abschnitts davor (z. B.
 *     "Sing-in':" zum Verse). Ebenso.
 *   - Nachlauf: ein Wort, das schon im nächsten Abschnitt gesungen wird, ans Ende des Abschnitts davor. Es bleibt auf
 *     seinem Schlag, der Abschnitt davor bekommt ihn (Nachlauf, LYRICS_TAIL). Andere Silben bleiben in jedem Fall.
 *   - Ersetzen, Löschen, Trennen ("ein" → "e-in"), Zusammenziehen ("mer-ry" → "merry") eines Worts: Nur die Schläge
 *     dieses Worts (und freie Noten in seiner Lücke) ändern sich. Passt es nicht, wird der Abschnitt rot.
 *
 * Aufruf (Node 20): node tests/lyricstest.mjs [Slug …]   ohne Slug alle Songs; Ausgabe: Fehler je Probe, am Ende die
 * Zahlen; Rückgabewert 1 bei Fehlern.
 */

import {cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// public/js sind ES-Module ohne package.json: Eine Kopie mit {"type": "module"} lässt Node sie laden.
const work = mkdtempSync(join(tmpdir(), 'lyricstest-'));
mkdirSync(join(work, 'public', 'vendor'), {recursive: true});
cpSync(join(root, 'public', 'js'), join(work, 'public', 'js'), {recursive: true});
cpSync(join(root, 'public', 'vendor', 'alphatab'), join(work, 'public', 'vendor', 'alphatab'), {recursive: true});
writeFileSync(join(work, 'package.json'), '{"type": "module"}');
const lib = name => import(pathToFileURL(join(work, 'public', 'js', 'lib', name)).href);
const notation = await lib('notation.js');
const textmodel = await lib('textmodel.js');
// alphaTab meldet sich auf der Konsole; nur unsere Ausgabe zählt.
console.debug = console.info = () => {};
const say = console.log.bind(console);
console.log = () => {};
const alphaTab = await notation.loadAlphaTab();

/** Zeile mit Abschnittsnamen im Liedtext ("[Verse 1]"). */
const HEADER = /^\s*\[[^\]]*]\s*$/;

/** Höchstens so viele Fehler je Probe ausführlich. */
const SHOW = 4;

/**
 * Ergebnis je Probe: bestanden, fehlgeschlagen, Beispiele.
 * @type {Map<string, {ok: number, bad: number, notes: string[]}>}
 */
const tally = new Map();

/**
 * Zählt eine Probe.
 * @param {string} kind Probe
 * @param {string} slug Song
 * @param {string} what Beschreibung der Änderung
 * @param {string[]} errors Fehler (leer: bestanden)
 * @returns {void}
 */
function count(kind, slug, what, errors) {
    const t = tally.get(kind) ?? {ok: 0, bad: 0, notes: []};
    tally.set(kind, t);
    if (!errors.length) {
        t.ok++;
        return;
    }
    t.bad++;
    if (t.notes.length < SHOW) t.notes.push(`${slug}: ${what}\n      ${errors.join('\n      ')}`);
}

/**
 * Silbe eines Schlags zum Vergleich: ohne Zeilenumbruch und Leerzeichen drumherum.
 * @param {*} beat Schlag
 * @returns {string}
 */
const syllableOf = beat => (beat.lyrics?.[0] ?? '').replace(/\n/g, '').trim();

/**
 * Liest eine Partitur frisch ein: die Spur mit dem Text, ihre Schläge (erste Stimme) mit Zeit.
 * @param {string} tex alphaTex
 * @returns {{score: *, track: *, beats: {beat: *, t: number}[]}}
 */
function load(tex) {
    const score = notation.parseScore(alphaTab, tex);
    const track = notation.lyricsTrack(score);
    const beats = track.staves[0].bars.flatMap(bar => (bar.voices[0]?.beats ?? [])
        .map(beat => ({beat, t: bar.masterBar.start + beat.playbackStart})));
    return {score, track, beats};
}

/**
 * Verteilt einen Text wie das Feld "Liedtext" (Abschnitte nach dem Stand vor der Änderung) und vergleicht.
 * @param {string} tex alphaTex vorher
 * @param {string} text neuer Liedtext
 * @param {boolean} [save] auch speichern und neu einlesen (writeScore())
 * @returns {{lefts: number[], moved: Set<number>, back: string, before: string[], after: string[], beatsOf: *[][]}}
 *   moved: Indizes der Schläge, deren Silbe sich geändert hat; back: Liedtext danach; beatsOf: je Teil die Indizes der
 *   Schläge seiner Silben
 */
function apply(tex, text, save = false) {
    const {score, track, beats} = load(tex);
    const before = beats.map(b => syllableOf(b.beat));
    const result = notation.setLyricsText(track, text, textmodel.lyricsSectionStarts(score, track));
    const after = beats.map(b => syllableOf(b.beat));
    const moved = new Set(before.map((s, i) => s !== after[i] ? i : -1).filter(i => i >= 0));
    let back = textmodel.lyricsLines(score, track);
    if (save) {
        const again = notation.parseScore(alphaTab, notation.writeScore(alphaTab, score));
        back = textmodel.lyricsLines(again, notation.lyricsTrack(again));
    }
    const index = new Map(beats.map((b, i) => [b.beat, i]));
    const beatsOf = result.beats.map(list => list.map(b => index.get(b)));
    return {lefts: result.lefts, moved, back, before, after, beatsOf};
}

/**
 * Teilt einen Liedtext in Teile: Text vor dem ersten Abschnitt, dann je Abschnittszeile ihre Zeilen.
 * @param {string} text Liedtext
 * @returns {{head: ?string, lines: string[]}[]}
 */
function blocksOf(text) {
    const blocks = [{head: null, lines: []}];
    for (const line of text.split('\n')) {
        if (HEADER.test(line)) blocks.push({head: line, lines: []});
        else blocks.at(-1).lines.push(line);
    }
    return blocks;
}

/**
 * Setzt Teile wieder zum Liedtext zusammen, mit einer Leerzeile vor jedem Abschnitt wie lyricsLines().
 * @param {{head: ?string, lines: string[]}[]} blocks Teile
 * @returns {string}
 */
function joinBlocks(blocks) {
    const out = [];
    for (const b of blocks) {
        const lines = b.lines.filter(l => l.trim());
        if (b.head !== null) {
            if (out.length) out.push('');
            out.push(b.head);
        }
        out.push(...lines);
    }
    return out.join('\n');
}

/**
 * Silben eines Worts mit Schlag (ohne "_").
 * @param {string} word Wort
 * @returns {number}
 */
const sylCount = word => notation.splitSyllables(word).filter(s => s.trim()).length;

/**
 * Hängt Text an Text: nach einer Silbe mit Bindestrich ohne Leerzeichen ("Christ-" "ma-s" → "Christ-ma-s").
 * @param {string} a vorn
 * @param {string} b hinten
 * @returns {string}
 */
const glue = (a, b) => !a ? b : !b ? a : a.endsWith('-') ? a + b : `${a} ${b}`;

/**
 * Kopie der Teile.
 * @param {{head: ?string, lines: string[]}[]} blocks Teile
 * @returns {{head: ?string, lines: string[]}[]}
 */
const clone = blocks => blocks.map(b => ({head: b.head, lines: b.lines.filter(l => l.trim())}));

/**
 * Wörter einer Zeile.
 * @param {string} line Zeile
 * @returns {string[]}
 */
const wordsOf = line => line.split(/\s+/).filter(Boolean);

/**
 * Gemeinsame Prüfungen: keine roten Abschnitte, keine Silbe gewandert, Text danach wie eingegeben.
 * @param {ReturnType<typeof apply>} r Ergebnis
 * @param {string} text eingegebener Text
 * @returns {string[]} Fehler
 */
function strict(r, text) {
    const errors = [];
    const red = r.lefts.map((n, i) => n ? `Teil ${i}: ${n}` : '').filter(Boolean);
    if (red.length) errors.push(`rot: ${red.join(', ')}`);
    if (r.moved.size) {
        const list = [...r.moved].slice(0, 6).map(i => `#${i} "${r.before[i]}" → "${r.after[i]}"`);
        errors.push(`${r.moved.size} Schläge geändert: ${list.join(', ')}`);
    }
    if (r.back !== text) {
        const a = r.back.split('\n');
        const b = text.split('\n');
        const i = b.findIndex((l, k) => l !== a[k]);
        errors.push(`Text danach anders, Zeile ${i + 1}: erwartet "${b[i]}", steht "${a[i]}"`);
    }
    return errors;
}

/**
 * Prüft, dass sich nur erlaubte Schläge geändert haben.
 * @param {ReturnType<typeof apply>} r Ergebnis
 * @param {Set<number>} allowed Schläge, die sich ändern dürfen
 * @returns {string[]} Fehler
 */
function onlyMoved(r, allowed) {
    const extra = [...r.moved].filter(i => !allowed.has(i));
    return extra.length ? [`${extra.length} andere Schläge geändert: ${extra.slice(0, 6)
        .map(i => `#${i} "${r.before[i]}" → "${r.after[i]}"`).join(', ')}`] : [];
}

/**
 * Alle Proben an einem Song.
 * @param {string} slug Song
 * @returns {void}
 */
function testSong(slug) {
    const tex = readFileSync(join(root, 'data', 'songs', slug, 'score.atex'), 'utf8');
    if (!notation.lyricsTrack(notation.parseScore(alphaTab, tex))) return;
    const {score, track, beats} = load(tex);
    const text = textmodel.lyricsLines(score, track);
    if (!notation.splitSyllables(text).some(s => s.trim())) return;
    const starts = textmodel.lyricsSectionStarts(score, track);

    // Rundlauf
    const base = apply(tex, text, true);
    count('Rundlauf', slug, 'eigener Text', strict(base, text));

    const blocks = blocksOf(text);
    // Teil i (0: vor dem ersten Abschnitt) gehört zum Abschnitt i - 1; Anfang des Abschnitts in Ticks.
    const startOf = i => i ? starts[i - 1]?.start ?? Infinity : -Infinity;
    // Schläge der Silben je Teil (aus dem Rundlauf), je Wort der Teil der Liste.
    const wordBeats = i => {
        const list = base.beatsOf[i] ?? [];
        let at = 0;
        return clone(blocks)[i].lines.map(line => wordsOf(line).map(word => {
            const n = sylCount(word);
            const own = list.slice(at, at + n);
            at += n;
            return {word, beats: own};
        }));
    };

    for (let i = 0; i + 1 < blocks.length; i++) {
        const a = clone(blocks)[i];
        const b = clone(blocks)[i + 1];
        if (!a.lines.length || !b.lines.length) continue;
        const name = `${a.head ?? 'Anfang'} → ${b.head}`;
        const lastWords = wordsOf(a.lines.at(-1));

        // Auftakt: die letzten k Wörter von A an den Anfang von B. Bliebe von A nur sein eigener Auftakt (vor seinem
        // Anfang gesungen), stünde der im Text beim Abschnitt davor: nicht darstellbar, ausgelassen.
        const aWords = wordBeats(i).flat();
        for (let k = 1; k <= lastWords.length; k++) {
            const rest = aWords.slice(0, aWords.length - k).flatMap(w => w.beats);
            if (rest.length && rest.every(x => beats[x].t < startOf(i))) continue;
            const next = clone(blocks);
            const moving = lastWords.slice(-k);
            next[i].lines[next[i].lines.length - 1] = lastWords.slice(0, -k).join(' ');
            next[i + 1].lines[0] = glue(moving.join(' '), next[i + 1].lines[0]);
            const newText = joinBlocks(next);
            count('Auftakt', slug, `${name}: "${moving.join(' ')}"`, strict(apply(tex, newText), newText));
        }

        // Zurück: Wörter des Auftakts von B (vor seinem Anfang gesungen) ans Ende von A.
        const first = wordBeats(i + 1)[0] ?? [];
        const pickup = [];
        for (const w of first) {
            if (!w.beats.length || !w.beats.every(x => beats[x].t < startOf(i + 1))) break;
            pickup.push(w);
        }
        for (let j = 1; j <= pickup.length; j++) {
            const next = clone(blocks);
            const moving = pickup.slice(0, j).map(w => w.word);
            next[i].lines[next[i].lines.length - 1] = glue(next[i].lines.at(-1), moving.join(' '));
            next[i + 1].lines[0] = wordsOf(next[i + 1].lines[0]).slice(j).join(' ');
            const newText = joinBlocks(next);
            count('Zurück', slug, `${name}: "${moving.join(' ')}"`, strict(apply(tex, newText), newText));
        }

        // Nachlauf: Auftakt und das erste Wort danach ans Ende von A.
        const after = first[pickup.length];
        if (after?.beats.length && first.length > pickup.length + 1) {
            const next = clone(blocks);
            const moving = first.slice(0, pickup.length + 1).map(w => w.word);
            next[i].lines[next[i].lines.length - 1] = glue(next[i].lines.at(-1), moving.join(' '));
            next[i + 1].lines[0] = wordsOf(next[i + 1].lines[0]).slice(pickup.length + 1).join(' ');
            const newText = joinBlocks(next);
            const r = apply(tex, newText);
            // Erlaubt: die Schläge des Worts, freie Noten, auf die es kommt, gleiche Wörter daneben.
            const free = r.before.map((x, k) => x ? -1 : k).filter(k => k >= 0);
            const errors = onlyMoved(r, new Set([...after.beats, ...free, ...sameNeighbours(base, after.beats)]));
            const red = r.lefts.map((n, k) => n && k !== i ? `Teil ${k}: ${n}` : '').filter(Boolean);
            if (red.length) errors.push(`rot, wo es nicht sein darf: ${red.join(', ')}`);
            if (r.lefts[i] > after.beats.length) errors.push(`Teil ${i}: ${r.lefts[i]} Silben ohne Schlag`);
            if (!r.lefts[i] && r.back !== newText) errors.push('nicht rot, aber Text danach anders');
            count('Nachlauf', slug, `${name}: "${after.word}"`, errors);
        }
    }

    // Wörter ändern: jedes fünfte Wort mit Schlag.
    blocks.forEach((_, i) => {
        wordBeats(i).forEach((line, l) => line.forEach((w, n) => {
            if (!w.beats.length || (n + l * 3 + i) % 5) return;
            const edit = (kind, word) => {
                const next = clone(blocks);
                const words = wordsOf(next[i].lines[l]);
                if (word) words[n] = word;
                else words.splice(n, 1);
                next[i].lines[l] = words.join(' ');
                return joinBlocks(next);
            };
            const own = new Set([...w.beats, ...sameNeighbours(base, w.beats)]);
            const gap = gapAround(base, beats, w.beats);
            // Ersetzen: gleiche Silbenzahl, anderer Text.
            const replaced = w.word.split('-').map((s, k) => `Xq${k}${/[.,!?;:"]$/.test(s) ? s.at(-1) : ''}`).join('-');
            const t1 = edit('ersetzen', replaced);
            const r1 = apply(tex, t1);
            count('Ersetzen', slug, `"${w.word}" → "${replaced}"`, [...onlyMoved(r1, own),
                ...r1.lefts.some(Boolean) ? ['rot'] : [], ...r1.back !== t1 ? ['Text danach anders'] : []]);
            // Löschen
            const t2 = edit('löschen', '');
            const r2 = apply(tex, t2);
            count('Löschen', slug, `"${w.word}"`, [...onlyMoved(r2, own), ...r2.lefts.some(Boolean) ? ['rot'] : []]);
            // Trennen: ein einsilbiges Wort mit mindestens zwei Buchstaben in zwei Silben.
            if (w.beats.length === 1 && /^[A-Za-zÄÖÜäöüß']{2,}/.test(w.word)) {
                const t3 = edit('trennen', `${w.word[0]}-${w.word.slice(1)}`);
                const r3 = apply(tex, t3);
                const errors = onlyMoved(r3, new Set([...own, ...gap]));
                if (r3.lefts.filter((x, k) => k !== i).some(Boolean)) errors.push('anderer Teil rot');
                if (r3.lefts[i] > 1) errors.push(`${r3.lefts[i]} Silben ohne Schlag`);
                count('Trennen', slug, `"${w.word}"`, errors);
            }
            // Zusammenziehen: ein mehrsilbiges Wort zu einer Silbe.
            if (w.beats.length > 1) {
                const t4 = edit('zusammenziehen', w.word.replace(/-/g, ''));
                const r4 = apply(tex, t4);
                count('Zusammenziehen', slug, `"${w.word}"`, [...onlyMoved(r4, own),
                    ...r4.lefts.some(Boolean) ? ['rot'] : []]);
            }
        }));
    });
}

/**
 * Schläge gleicher Silben direkt vor und hinter einem Wort ("oh oh oh", "blow-in in", "zom-bie, zom-bie,"): Wird
 * eins davon gelöscht oder verschoben, ist nicht zu unterscheiden, welches; der Text bleibt derselbe.
 * @param {ReturnType<typeof apply>} base Rundlauf
 * @param {number[]} own Schläge des Worts
 * @returns {number[]} Indizes
 */
function sameNeighbours(base, own) {
    const sung = base.before.map((s, i) => s ? i : -1).filter(i => i >= 0);
    const text = list => list.map(i => base.before[i]).join(' ');
    const out = [];
    const first = sung.indexOf(own[0]);
    const last = sung.indexOf(own.at(-1));
    // Ganze Wiederholungen des Worts und einzelne gleiche Silben an seinen Rändern.
    for (const n of [own.length, 1]) {
        const word = text(n === 1 ? [own[0]] : own);
        for (let k = first - n; k >= 0 && text(sung.slice(k, k + n)) === word; k -= n) {
            out.push(...sung.slice(k, k + n));
        }
        const tail = n === 1 ? text([own.at(-1)]) : word;
        for (let k = last + 1; k + n <= sung.length && text(sung.slice(k, k + n)) === tail; k += n) {
            out.push(...sung.slice(k, k + n));
        }
    }
    return out;
}

/**
 * Freie Noten (ohne Silbe) direkt vor einer Zeit, höchstens n.
 * @param {{beat: *, t: number}[]} beats Schläge
 * @param {number} t Zeit
 * @param {number} n Anzahl
 * @returns {number[]} Indizes
 */
function freeBefore(beats, t, n) {
    const out = [];
    for (let k = beats.findIndex(b => b.t >= t) - 1; k >= 0 && out.length < n; k--) {
        if (syllableOf(beats[k].beat)) break;
        if (beats[k].beat.notes.length) out.push(k);
    }
    return out;
}

/**
 * Freie Noten zwischen der Silbe vor einem Wort und der danach (dort darf eine getrennte Silbe hin).
 * @param {ReturnType<typeof apply>} base Rundlauf
 * @param {{beat: *, t: number}[]} beats Schläge
 * @param {number[]} own Schläge des Worts
 * @returns {number[]} Indizes
 */
function gapAround(base, beats, own) {
    const out = [];
    for (let k = own.at(-1) + 1; k < beats.length && !base.before[k]; k++) if (beats[k].beat.notes.length) out.push(k);
    for (let k = own[0] - 1; k >= 0 && !base.before[k]; k--) if (beats[k].beat.notes.length) out.push(k);
    return out;
}

const wanted = process.argv.slice(2);
const slugs = readdirSync(join(root, 'data', 'songs'))
    .filter(s => existsSync(join(root, 'data', 'songs', s, 'score.atex')) && (!wanted.length || wanted.includes(s)));
try {
    for (const slug of slugs) {
        try {
            testSong(slug);
        } catch (e) {
            count('Absturz', slug, '', [String(e?.stack ?? e).split('\n').slice(0, 3).join(' ')]);
        }
    }
} finally {
    rmSync(work, {recursive: true, force: true});
}
let failed = 0;
for (const [kind, t] of tally) {
    failed += t.bad;
    say(`${t.bad ? 'FEHLER' : 'ok    '} ${kind}: ${t.ok} bestanden, ${t.bad} fehlgeschlagen`);
    for (const note of t.notes) say(`    ${note}`);
}
process.exitCode = failed ? 1 : 0;
