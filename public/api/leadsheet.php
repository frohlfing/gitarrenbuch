<?php

/**
 * Angaben für das Leadsheet (score.json neben score.atex; Aufbau siehe Typ Sheet in public/js/lib/sheetmodel.js).
 * Ein eigener Endpunkt statt PUT api/songs.php: Der Editor speichert sie mit den Noten, das Formular "Stammdaten"
 * getrennt davon; so überschreibt keiner die Änderungen des anderen.
 *
 * GET /api/leadsheet.php?slug=xyz              -> Inhalt, fehlende Felder leer. Kein Token nötig.
 * GET /api/leadsheet.php?slug=xyz&version=<id> -> dasselbe aus einem Stand im Verlauf (id aus score.php?history=1).
 * PUT /api/leadsheet.php?slug=xyz              -> ersetzt score.json; der bisherige Stand kommt in den Verlauf (mit
 *                                                 &note=… samt Notiz), außer mit &keep=0. Antwort: der Song.
 *                                                 Token nötig.
 */

require_once __DIR__ . '/../../config.php';
require_once __DIR__ . '/lib/http.php';
require_once __DIR__ . '/lib/crud.php';
require_once __DIR__ . '/lib/file_store.php';

/**
 * Höchstzahl der Patterns und der Tab-Stellen je Song.
 * @var int
 */
const LEADSHEET_MAX_ITEMS = 50;

/**
 * Höchster Index eines Takts (ein Song hat selten mehr als 300 Takte).
 * @var int
 */
const LEADSHEET_MAX_BAR = 4999;

/**
 * Höchstzahl der Takte pro Zeile (wie BARS_PER_ROW_MAX in js/lib/sheetmodel.js).
 * @var int
 */
const LEADSHEET_BARS_PER_ROW_MAX = 12;

/**
 * Höchstzahl der Takte ohne Text pro Zeile auf dem Leadsheet (wie TEXT_BARS_PER_ROW_MAX in js/lib/sheetmodel.js).
 * @var int
 */
const LEADSHEET_TEXT_BARS_PER_ROW_MAX = 32;

/**
 * Kürzt einen Freitext und prüft seine Länge.
 * @param mixed $value Wert aus dem Body
 * @param string $what Bezeichnung für die Fehlermeldung
 * @param int $max höchste Länge in Zeichen
 * @return string
 */
function leadsheet_text(mixed $value, string $what, int $max = 200): string
{
    if ($value !== null && !is_string($value)) {
        json_error(400, "$what muss Text sein");
    }
    $text = trim((string)$value);
    if (mb_strlen($text) > $max) {
        json_error(400, "$what ist zu lang (höchstens $max Zeichen)");
    }
    return $text;
}

/**
 * Prüft ein Pattern des Leadsheets (SheetPattern in js/lib/sheetmodel.js): Anschläge, Überschrift, Akkordzeilen. Die
 * Schreibweise der Anschläge prüft der Editor (patternError() in js/lib/patterns.js).
 * @param mixed $pattern Eintrag aus dem Request
 * @param string $what Bezeichnung für Fehlermeldungen
 * @return array{technique: string, timeSignature: string, grid: int, bars?: int, strokes?: string, steps?: string,
 *               when: string, shown: bool, chords?: array<int, array>}
 */
function leadsheet_pattern(mixed $pattern, string $what): array
{
    if (!is_array($pattern)) {
        json_error(400, "$what muss ein Objekt sein");
    }
    $technique = $pattern['technique'] ?? null;
    if ($technique !== 'strumming' && $technique !== 'picking') {
        json_error(400, "$what: technique muss strumming oder picking sein");
    }
    $grid = $pattern['grid'] ?? null;
    if ($grid !== 8 && $grid !== 16) {
        json_error(400, "$what: grid muss 8 oder 16 sein");
    }
    $timeSignature = $pattern['timeSignature'] ?? null;
    if (!is_string($timeSignature) || !preg_match('#^\d{1,2}/\d{1,2}$#', $timeSignature)) {
        json_error(400, "$what: timeSignature ungültig");
    }
    // Zahl der Takte (zwei Takte nebeneinander), wahlweise; gespeichert nur, wenn es mehr als einer ist.
    $bars = $pattern['bars'] ?? 1;
    if (!is_int($bars) || $bars < 1 || $bars > 4) {
        json_error(400, "$what: bars muss 1 bis 4 sein");
    }
    // Akkordzeilen über dem Raster (je Zeile {slot, name}), wahlweise.
    $chords = $pattern['chords'] ?? [];
    if (!is_array($chords) || !array_is_list($chords) || count($chords) > 20) {
        json_error(400, "$what: chords muss eine Liste sein");
    }
    $cleanChords = [];
    foreach ($chords as $line) {
        if (!is_array($line) || !array_is_list($line) || count($line) > 64) {
            json_error(400, "$what: Akkordzeile ungültig");
        }
        $cleanChords[] = array_map(function ($chord) use ($what) {
            if (!is_array($chord) || !is_int($chord['slot'] ?? null) || $chord['slot'] < 0 || $chord['slot'] > 64) {
                json_error(400, "$what: Akkord ungültig");
            }
            return ['slot' => $chord['slot'], 'name' => leadsheet_text($chord['name'] ?? '', "$what: Akkord", 40)];
        }, $line);
    }
    $field = $technique === 'strumming' ? 'strokes' : 'steps';
    return ['technique' => $technique, 'timeSignature' => $timeSignature, 'grid' => $grid]
        + ($bars > 1 ? ['bars' => $bars] : [])
        + [$field => leadsheet_text($pattern[$field] ?? '', "$what: $field", 400),
            'when' => leadsheet_text($pattern['when'] ?? '', "$what: when"), 'shown' => ($pattern['shown'] ?? true) !== false]
        + ($cleanChords ? ['chords' => $cleanChords] : []);
}

