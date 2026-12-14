<?php

/**
 * Patterns aller Songs: die Strumming und Picking Patterns aus den Leadsheets (score.json, Feld patterns), gleiche
 * zusammengefasst und nach der Zahl der Songs sortiert. Aufbau und Schreibweise der Patterns siehe js/lib/patterns.js.
 *
 * GET /api/patterns.php   -> {"patterns": [{technique, timeSignature, grid, bars?, strokes|steps, count, songs, genres}]}
 *                            count: Zahl der Songs; songs: deren Titel; genres: deren Tags. Kein Token nötig.
 */

require_once __DIR__ . '/../../config.php';
require_once __DIR__ . '/lib/http.php';
require_once __DIR__ . '/lib/crud.php';

/**
 * Sammelt die Patterns aus den Leadsheets aller Songs. Gleich sind Patterns mit gleicher Technik, Taktart, Raster
 * und Schreibweise; ein Song zählt je Pattern einmal, auch wenn er es in mehreren Abschnitten hat.
 * @return array<int, array> Patterns, die häufigsten zuerst
 */
function collect_patterns(): array
{
    $found = [];
    foreach (list_song_slugs() as $slug) {
        $patterns = read_leadsheet($slug)['patterns'] ?? [];
        if (!is_array($patterns) || !$patterns) {
            continue;
        }
        $song = read_song_json($slug) ?? [];
        $title = trim((string)($song['title'] ?? $slug));
        $tags = array_values(array_filter(array_map('strval', (array)($song['tags'] ?? []))));
        $seen = [];
        foreach ($patterns as $p) {
            $technique = is_array($p) ? ($p['technique'] ?? null) : null;
            $field = $technique === 'picking' ? 'steps' : 'strokes';
            $tokens = $p[$field] ?? null;
            if (!in_array($technique, ['strumming', 'picking'], true) || !is_string($tokens) || $tokens === ''
                || !in_array($p['grid'] ?? null, [8, 16], true) || !is_string($p['timeSignature'] ?? null)) {
                continue;
            }
            $bars = is_int($p['bars'] ?? null) && $p['bars'] > 1 ? $p['bars'] : 1;
            $key = "$technique|{$p['timeSignature']}|{$p['grid']}|$bars|$tokens";
            if (isset($seen[$key])) {
                continue;
            }
            $seen[$key] = true;
            $entry = $found[$key] ?? ['technique' => $technique, 'timeSignature' => $p['timeSignature'],
                'grid' => $p['grid']] + ($bars > 1 ? ['bars' => $bars] : [])
                + [$field => $tokens, 'count' => 0, 'songs' => [], 'genres' => []];
            $entry['count']++;
            $entry['songs'][] = $title;
            $entry['genres'] = array_values(array_unique(array_merge($entry['genres'], $tags)));
            $found[$key] = $entry;
        }
    }
    $list = array_values($found);
    foreach ($list as &$entry) {
        sort($entry['songs'], SORT_NATURAL | SORT_FLAG_CASE);
        sort($entry['genres'], SORT_NATURAL | SORT_FLAG_CASE);
    }
    unset($entry);
    usort($list, fn(array $a, array $b) => ($b['count'] <=> $a['count'])
        ?: strnatcmp($a['timeSignature'], $b['timeSignature']));
    return $list;
}

$method = $_SERVER['REQUEST_METHOD'];

if ($method !== 'GET') {
    json_error(405, "Methode '$method' nicht erlaubt");
}
json_response(200, ['patterns' => collect_patterns()]);