/**
 * Prüft den Inhalt und bringt ihn in die gespeicherte Form (Tab-Stellen nach Takt sortiert).
 * @param array $data dekodierter Body
 * @return array{patterns: array<int, array>, tabs: array<int, array>, chords: array<string, bool>,
 *               links: array<int, array>, instructions: string, image: ?array{file: string, width: int, caption?: string}}
 */
function validate_leadsheet(array $data): array
{
    $patterns = $data['patterns'] ?? [];
    $tabs = $data['tabs'] ?? [];
    if (!is_array($patterns) || !array_is_list($patterns) || count($patterns) > LEADSHEET_MAX_ITEMS) {
        json_error(400, 'patterns muss eine Liste mit höchstens ' . LEADSHEET_MAX_ITEMS . ' Einträgen sein');
    }
    if (!is_array($tabs) || !array_is_list($tabs) || count($tabs) > LEADSHEET_MAX_ITEMS) {
        json_error(400, 'tabs muss eine Liste mit höchstens ' . LEADSHEET_MAX_ITEMS . ' Einträgen sein');
    }
    $cleanPatterns = [];
    foreach ($patterns as $k => $pattern) {
        $cleanPatterns[] = leadsheet_pattern($pattern, 'Pattern ' . ($k + 1));
    }
    $cleanTabs = [];
    foreach ($tabs as $k => $tab) {
        $from = is_array($tab) ? ($tab['from'] ?? null) : null;
        $to = is_array($tab) ? ($tab['to'] ?? null) : null;
        if (!is_int($from) || !is_int($to) || $from < 0 || $to < $from || $to > LEADSHEET_MAX_BAR) {
            json_error(400, 'Tab ' . ($k + 1) . ': from/to ungültig');
        }
        // Eigene Takte pro Zeile der Tab: fehlt oder 0 heißt wie im Song (barsPerRow).
        $perRow = $tab['barsPerRow'] ?? 0;
        if (!is_int($perRow) || $perRow < 0 || $perRow > LEADSHEET_BARS_PER_ROW_MAX) {
            json_error(400, 'Tab ' . ($k + 1) . ': barsPerRow muss eine ganze Zahl von 0 bis '
                . LEADSHEET_BARS_PER_ROW_MAX . ' sein');
        }
        $cleanTabs[] = ['from' => $from, 'to' => $to, 'track' => leadsheet_text($tab['track'] ?? '', 'Tab ' . ($k + 1) . ': track'), 'label' => leadsheet_text($tab['label'] ?? '', 'Tab ' . ($k + 1) . ': label'),]
            + (trim((string)($tab['subtitle'] ?? '')) !== ''
                ? ['subtitle' => leadsheet_text($tab['subtitle'], 'Tab ' . ($k + 1) . ': subtitle')] : [])
            + ($perRow ? ['barsPerRow' => $perRow] : []);
    }
    usort($cleanTabs, fn($a, $b) => [$a['from'], $a['to']] <=> [$b['from'], $b['to']]);

    // Takte, die in "Text & Akkorde" durch einen Hinweis ersetzt sind; text darf leer sein.
    $cuts = $data['cuts'] ?? [];
    if (!is_array($cuts) || !array_is_list($cuts) || count($cuts) > LEADSHEET_MAX_ITEMS) {
        json_error(400, 'cuts muss eine Liste mit höchstens ' . LEADSHEET_MAX_ITEMS . ' Einträgen sein');
    }
    $cleanCuts = [];
    foreach ($cuts as $k => $cut) {
        $from = is_array($cut) ? ($cut['from'] ?? null) : null;
        $to = is_array($cut) ? ($cut['to'] ?? null) : null;
        if (!is_int($from) || !is_int($to) || $from < 0 || $to < $from || $to > LEADSHEET_MAX_BAR) {
            json_error(400, 'Ersetzte Takte ' . ($k + 1) . ': from/to ungültig');
        }
        $cleanCuts[] = ['from' => $from, 'to' => $to, 'text' => leadsheet_text($cut['text'] ?? '', 'Ersetzte Takte ' . ($k + 1) . ': text'),];
    }
    usort($cleanCuts, fn($a, $b) => [$a['from'], $a['to']] <=> [$b['from'], $b['to']]);

    $chords = $data['chords'] ?? [];
    if (!is_array($chords) || count($chords) > 200) {
        json_error(400, 'chords muss ein Objekt mit höchstens 200 Einträgen sein');
    }
    $cleanChords = [];
    foreach ($chords as $name => $shown) {
        if (!is_bool($shown) || mb_strlen((string)$name) > 40) {
            json_error(400, "Griffbild '$name' ungültig");
        }
        $cleanChords[(string)$name] = $shown;
    }
    // Kommentar je Abschnitt, der nicht ausgeschrieben wird (voller Name → Text).
    $notes = $data['sectionNotes'] ?? [];
    if (!is_array($notes) || (count($notes) > 0 && array_is_list($notes)) || count($notes) > LEADSHEET_MAX_ITEMS) {
        json_error(400, 'sectionNotes muss ein Objekt mit höchstens ' . LEADSHEET_MAX_ITEMS . ' Einträgen sein');
    }
    $cleanNotes = [];
    foreach ($notes as $name => $text) {
        $name = leadsheet_text((string)$name, 'Abschnittsname', 80);
        $text = leadsheet_text($text, "Kommentar zu $name");
        if ($name !== '' && $text !== '') {
            $cleanNotes[$name] = $text;
        }
    }

    $links = $data['links'] ?? [];
    if (!is_array($links) || !array_is_list($links) || count($links) > 10) {
        json_error(400, 'links muss eine Liste mit höchstens 10 Einträgen sein');
    }
    $cleanLinks = [];
    foreach ($links as $k => $link) {
        $url = leadsheet_text(is_array($link) ? ($link['url'] ?? '') : null, 'Link ' . ($k + 1) . ': url', 500);
        if ($url === '') {
            continue;
        }
        if (!preg_match('~^https?://\S+$~i', $url)) {
            /** @noinspection HttpUrlsUsage */
            json_error(400, 'Link ' . ($k + 1) . ': Adresse muss mit http:// oder https:// beginnen');
        }
        $cleanLinks[] = ['label' => leadsheet_text($link['label'] ?? '', 'Link ' . ($k + 1) . ': label', 80), 'url' => $url,];
    }

    // Bild aus den Uploads (Dateiname) mit Breite in % der Seite; fehlt oder null: keins.
    $image = $data['image'] ?? null;
    $cleanImage = null;
    if ($image !== null) {
        $file = is_array($image) ? ($image['file'] ?? null) : null;
        $width = is_array($image) ? ($image['width'] ?? null) : null;
        if (!is_string($file) || $file === '' || str_contains($file, '/') || str_contains($file, '\\')
            || !is_int($width) || $width < 10 || $width > 100) {
            json_error(400, 'image ungültig (file: Dateiname in den Uploads, width: 10 bis 100)');
        }
        $cleanImage = ['file' => $file, 'width' => $width];
        $caption = leadsheet_text($image['caption'] ?? '', 'image: caption');
        if ($caption !== '') {
            $cleanImage['caption'] = $caption;
        }
    }

    $barsPerRow = $data['barsPerRow'] ?? 0;
    if (!is_int($barsPerRow) || $barsPerRow < 0 || $barsPerRow > LEADSHEET_BARS_PER_ROW_MAX) {
        json_error(400, 'barsPerRow muss eine ganze Zahl von 0 bis ' . LEADSHEET_BARS_PER_ROW_MAX . ' sein');
    }
    // Takte ohne Text pro Zeile im Liedtext des Leadsheets: fehlt oder 0 heißt wie barsPerRow.
    $textBarsPerRow = $data['textBarsPerRow'] ?? 0;
    if (!is_int($textBarsPerRow) || $textBarsPerRow < 0 || $textBarsPerRow > LEADSHEET_TEXT_BARS_PER_ROW_MAX) {
        json_error(400, 'textBarsPerRow muss eine ganze Zahl von 0 bis ' . LEADSHEET_TEXT_BARS_PER_ROW_MAX . ' sein');
    }

    return ['patterns' => $cleanPatterns, 'tabs' => $cleanTabs, 'cuts' => $cleanCuts, 'chords' => $cleanChords, 'links' => $cleanLinks, 'instructions' => leadsheet_text($data['instructions'] ?? '', 'instructions', LEADSHEET_TEXT_MAX), 'image' => $cleanImage, 'sectionNotes' => (object)$cleanNotes, 'layout' => leadsheet_layout($data['layout'] ?? null), 'barsPerRow' => $barsPerRow, 'textBarsPerRow' => $textBarsPerRow,];
}

/**
 * Layout ohne Angabe (wie DEFAULT_LAYOUT in js/lib/sheetmodel.js): eine Seite, einspaltig.
 * @var array<string, bool>
 */
const LEADSHEET_LAYOUT = ['twoPages' => false, 'columns' => false, 'mergeSections' => true, 'compactTabs' => false,
    'tabCounts' => false, 'tabChords' => true, 'tabLyrics' => false];

/**
 * Prüft das Layout aus einem Request; fehlende Angaben bekommen die Vorgabe.
 * @param mixed $layout Wert von "layout" im Body
 * @return array<string, bool> vollständiges Layout
 */
function leadsheet_layout(mixed $layout): array
{
    if ($layout === null) {
        return LEADSHEET_LAYOUT;
    }
    if (!is_array($layout)) {
        json_error(400, 'layout muss ein Objekt sein');
    }
    $result = LEADSHEET_LAYOUT;
    foreach (array_keys(LEADSHEET_LAYOUT) as $key) {
        if (!array_key_exists($key, $layout)) {
            continue;
        }
        $value = $layout[$key];
        if (!is_bool($value)) {
            json_error(400, "layout.$key ist ungültig");
        }
        $result[$key] = $value;
    }
    return $result;
}

$method = $_SERVER['REQUEST_METHOD'];
$slug = (string)($_GET['slug'] ?? '');

try {
    $song = read_song_json($slug);
    if ($song === null) {
        json_error(404, "Song '$slug' nicht gefunden");
    }
    switch ($method) {
        case 'GET':
            $data = isset($_GET['version']) ? score_history_leadsheet($slug, (string)$_GET['version']) : read_leadsheet($slug);
            $result = ['patterns' => is_array($data['patterns'] ?? null) ? array_values($data['patterns']) : [], 'tabs' => is_array($data['tabs'] ?? null) ? array_values($data['tabs']) : [], 'cuts' => is_array($data['cuts'] ?? null) ? array_values($data['cuts']) : [], 'chords' => (object)(is_array($data['chords'] ?? null) ? $data['chords'] : []), 'links' => is_array($data['links'] ?? null) ? array_values($data['links']) : [], 'instructions' => is_string($data['instructions'] ?? null) ? $data['instructions'] : '', 'image' => is_array($data['image'] ?? null) ? $data['image'] : null, 'sectionNotes' => (object)(is_array($data['sectionNotes'] ?? null) ? $data['sectionNotes'] : []), 'layout' => array_merge(LEADSHEET_LAYOUT, array_intersect_key(is_array($data['layout'] ?? null) ? $data['layout'] : [], LEADSHEET_LAYOUT)), 'barsPerRow' => is_int($data['barsPerRow'] ?? null) ? $data['barsPerRow'] : 0, 'textBarsPerRow' => is_int($data['textBarsPerRow'] ?? null) ? $data['textBarsPerRow'] : 0,];
            json_response(200, $result);

        case 'PUT':
            require_token();
            $data = validate_leadsheet(read_json_body());
            if (($_GET['keep'] ?? '1') !== '0' && is_file(song_dir($slug) . '/' . SONG_FILES['score'])) {
                keep_score_history($slug, history_note());
            }
            // Das Layout steht nur da, wenn es von der Vorgabe abweicht (sonst hätte es jeder Song).
            if ($data['layout'] === LEADSHEET_LAYOUT) {
                unset($data['layout']);
            }
            // Auch die ersetzten Takte stehen nur da, wenn es welche gibt.
            if (!$data['cuts']) {
                unset($data['cuts']);
            }
            // Ebenso das Bild.
            if ($data['image'] === null) {
                unset($data['image']);
            }
            // Ebenso die Takte pro Zeile, auch die ohne Text.
            if (!$data['barsPerRow']) {
                unset($data['barsPerRow']);
            }
            if (!$data['textBarsPerRow']) {
                unset($data['textBarsPerRow']);
            }
            // Leere Listen und Texte gelten als keine Angaben.
            $empty = !array_filter($data, static fn($value) => $value !== [] && $value !== '');
            write_leadsheet($slug, $empty ? [] : $data);
            $song['updated'] = date('c');
            write_song_json($slug, $song);
            json_response(200, with_file_flags($slug, $song));

        default:
            json_error(405, "Methode '$method' nicht erlaubt");
    }
} catch (NotFoundException $e) {
    json_error(404, $e->getMessage());
} catch (RuntimeException $e) {
    json_error(500, $e->getMessage());
}
