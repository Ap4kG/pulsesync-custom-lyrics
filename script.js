/*
 * Свои тексты — аддон для PulseSync.
 * Тип: legacy script. Работает в главном мире страницы Яндекс Музыки:
 * видит window.pulsesyncApi, localStorage и DOM, поэтому может достать
 * ссылку на аудио из плеера и подложить текст в кэш SP Lyrics.
 */
(function () {
    'use strict';

    var VERSION = '1.0.0';
    var ADDON_ID = 'custom-lyrics';
    var ADDON_NAME = 'Свои тексты';
    var STORE_KEY = 'pulsesync:custom-lyrics:v1';
    var SLOT_SPAN_ID = 'pcl-native-slot';
    var SLOT_ITEM_ID = 'open-custom-lyrics';
    var SP_ADDON_ID = 'spicy-lyrics';
    var SP_PREFIX = 'pulsesync:addon-storage:' + JSON.stringify(SP_ADDON_ID) + ':';
    var SP_DEFAULT_KEY_HASH = '1pxfi69';
    var SP_SOURCES = ['spicy', 'lrclibWord', 'yandexSynced', 'lrclibSynced', 'yandexPlain', 'lrclibPlain'];
    var MAX_AUDIO_BYTES = 250 * 1024 * 1024;
    var MAX_LYRICS_CHARS = 200000;
    var LYRICS_BUTTONS = [
        '[data-test-id="PLAYERBAR_DESKTOP_SYNC_LYRICS_BUTTON"]',
        '[data-test-id="SYNC_LYRICS_BUTTON"]',
        '[data-test-id="TRACK_CONTEXT_MENU_SHOW_SYNC_LYRICS_BUTTON"]'
    ].join(', ');
    var SP_OPEN_BUTTONS = LYRICS_BUTTONS + ', button[data-pulsesync-addon-player-button][aria-label="SP Lyrics"], button[data-pulsesync-addon-player-button][aria-label*="SP Lyrics"]';

    var api = null;
    var playerReady = false;
    var currentTrack = null;
    var currentTrackId = '';
    var spInfo = { present: false, raw: {} };
    var ownSettings = defaults();
    var store = { version: 1, tracks: {} };
    var overlay = null;
    var overlayOpen = false;
    var mode = 'view';
    var editTrack = null;
    var editTrackId = '';
    var editSource = 'manual';
    var editDirty = false;
    var editWordLines = null;
    var editLetterLines = null;
    var previewTimer = 0;
    var previewParsed = null;
    var lastPreviewActive = -1;
    var syncMode = false;
    var transportDragging = false;
    var busy = false;
    var busySince = 0;
    var busyTimer = 0;
    var abortCtl = null;
    var ticker = 0;
    var toastTimer = 0;
    var lastActiveLine = -1;
    var autoScrollLockUntil = 0;
    var lastSeed = { id: '', at: 0 };
    var ensureTimer = 0;
    var observing = false;
    var intervals = [];
    var settingsUnsubs = [];
    var pollTimer = 0;
    var spFooterLast = 0;
    var nativeButtonMissingSince = 0;
    var azLastLookupAt = 0;
    var azBlockedUntil = 0;
    var azArtistCache = {};
    var autoNeuralTimer = 0;
    var autoNeuralTried = {};
    var autoNeuralServerWarned = false;
    var autoSlOnLast = null;
    var settingsAutoSlLast = null;
    var intro = null;
    var introTimer = 0;
    var introCheckSeq = 0;

    function defaults() {
        return {
            deepgramApiKey: '',
            deepgramModel: 'nova-3',
            deepgramLanguage: 'ru',
            linePause: 0.8,
            maxLineChars: 70,
            autoSaveTranscription: true,
            showInSpLyrics: true,
            verboseLogging: false,
            deepseekApiKey: '',
            deepseekModel: 'deepseek-chat',
            deepseekCheck: true,
            azlyricsAuto: false,
            neuralAlignUrl: 'http://127.0.0.1:8765',
            autoNeuralSl: false,
            parenBackingBeta: false
        };
    }

    function log() {
        if (ownSettings.verboseLogging) {
            try {
                var args = Array.prototype.slice.call(arguments);
                args.unshift('[Свои тексты]');
                console.log.apply(console, args);
            } catch (e) {}
        }
    }

    function warn() {
        try {
            var args = Array.prototype.slice.call(arguments);
            args.unshift('[Свои тексты]');
            console.warn.apply(console, args);
        } catch (e) {}
    }

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    function clamp(v, min, max) {
        return Math.min(Math.max(v, min), max);
    }

    function unwrap(value, fallback) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            if ('value' in value) return value.value === undefined ? fallback : value.value;
            if ('default' in value) return value.default === undefined ? fallback : value.default;
        }
        return value === undefined ? fallback : value;
    }

    function boolValue(value, fallback) {
        if (value === true || value === 1 || value === '1' || value === 'true') return true;
        if (value === false || value === 0 || value === '0' || value === 'false') return false;
        return fallback;
    }

    function pickOption(raw, values, fallback) {
        var v = unwrap(raw, fallback);
        if (typeof v === 'number' && isFinite(v)) {
            var i = Math.floor(v);
            return values[i] !== undefined ? values[i] : fallback;
        }
        var s = String(v === undefined || v === null ? '' : v).trim();
        if (!s) return fallback;
        if (values.indexOf(s) >= 0) return s;
        if (/^\d+$/.test(s)) {
            var n = Number(s);
            return values[n] !== undefined ? values[n] : fallback;
        }
        return fallback;
    }

    function fnv1a(str) {
        var h = 2166136261;
        for (var i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 16777619) >>> 0;
        }
        return h.toString(36);
    }

    function titleOf(track) {
        if (!track) return '';
        return String(track.title || track.name || '').trim();
    }

    function versionOf(track) {
        return track && track.version ? String(track.version).trim() : '';
    }

    function fullTitleOf(track) {
        var title = titleOf(track);
        var version = versionOf(track);
        if (title && version && title.indexOf(version) < 0) return title + ' (' + version + ')';
        return title || 'Без названия';
    }

    function artistsOf(track) {
        if (!track) return '';
        var artists = track.artists;
        if (Array.isArray(artists)) {
            return artists.map(function (a) {
                if (typeof a === 'string') return a;
                return a && (a.name || a.title) ? String(a.name || a.title) : '';
            }).filter(Boolean).join(', ');
        }
        if (typeof artists === 'string') return artists;
        if (track.artist) return String(track.artist);
        return '';
    }

    function albumOf(track) {
        if (!track) return '';
        var albums = track.albums;
        if (Array.isArray(albums) && albums.length) {
            var a = albums[0] || {};
            return String(a.title || a.name || '');
        }
        return track.album ? String(track.album) : '';
    }

    function durationMsOf(track) {
        if (!track) return 0;
        var ms = Number(track.durationMs);
        if (isFinite(ms) && ms > 0) return ms;
        var sec = Number(track.duration);
        if (isFinite(sec) && sec > 0) return sec > 10000 ? sec : sec * 1000;
        return 0;
    }

    function coverOf(track) {
        if (!track) return '';
        var uri = track.coverUri || (track.albums && track.albums[0] && track.albums[0].coverUri);
        if (!uri) return '';
        var s = String(uri).trim();
        if (!s) return '';
        if (/^(https?:|blob:|data:)/i.test(s)) return s;
        s = 'https://' + s.replace(/^\/+/, '');
        return s.split('%%').join('600x600');
    }

    function fmtClock(sec) {
        var s = Math.max(0, Math.floor(Number(sec) || 0));
        var h = Math.floor(s / 3600);
        s %= 3600;
        var m = Math.floor(s / 60);
        var r = s % 60;
        return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(r).padStart(2, '0');
    }

    function fmtLrcTime(sec) {
        var s = Math.max(0, Number(sec) || 0);
        var totalCs = Math.round(s * 100);
        var mm = Math.floor(totalCs / 6000);
        var ss = Math.floor((totalCs % 6000) / 100);
        var cs = totalCs % 100;
        return String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0') + '.' + String(cs).padStart(2, '0');
    }

    function fmtBytes(n) {
        var b = Number(n) || 0;
        if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(1) + ' ГБ';
        if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' МБ';
        if (b >= 1024) return (b / 1024).toFixed(0) + ' КБ';
        return b + ' Б';
    }

    function safeFileName(value) {
        var s = String(value || 'lyrics').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
        return (s || 'lyrics').slice(0, 120);
    }

    function normalizeLrcText(text) {
        var s = String(text === undefined || text === null ? '' : text);
        s = s.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
        s = s.split('\n').map(function (line) { return line.replace(/[ \t]+$/g, ''); }).join('\n');
        s = s.replace(/\n{3,}/g, '\n\n').trim();
        if (s.length > MAX_LYRICS_CHARS) s = s.slice(0, MAX_LYRICS_CHARS);
        return s;
    }

    // ------------------------------------------------------------------
    // LRC
    // ------------------------------------------------------------------

    var LRC_TAG_RE = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
    var LRC_META_RE = /^\[([a-zA-Z][a-zA-Z0-9_-]*):(.*)\]$/;
    var LRC_WORD_RE = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;

    function tagSeconds(mm, ss, frac) {
        var f = frac ? Number(frac) / Math.pow(10, String(frac).length) : 0;
        return Number(mm) * 60 + Number(ss) + f;
    }

    function parseWordTags(text, lineStart, offsetSec) {
        LRC_WORD_RE.lastIndex = 0;
        var m;
        var parts = [];
        var last = 0;
        var time = null;
        var found = false;
        var shift = Number(offsetSec) || 0;
        while ((m = LRC_WORD_RE.exec(text))) {
            found = true;
            var before = text.slice(last, m.index);
            if (before) parts.push({ raw: before, time: time === null ? lineStart : time });
            time = Math.max(0, tagSeconds(m[1], m[2], m[3]) - shift);
            last = m.index + m[0].length;
        }
        if (!found) return null;
        var tail = text.slice(last);
        if (tail) parts.push({ raw: tail, time: time === null ? lineStart : time });
        var words = [];
        for (var i = 0; i < parts.length; i++) {
            var raw = parts[i].raw;
            var word = raw.trim();
            if (!word) continue;
            var prev = words[words.length - 1];
            var startsWithSpace = /^\s/.test(raw);
            var isPart = Boolean(prev && !prev._endsSpace && !startsWithSpace);
            words.push({
                text: word,
                start: parts[i].time,
                end: null,
                part: isPart,
                _endsSpace: /\s$/.test(raw)
            });
        }
        for (var j = 0; j < words.length; j++) {
            var next = words[j + 1];
            words[j].end = next ? next.start : Math.max(words[j].start + 0.15, lineStart + 0.5);
            delete words[j]._endsSpace;
        }
        return words.length ? words : null;
    }

    function parseLrc(text) {
        var src = String(text === undefined || text === null ? '' : text);
        src = src.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
        var meta = {};
        var offsetMs = 0;
        var raw = [];
        var lines = src.split('\n');
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (!line) continue;
            var times = [];
            var m;
            while ((m = LRC_TAG_RE.exec(line))) {
                times.push({ mm: Number(m[1]), ss: Number(m[2]), frac: m[3] });
                line = line.slice(m[0].length).trimStart();
            }
            if (!times.length) {
                var metaMatch = LRC_META_RE.exec(line);
                if (metaMatch) {
                    var key = metaMatch[1].toLowerCase();
                    var val = metaMatch[2].trim();
                    if (key === 'offset') offsetMs = Number(val) || 0;
                    else meta[key] = val;
                    continue;
                }
                raw.push({ time: null, text: line.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() });
                continue;
            }
            var textPart = line.trim();
            var textOnly = textPart.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            for (var j = 0; j < times.length; j++) {
                var t = times[j];
                var frac = t.frac ? Number(t.frac) / Math.pow(10, t.frac.length) : 0;
                var sec = t.mm * 60 + t.ss + frac - offsetMs / 1000;
                if (!isFinite(sec) || sec < 0) sec = 0;
                raw.push({
                    time: sec,
                    text: textOnly,
                    words: parseWordTags(textPart, sec, offsetMs / 1000)
                });
            }
        }

        var hasTimes = raw.some(function (x) { return x.time !== null; });
        if (!hasTimes) {
            var staticLines = raw
                .filter(function (x) { return x.text && x.text.trim(); })
                .map(function (x) { return { time: null, endTime: null, text: x.text }; });
            return {
                meta: meta,
                lines: staticLines,
                synced: false,
                plainText: staticLines.map(function (l) { return l.text; }).join('\n')
            };
        }

        var timed = raw
            .filter(function (x) { return x.time !== null; })
            .filter(function (x) { return x.text !== undefined && x.text !== null; })
            .sort(function (a, b) { return a.time - b.time; });

        var all = [];
        for (var k = 0; k < timed.length; k++) {
            var cur = timed[k];
            var nextTime = null;
            for (var q = k + 1; q < timed.length; q++) {
                if (timed[q].time > cur.time) { nextTime = timed[q].time; break; }
            }
            var end = nextTime !== null ? nextTime : cur.time + 8;
            if (!isFinite(end) || end <= cur.time) end = cur.time + 0.5;
            var words = cur.words && cur.words.length ? cur.words.slice() : null;
            if (words) {
                for (var wi = 0; wi < words.length; wi++) {
                    if (!isFinite(words[wi].end) || words[wi].end <= words[wi].start) words[wi].end = words[wi].start + 0.15;
                }
                var lastWordEnd = words[words.length - 1].end;
                if (lastWordEnd > end) end = lastWordEnd;
            }
            all.push({ time: cur.time, endTime: end, text: cur.text, words: words });
        }

        var display = all.filter(function (l) { return l.text && l.text.trim(); });
        return {
            meta: meta,
            lines: display,
            synced: true,
            plainText: display.map(function (l) { return l.text; }).join('\n')
        };
    }

    function toLrc(parsed, options) {
        var meta = parsed.meta || {};
        var tags = [];
        function addTag(key, value) {
            if (value === undefined || value === null) return;
            var v = String(value).replace(/[\r\n\]]+/g, ' ').trim();
            if (v) tags.push('[' + key + ':' + v + ']');
        }
        addTag('ti', meta.ti || meta.title);
        addTag('ar', meta.ar || meta.artist);
        addTag('al', meta.al || meta.album);
        addTag('by', meta.by || 'Свои тексты');
        tags.push('[offset:0]');
        var header = tags.join('\n');
        if (!parsed.synced) {
            return header + '\n\n' + (parsed.lines || []).map(function (l) { return l.text; }).join('\n') + '\n';
        }
        var lines = (parsed.lines || []).slice();
        if (!(options && options.preserveOrder)) {
            lines.sort(function (a, b) { return a.time - b.time; });
        }
        return header + '\n\n' + lines.map(function (l) {
            return '[' + fmtLrcTime(l.time) + ']' + l.text;
        }).join('\n') + '\n';
    }

    function baseMeta(track, by) {
        return {
            ti: fullTitleOf(track),
            ar: artistsOf(track),
            al: albumOf(track),
            by: by || 'Deepgram'
        };
    }

    function tidyLine(text) {
        var t = String(text || '').replace(/\s+/g, ' ').trim();
        if (!t) return '';
        if (!/[A-Za-zА-Яа-яЁё0-9]/.test(t)) return '';
        var first = t.charAt(0);
        if (/[a-zа-яё]/.test(first)) t = first.toUpperCase() + t.slice(1);
        return t;
    }

    var SENTENCE_END_RE = /[.!?…]["»”')\]]*$/;
    var SOFT_END_RE = /[,;:—–-]["»”')\]]*$/;

    function buildLinesFromWords(words, opts) {
        var pause = clamp(Number(opts && opts.pauseSec) || 0.8, 0.2, 3);
        var maxChars = clamp(Number(opts && opts.maxChars) || 70, 25, 140);
        var out = [];
        var cur = null;
        var breakNext = false;

        function cleanWord(w) {
            var text = String(w && (w.text || w.punctuated_word || w.word) || '').trim();
            if (!text) return '';
            if (/^%hesitation$/i.test(text)) return '';
            var tag = /^\[([A-Za-z ]+)\]$/.exec(text);
            if (tag && /^(music|applause|laughter|silence)$/i.test(tag[1].trim())) return '';
            var conf = Number(w.confidence);
            if (isFinite(conf) && conf < 0.08) return '';
            return text;
        }

        function finalizeLine(line) {
            var joined = line.words.map(function (w) { return w.text; }).join(' ');
            var text = tidyLine(joined);
            if (!text) return null;
            if (text !== joined && line.words.length) {
                var first = line.words[0].text;
                if (first && /^[a-zа-яё]/.test(first)) {
                    line.words[0].text = first.charAt(0).toUpperCase() + first.slice(1);
                }
            }
            return { time: line.time, end: line.end, text: text, words: line.words.slice() };
        }

        for (var i = 0; i < words.length; i++) {
            var w = words[i] || {};
            var text = cleanWord(w);
            var start = Number(w.start);
            var end = Number(w.end);
            if (!text || !isFinite(start) || !isFinite(end)) continue;

            if (!cur) {
                cur = { time: start, end: end, words: [{ text: text, start: start, end: end }] };
                breakNext = false;
            } else {
                var curText = cur.words.map(function (x) { return x.text; }).join(' ');
                var gap = start - cur.end;
                var joinedLen = curText.length + 1 + text.length;
                var shouldBreak = breakNext ||
                    gap >= pause ||
                    joinedLen > maxChars ||
                    (SOFT_END_RE.test(curText) && curText.length > maxChars * 0.55);
                if (shouldBreak) {
                    var finished = finalizeLine(cur);
                    if (finished) out.push(finished);
                    cur = { time: start, end: end, words: [{ text: text, start: start, end: end }] };
                    breakNext = false;
                } else {
                    cur.words.push({ text: text, start: start, end: end });
                    cur.end = end;
                }
            }
            if (SENTENCE_END_RE.test(text)) breakNext = true;
        }
        if (cur) {
            var last = finalizeLine(cur);
            if (last) out.push(last);
        }

        return out.filter(function (l) { return l.text.length > 0; });
    }

    function deepgramToLrc(json, track, opts) {
        var alt = (json && json.results && json.results.channels && json.results.channels[0] &&
            json.results.channels[0].alternatives && json.results.channels[0].alternatives[0]) || {};
        var words = Array.isArray(alt.words) ? alt.words : [];
        if (!words.length) {
            var transcript = typeof alt.transcript === 'string' ? alt.transcript.trim() : '';
            if (!transcript) {
                throw new UserError('Deepgram не распознал речь. Возможно, это инструментал или очень тихая запись.');
            }
            var staticLines = transcript.split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean)
                .map(function (text) { return { time: null, endTime: null, text: text }; });
            return {
                lrc: toLrc({ synced: false, lines: staticLines, meta: baseMeta(track, 'Deepgram') }),
                lineCount: staticLines.length,
                synced: false,
                wordLines: null
            };
        }
        var built = buildLinesFromWords(words, {
            pauseSec: opts && opts.pauseSec,
            maxChars: opts && opts.maxChars
        });
        if (!built.length) throw new UserError('Deepgram не вернул ни одной строки.');
        var lines = built.map(function (l, i) {
            var end = built[i + 1] ? built[i + 1].time : Math.max(l.end, l.time + 0.3);
            return { time: l.time, endTime: end, text: l.text, words: l.words };
        });
        var wordLines = lines.map(function (l) {
            return { time: l.time, endTime: l.endTime, text: l.text, words: l.words.slice() };
        });
        return {
            lrc: toLrc({ synced: true, lines: lines, meta: baseMeta(track, 'Deepgram') }),
            lineCount: lines.length,
            synced: true,
            wordLines: wordLines
        };
    }

    function wordsJoined(words) {
        return (words || []).map(function (w) { return w.text; }).join(' ').replace(/\s+/g, ' ').trim();
    }

    function synthesizeWords(line) {
        if (!line) return [];
        if (line.words && line.words.length) return line.words;
        var text = String(line.text || '').replace(/\s+/g, ' ').trim();
        if (!text) return [];
        var tokens = text.split(' ');
        var start = Math.max(0, Number(line.time) || 0);
        var end = Number(line.endTime);
        if (!isFinite(end) || end <= start) {
            end = start + Math.max(0.6, tokens.length * 0.28);
        }
        var total = 0;
        for (var i = 0; i < tokens.length; i++) total += Math.max(1, tokens[i].length);
        var cursor = start;
        var result = [];
        for (var j = 0; j < tokens.length; j++) {
            var dur = (end - start) * Math.max(1, tokens[j].length) / Math.max(1, total);
            result.push({
                text: tokens[j],
                start: Math.round(cursor * 1000) / 1000,
                end: Math.round((cursor + dur) * 1000) / 1000,
                part: false
            });
            cursor += dur;
        }
        if (result.length) result[result.length - 1].end = Math.max(result[result.length - 1].start + 0.05, Math.round(end * 1000) / 1000);
        return result;
    }

    function wordsForLine(line, wordLines, index) {
        if (line && line.words && line.words.length) return line.words;
        var stored = wordLines && wordLines[index];
        if (stored && stored.words && stored.words.length) {
            var sameText = wordsJoined(stored.words) === String(line.text || '').replace(/\s+/g, ' ').trim();
            var sameTime = Math.abs((Number(stored.time) || 0) - (Number(line.time) || 0)) < 0.08;
            if (sameText && sameTime) return stored.words;
        }
        return synthesizeWords(line);
    }

    function wordLinesMatch(parsed, wordLines) {
        if (!parsed || !parsed.synced || !wordLines || !wordLines.length) return false;
        if (wordLines.length !== parsed.lines.length) return false;
        for (var i = 0; i < wordLines.length; i++) {
            var a = wordLines[i];
            var b = parsed.lines[i];
            if (!a || !a.words || !a.words.length) return false;
            if (wordsJoined(a.words) !== String(b.text || '').replace(/\s+/g, ' ').trim()) return false;
            if (Math.abs((Number(a.time) || 0) - (Number(b.time) || 0)) >= 0.08) return false;
        }
        return true;
    }

    function wordLinesFromParsed(parsed) {
        if (!parsed || !parsed.synced || !parsed.lines.length) return null;
        var hasWords = parsed.lines.some(function (l) { return l.words && l.words.length; });
        if (!hasWords) return null;
        return parsed.lines.map(function (l) {
            return {
                time: l.time,
                endTime: l.endTime,
                text: l.text,
                words: (l.words || []).slice()
            };
        });
    }

    function cloneWordLines(wordLines) {
        if (!wordLines || !wordLines.length) return null;
        return wordLines.map(function (l) {
            return {
                time: l.time,
                endTime: l.endTime,
                text: l.text,
                words: (l.words || []).map(function (w) {
                    return { text: w.text, start: w.start, end: w.end, part: w.part === true };
                })
            };
        });
    }

    // Сохраняет по-словные тайминги там, где текст строки не менялся,
    // и добивает остальные строки равномерной разбивкой.
    function mergeWordLines(parsed, wordLines) {
        if (!parsed || !parsed.synced || !parsed.lines.length) return null;
        var stored = wordLines && wordLines.length === parsed.lines.length ? wordLines : null;
        var out = [];
        for (var i = 0; i < parsed.lines.length; i++) {
            var l = parsed.lines[i];
            var cleanText = String(l.text || '').replace(/\s+/g, ' ').trim();
            if (l.words && l.words.length) {
                out.push({ time: l.time, endTime: l.endTime, text: l.text, words: l.words.slice() });
                continue;
            }
            var s = stored && stored[i];
            if (s && s.words && s.words.length &&
                wordsJoined(s.words) === cleanText &&
                Math.abs((Number(s.time) || 0) - (Number(l.time) || 0)) < 0.08) {
                out.push({ time: l.time, endTime: l.endTime, text: l.text, words: s.words.slice() });
                continue;
            }
            var words = synthesizeWords(l);
            if (words.length) out.push({ time: l.time, endTime: l.endTime, text: l.text, words: words });
        }
        return out.length === parsed.lines.length ? out : null;
    }

    // ------------------------------------------------------------------
    // Сверка текста (DeepSeek): выравнивание исправленных слов по таймингам
    // ------------------------------------------------------------------

    function normalizeWord(text) {
        return String(text === undefined || text === null ? '' : text)
            .toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[^a-zа-я0-9]+/g, '');
    }

    function correctedTextLines(text) {
        var clean = String(text || '')
            .replace(/```[a-zA-Z]*\s*/g, '')
            .replace(/```/g, '')
            .replace(/\r\n?/g, '\n')
            .trim();
        if (!clean) return [];
        return clean.split('\n').map(function (line) {
            return line.replace(/\s+/g, ' ').trim();
        }).filter(Boolean);
    }

    function splitStaticText(text, maxChars) {
        var limit = clamp(Number(maxChars) || 70, 25, 140);
        var clean = correctedTextLines(text).join(' ');
        var tokens = clean.split(/\s+/).filter(Boolean);
        var lines = [];
        var cur = '';
        for (var i = 0; i < tokens.length; i++) {
            var token = tokens[i];
            cur = cur ? cur + ' ' + token : token;
            if (SENTENCE_END_RE.test(token) ||
                (SOFT_END_RE.test(token) && cur.length >= limit * 0.55) ||
                cur.length >= limit) {
                lines.push(cur);
                cur = '';
            }
        }
        if (cur) lines.push(cur);
        return lines;
    }

    function correctedTokens(text) {
        var lines = correctedTextLines(text);
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var parts = lines[i].match(/\S+/g) || [];
            for (var j = 0; j < parts.length; j++) {
                out.push({ text: parts[j], norm: normalizeWord(parts[j]), start: 0, end: 0 });
            }
        }
        return out;
    }

    function flattenTimedWords(parsed, wordLines) {
        var out = [];
        if (!parsed || !parsed.lines) return out;
        for (var i = 0; i < parsed.lines.length; i++) {
            var words = wordsForLine(parsed.lines[i], wordLines, i);
            for (var j = 0; j < words.length; j++) {
                var w = words[j];
                out.push({
                    text: w.text,
                    norm: normalizeWord(w.text),
                    start: Math.max(0, Number(w.start) || 0),
                    end: Math.max(0, Number(w.end) || 0)
                });
            }
        }
        return out;
    }

    function alignCorrectedTokens(tokens, original) {
        var n = original.length;
        var oi = 0;
        var mapped = [];
        for (var i = 0; i < tokens.length; i++) {
            var norm = tokens[i].norm;
            var match = -1;
            if (norm) {
                var limit = Math.min(n, oi + 14);
                for (var j = oi; j < limit; j++) {
                    if (original[j].norm === norm) { match = j; break; }
                }
                if (match < 0) {
                    var far = Math.min(n, oi + 40);
                    for (var k = oi; k < far; k++) {
                        if (original[k].norm === norm) { match = k; break; }
                    }
                }
                if (match >= 0) oi = match + 1;
            }
            mapped.push(match);
        }
        return mapped;
    }

    function alignCorrectedTokensLcs(tokens, original) {
        var n = tokens.length;
        var m = original.length;
        if (!n || !m) return [];
        if (n * m > 4000000) return alignCorrectedTokens(tokens, original);
        var dp = [];
        for (var i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));
        for (var r = 1; r <= n; r++) {
            var ti = tokens[r - 1].norm;
            var row = dp[r];
            var prev = dp[r - 1];
            for (var c = 1; c <= m; c++) {
                if (ti && ti === original[c - 1].norm) row[c] = prev[c - 1] + 1;
                else row[c] = prev[c] > row[c - 1] ? prev[c] : row[c - 1];
            }
        }
        var mapped = new Array(n);
        for (var k = 0; k < n; k++) mapped[k] = -1;
        var a = n;
        var b = m;
        while (a > 0 && b > 0) {
            var norm = tokens[a - 1].norm;
            if (norm && norm === original[b - 1].norm && dp[a][b] === dp[a - 1][b - 1] + 1) {
                mapped[a - 1] = b - 1;
                a--;
                b--;
            } else if (dp[a - 1][b] >= dp[a][b - 1]) {
                a--;
            } else {
                b--;
            }
        }
        return mapped;
    }

    function timedCorrectedWords(tokens, original, minCoverage, aligner) {
        if (!tokens.length || !original.length) return null;
        var mapped = aligner === 'lcs' ? alignCorrectedTokensLcs(tokens, original) : alignCorrectedTokens(tokens, original);
        var anchors = [];
        for (var i = 0; i < mapped.length; i++) {
            if (mapped[i] >= 0) anchors.push({ c: i, o: mapped[i] });
        }
        if (!anchors.length) return null;
        var coverage = anchors.length / Math.max(1, Math.min(tokens.length, original.length));
        var min = Number(minCoverage);
        if (!(min > 0)) min = 0.4;
        if (original.length >= 8 && coverage < min) return null;

        var ai = 0;
        for (var t = 0; t < tokens.length; t++) {
            var word = tokens[t];
            var m = mapped[t];
            if (m >= 0) {
                word.start = original[m].start;
                word.end = original[m].end;
                continue;
            }
            while (ai < anchors.length && anchors[ai].c <= t) ai++;
            var prev = ai > 0 ? anchors[ai - 1] : null;
            var next = ai < anchors.length ? anchors[ai] : null;
            var start;
            if (prev && next) {
                var t0 = original[prev.o].start;
                var t1 = original[next.o].start;
                var span = Math.max(1, next.c - prev.c);
                start = t0 + (t1 - t0) * ((t - prev.c) / span);
            } else if (prev) {
                start = original[prev.o].start + 0.18 * (t - prev.c);
            } else if (next) {
                start = Math.max(0, original[next.o].start - 0.18 * (next.c - t));
            } else {
                start = t * 0.2;
            }
            var dur = Math.max(0.12, Math.min(0.7, String(word.text || '').length * 0.07));
            word.start = Math.max(0, start);
            word.end = word.start + dur;
        }
        for (var u = 1; u < tokens.length; u++) {
            if (tokens[u].start < tokens[u - 1].start) {
                tokens[u].start = tokens[u - 1].start;
                if (tokens[u].end <= tokens[u].start) tokens[u].end = tokens[u].start + 0.05;
            }
        }
        return tokens;
    }

    function buildCorrectedResult(parsed, wordLines, correctedText, opts) {
        var options = opts || {};
        var lines = correctedTextLines(correctedText);
        if (!lines.length) return null;
        var meta = {};
        if (parsed && parsed.meta) {
            for (var key in parsed.meta) {
                if (Object.prototype.hasOwnProperty.call(parsed.meta, key)) meta[key] = parsed.meta[key];
            }
        }
        if (options.by) meta.by = options.by;

        if (!parsed || !parsed.synced) {
            var staticLines = splitStaticText(correctedText, options.maxChars).map(function (text) {
                return { time: null, endTime: null, text: tidyLine(text) };
            }).filter(function (l) { return l.text; });
            if (!staticLines.length) return null;
            return {
                lrc: toLrc({ synced: false, lines: staticLines, meta: meta }),
                lineCount: staticLines.length,
                synced: false,
                wordLines: null
            };
        }

        var original = flattenTimedWords(parsed, wordLines);
        var tokens = correctedTokens(correctedText);
        var timed = timedCorrectedWords(tokens, original);
        if (!timed || !timed.length) return null;
        var built = buildLinesFromWords(timed, { pauseSec: options.pauseSec, maxChars: options.maxChars });
        if (!built.length) return null;
        var timedLines = built.map(function (l, i) {
            var end = built[i + 1] ? built[i + 1].time : Math.max(l.end, l.time + 0.3);
            return { time: l.time, endTime: end, text: l.text, words: l.words };
        });
        var wordLinesOut = timedLines.map(function (l) {
            return { time: l.time, endTime: l.endTime, text: l.text, words: l.words.slice() };
        });
        return {
            lrc: toLrc({ synced: true, lines: timedLines, meta: meta }, { preserveOrder: true }),
            lineCount: timedLines.length,
            synced: true,
            wordLines: wordLinesOut
        };
    }

    // ------------------------------------------------------------------
    // Хранилище
    // ------------------------------------------------------------------

    function loadStore() {
        try {
            var raw = localStorage.getItem(STORE_KEY);
            if (raw) {
                var parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object' && parsed.tracks && typeof parsed.tracks === 'object' && !Array.isArray(parsed.tracks)) {
                    store = { version: 1, tracks: parsed.tracks };
                    if (parsed.ui && typeof parsed.ui === 'object' && !Array.isArray(parsed.ui)) store.ui = parsed.ui;
                    return;
                }
            }
        } catch (e) {
            warn('не удалось прочитать хранилище', e);
        }
        store = { version: 1, tracks: {} };
    }

    function saveStore() {
        try {
            localStorage.setItem(STORE_KEY, JSON.stringify(store));
            return true;
        } catch (e) {
            warn('не удалось сохранить хранилище', e);
            if (overlay && overlay.els && overlay.els.status) {
                setStatus('Не удалось сохранить: хранилище переполнено или недоступно.', 1, true);
            } else {
                notify('Не удалось сохранить текст: хранилище переполнено.', 'error');
            }
            return false;
        }
    }

    function introDismissed() {
        return Boolean(store.ui && store.ui.letterAlignIntroDismissed);
    }

    function setIntroDismissed(value) {
        store.ui = store.ui && typeof store.ui === 'object' && !Array.isArray(store.ui) ? store.ui : {};
        store.ui.letterAlignIntroDismissed = Boolean(value);
        saveStore();
    }

    function trimStore() {
        var ids = Object.keys(store.tracks);
        if (ids.length <= 1000) return;
        ids.sort(function (a, b) {
            return (Number(store.tracks[a].updatedAt) || 0) - (Number(store.tracks[b].updatedAt) || 0);
        });
        while (ids.length > 1000) {
            delete store.tracks[ids.shift()];
        }
    }

    function getEntry(id) {
        return store.tracks[String(id)] || null;
    }

    function putEntry(id, entry) {
        store.tracks[String(id)] = entry;
        trimStore();
        return saveStore();
    }

    function deleteEntry(id) {
        delete store.tracks[String(id)];
        return saveStore();
    }

    // ------------------------------------------------------------------
    // Настройки
    // ------------------------------------------------------------------

    function safeCurrent(settingsStore) {
        try {
            var cur = settingsStore && typeof settingsStore.getCurrent === 'function' ? settingsStore.getCurrent() : null;
            return cur && typeof cur === 'object' ? cur : {};
        } catch (e) {
            return {};
        }
    }

    function getSettingsStore(aliases) {
        if (!api || typeof api.getSettings !== 'function') return null;
        for (var i = 0; i < aliases.length; i++) {
            try {
                var st = api.getSettings(aliases[i]);
                if (st && typeof st.getCurrent === 'function' && Object.keys(safeCurrent(st)).length) return st;
            } catch (e) {}
        }
        try {
            return api.getSettings(aliases[0]);
        } catch (e) {
            return null;
        }
    }

    function normalizeNeuralUrl(value) {
        var url = String(value === undefined || value === null ? '' : value).trim();
        if (!url) url = 'http://127.0.0.1:8765';
        if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
        return url.replace(/\/+$/, '');
    }

    function readOwnSettings() {
        var st = getSettingsStore([ADDON_ID, ADDON_NAME]);
        var raw = st ? safeCurrent(st) : {};
        var rawAutoSl = boolValue(unwrap(raw.autoNeuralSl, false), false);
        if (settingsAutoSlLast !== null && rawAutoSl !== settingsAutoSlLast) {
            // Настройку поменяли в окне PulseSync — локальный переключатель больше не нужен.
            if (rawAutoSl) autoNeuralTried = {};
            if (store.ui && typeof store.ui.autoNeuralSl === 'boolean') {
                delete store.ui.autoNeuralSl;
                saveStore();
            }
        }
        settingsAutoSlLast = rawAutoSl;
        ownSettings = {
            deepgramApiKey: String(unwrap(raw.deepgramApiKey, '') || '').trim(),
            deepgramModel: pickOption(raw.deepgramModel, ['nova-3', 'nova-2'], 'nova-3'),
            deepgramLanguage: pickOption(raw.deepgramLanguage, ['ru', 'en', 'multi', 'uk', 'kk', 'uz'], 'ru'),
            linePause: clamp(Number(unwrap(raw.linePause, 0.8)) || 0.8, 0.2, 3),
            maxLineChars: clamp(Number(unwrap(raw.maxLineChars, 70)) || 70, 25, 140),
            autoSaveTranscription: boolValue(unwrap(raw.autoSaveTranscription, true), true),
            showInSpLyrics: boolValue(unwrap(raw.showInSpLyrics, true), true),
            verboseLogging: boolValue(unwrap(raw.verboseLogging, false), false),
            deepseekApiKey: String(unwrap(raw.deepseekApiKey, '') || '').trim(),
            deepseekModel: pickOption(raw.deepseekModel, ['deepseek-chat', 'deepseek-reasoner'], 'deepseek-chat'),
            deepseekCheck: boolValue(unwrap(raw.deepseekCheck, true), true),
            azlyricsAuto: boolValue(unwrap(raw.azlyricsAuto, false), false),
            neuralAlignUrl: normalizeNeuralUrl(unwrap(raw.neuralAlignUrl, 'http://127.0.0.1:8765')),
            autoNeuralSl: rawAutoSl,
            parenBackingBeta: boolValue(unwrap(raw.parenBackingBeta, false), false)
        };
        var autoSlNow = autoSlEffective();
        if (autoSlOnLast === false && autoSlNow) autoNeuralTried = {};
        autoSlOnLast = autoSlNow;
        return ownSettings;
    }

    function autoSlEffective() {
        if (store.ui && typeof store.ui.autoNeuralSl === 'boolean') return store.ui.autoNeuralSl;
        return Boolean(ownSettings.autoNeuralSl);
    }

    function parenBackingEnabled() {
        return Boolean(ownSettings && ownSettings.parenBackingBeta);
    }

    function readSpSettings() {
        var st = getSettingsStore(['SP Lyrics', 'spicy-lyrics']);
        var raw = st ? safeCurrent(st) : {};
        spInfo = { present: detectSpPresent(raw), raw: raw };
        return spInfo;
    }

    function syncSpSetting() {
        if (ownSettings.showInSpLyrics) return;
        var ids = Object.keys(store.tracks);
        for (var i = 0; i < ids.length; i++) {
            removeSpLyrics(ids[i]);
        }
    }

    function detectSpPresent(raw) {
        if (raw && Object.keys(raw).length) return true;
        try {
            var keys = Object.keys(api && api._addonSettings || {});
            for (var i = 0; i < keys.length; i++) {
                if (/^sp\s*lyrics$/i.test(keys[i]) || /spicy/i.test(keys[i])) return true;
            }
        } catch (e) {}
        try {
            for (var j = 0; j < localStorage.length; j++) {
                var key = localStorage.key(j);
                if (key && key.indexOf(SP_PREFIX) === 0) return true;
            }
        } catch (e) {}
        return false;
    }

    function bindSettings() {
        if (settingsUnsubs.length) return;
        var ownAliases = [ADDON_ID, ADDON_NAME];
        var spAliases = ['SP Lyrics', 'spicy-lyrics'];
        function bind(alias, callback) {
            try {
                if (!api || typeof api.getSettings !== 'function') return;
                var store = api.getSettings(alias);
                if (!store || typeof store.onChange !== 'function') return;
                var un = store.onChange(callback);
                if (typeof un === 'function') settingsUnsubs.push(un);
            } catch (e) {}
        }
        for (var i = 0; i < ownAliases.length; i++) {
            bind(ownAliases[i], function () {
                readOwnSettings();
                syncSpSetting();
                updateNativeSlot();
                updateFallbackButton();
                markNativeButton();
                updateAutoSlToggle();
                scheduleAutoNeuralSl(currentTrackId);
            });
        }
        for (var j = 0; j < spAliases.length; j++) {
            bind(spAliases[j], function () {
                readSpSettings();
            });
        }
    }

    // ------------------------------------------------------------------
    // SP Lyrics
    // ------------------------------------------------------------------

    function spCachePrefix() {
        return SP_PREFIX;
    }

    function scanSpCache() {
        var out = { version: 0, entries: [] };
        try {
            var lyricsPrefix = spCachePrefix() + 'lyrics:';
            for (var i = 0; i < localStorage.length; i++) {
                var key = localStorage.key(i);
                if (!key || key.indexOf(lyricsPrefix) !== 0) continue;
                var tail = key.slice(lyricsPrefix.length);
                if (!tail || tail === 'index') continue;
                var raw = localStorage.getItem(key);
                if (!raw) continue;
                var val = null;
                try { val = JSON.parse(raw); } catch (e) { continue; }
                if (!val || typeof val !== 'object') continue;
                var v = Number(val.v);
                if (isFinite(v) && v > out.version) out.version = v;
                if (typeof val.sig === 'string' && isFinite(Number(val.at))) {
                    out.entries.push({ id: tail, sig: val.sig, at: Number(val.at), v: isFinite(v) ? v : 0 });
                }
            }
        } catch (e) {}
        out.entries.sort(function (a, b) { return b.at - a.at; });
        return out;
    }

    function computeSpSig(raw) {
        var s = raw && typeof raw === 'object' ? raw : {};
        function get(key, fallback) {
            var v = unwrap(s[key], fallback);
            return v === undefined || v === null ? fallback : v;
        }
        var order = SP_SOURCES.slice();
        var sourceOrder = get('sourceOrder', 'best');
        if (sourceOrder === 1 || sourceOrder === '1') sourceOrder = 'yandexFirst';
        if (sourceOrder === 'yandexFirst') {
            order = ['yandexSynced'].concat(SP_SOURCES.filter(function (x) { return x !== 'yandexSynced'; }));
        }
        var useSpicy = boolValue(get('useSpicy', true), true);
        var useYandex = boolValue(get('useYandex', true), true);
        var useLrclib = boolValue(get('useLrclib', true), true);
        var active = order.filter(function (x) {
            if (x === 'spicy') return useSpicy;
            if (x.indexOf('lrclib') === 0) return useLrclib;
            return useYandex;
        });
        var customKey = String(get('spicyApiKey', '') || '').trim();
        var keyHash = customKey ? fnv1a(customKey) : SP_DEFAULT_KEY_HASH;
        var spotify = String(get('spotifyClientId', '') || '') + ':' + String(get('spotifyClientSecret', '') || '');
        return [active.join(','), keyHash, fnv1a(spotify)].join('|');
    }

    function chooseSpSig(cache) {
        var computed = computeSpSig(spInfo.raw);
        var latest = cache && cache.entries && cache.entries[0];
        if (!latest) return computed;
        var age = Date.now() - latest.at;
        if (age > 30 * 24 * 60 * 60 * 1000) return computed;
        var customKey = String(unwrap(spInfo.raw && spInfo.raw.spicyApiKey, '') || '').trim();
        if (!customKey) {
            var computedParts = computed.split('|');
            var latestParts = latest.sig.split('|');
            if (computedParts[0] === latestParts[0]) return latest.sig;
        }
        return computed;
    }

    function cloneLetterLines(letterLines) {
        if (!letterLines || !letterLines.length) return null;
        return letterLines.map(function (line) {
            if (!line || !line.length) return [];
            return line.map(function (l) {
                var out = {
                    text: String(l.text || ''),
                    start: Number(l.start) || 0,
                    end: Number(l.end) || 0,
                    part: l.part === true
                };
                if (l.bg) out.bg = Number(l.bg) || 0;
                if (l.bgParen) out.bgParen = true;
                return out;
            });
        });
    }

    function letterLinesMatch(parsed, letterLines) {
        if (!parsed || !parsed.lines || !letterLines || letterLines.length !== parsed.lines.length) return false;
        for (var i = 0; i < parsed.lines.length; i++) {
            var arr = letterLines[i];
            if (!arr || !arr.length) return false;
            var joined = arr.map(function (l) { return String(l.text || ''); }).join('');
            if (joined !== String(parsed.lines[i].text || '')) return false;
        }
        return true;
    }

    function letterSyllables(letters) {
        var items = [];
        for (var j = 0; j < letters.length; j++) {
            var l = letters[j];
            var text = String((l && l.text) || '');
            if (!text) continue;
            var start = Math.max(0, Number(l.start) || 0);
            var end = Math.max(start + 0.02, Number(l.end) || 0);
            items.push({
                Text: text,
                StartTime: Math.round(start * 1000) / 1000,
                EndTime: Math.round(end * 1000) / 1000,
                IsPartOfWord: false
            });
        }
        for (var k = 0; k < items.length; k++) {
            if (/\s/.test(items[k].Text)) continue;
            var nextText = k + 1 < items.length ? items[k + 1].Text : '';
            items[k].IsPartOfWord = nextText !== '' && !/\s/.test(nextText);
        }
        return items;
    }

    function spLyricsFromLetterLines(parsed, letterLines) {
        var content = [];
        var pendingBg = [];
        var minStart = null;
        var useParenBg = parenBackingEnabled();
        for (var i = 0; i < parsed.lines.length; i++) {
            var letters = letterLines[i] || [];
            var leadLetters = [];
            var bgGroups = {};
            var bgOrder = [];
            for (var j = 0; j < letters.length; j++) {
                var l = letters[j];
                if (useParenBg && l && l.bg) {
                    var gid = Number(l.bg) || 0;
                    if (!bgGroups[gid]) { bgGroups[gid] = []; bgOrder.push(gid); }
                    if (!l.bgParen) bgGroups[gid].push(l);
                } else {
                    leadLetters.push(l);
                }
            }
            var backgrounds = [];
            for (var b = 0; b < bgOrder.length; b++) {
                var bgSyllables = letterSyllables(bgGroups[bgOrder[b]]);
                if (!bgSyllables.length) continue;
                backgrounds.push({
                    StartTime: bgSyllables[0].StartTime,
                    EndTime: bgSyllables[bgSyllables.length - 1].EndTime,
                    Syllables: bgSyllables
                });
                if (minStart === null || bgSyllables[0].StartTime < minStart) minStart = bgSyllables[0].StartTime;
            }
            var syllables = letterSyllables(leadLetters);
            if (!syllables.length) {
                if (backgrounds.length) pendingBg = pendingBg.concat(backgrounds);
                continue;
            }
            var lineStart = Math.min(Number(parsed.lines[i].time) || 0, syllables[0].StartTime);
            var lastEnd = syllables[syllables.length - 1].EndTime;
            var lineEnd = Math.max(Number(parsed.lines[i].endTime) || 0, lastEnd, lineStart + 0.3);
            var vocal = {
                Type: 'Vocal',
                OppositeAligned: false,
                Lead: {
                    StartTime: Math.round(lineStart * 1000) / 1000,
                    EndTime: Math.round(lineEnd * 1000) / 1000,
                    Syllables: syllables
                }
            };
            var allBg = backgrounds.concat(pendingBg);
            pendingBg = [];
            if (allBg.length) vocal.Background = allBg;
            content.push(vocal);
            if (minStart === null || vocal.Lead.StartTime < minStart) minStart = vocal.Lead.StartTime;
        }
        if (pendingBg.length && content.length) {
            var lastVocal = content[content.length - 1];
            lastVocal.Background = (lastVocal.Background || []).concat(pendingBg);
        }
        if (!content.length) return null;
        if (minStart === null) minStart = content[0].Lead.StartTime;
        return {
            Type: 'Syllable',
            source: 'custom',
            StartTime: Math.round(minStart * 1000) / 1000,
            Content: content,
            _pcl: 1
        };
    }

    function spLyricsFromParsed(parsed, wordLines, letterLines) {
        if (!parsed || !parsed.lines || !parsed.lines.length) return null;
        if (letterLinesMatch(parsed, letterLines)) {
            var letterLyrics = spLyricsFromLetterLines(parsed, letterLines);
            if (letterLyrics) return letterLyrics;
        }
        if (parsed.synced) {
            var content = parsed.lines.map(function (l, i) {
                var words = wordsForLine(l, wordLines, i);
                if (!words.length) return null;
                var syllables = words.map(function (w) {
                    return {
                        Text: w.text,
                        StartTime: Math.round(Math.max(0, Number(w.start) || 0) * 1000) / 1000,
                        EndTime: Math.round(Math.max((Number(w.start) || 0) + 0.02, Number(w.end) || 0) * 1000) / 1000,
                        IsPartOfWord: w.part === true
                    };
                });
                var lineStart = Math.min(Number(l.time) || 0, syllables[0].StartTime);
                var lastEnd = syllables[syllables.length - 1].EndTime;
                var lineEnd = Math.max(Number(l.endTime) || 0, lastEnd, lineStart + 0.3);
                return {
                    Type: 'Vocal',
                    OppositeAligned: false,
                    Lead: {
                        StartTime: Math.round(lineStart * 1000) / 1000,
                        EndTime: Math.round(lineEnd * 1000) / 1000,
                        Syllables: syllables
                    }
                };
            }).filter(Boolean);
            if (!content.length) return null;
            return {
                Type: 'Syllable',
                source: 'custom',
                StartTime: Math.round(Math.min.apply(null, content.map(function (c) { return c.Lead.StartTime; })) * 1000) / 1000,
                Content: content,
                _pcl: 1
            };
        }
        return {
            Type: 'Static',
            source: 'custom',
            Lines: parsed.lines.map(function (l) { return { Text: l.text }; }),
            _pcl: 1
        };
    }

    function seedSpLyrics(trackId, parsed, wordLines, letterLines) {
        if (!ownSettings.showInSpLyrics) return false;
        if (!spInfo.present) readSpSettings();
        if (!spInfo.present) return false;
        var lyrics = spLyricsFromParsed(parsed, wordLines, letterLines);
        if (!lyrics) return false;
        var cache = scanSpCache();
        var version = cache.version || 5;
        var sig = chooseSpSig(cache);
        try {
            localStorage.setItem(spCachePrefix() + 'lyrics:' + String(trackId), JSON.stringify({
                v: version,
                at: Date.now(),
                sig: sig,
                lyrics: lyrics
            }));
            lastSeed = { id: String(trackId), at: Date.now() };
            log('SP Lyrics: текст подложен', trackId, 'sig', sig);
            spNudgeRefresh();
            return true;
        } catch (e) {
            warn('SP Lyrics: не удалось записать кэш', e);
            return false;
        }
    }

    function removeSpLyrics(trackId) {
        try {
            var key = spCachePrefix() + 'lyrics:' + String(trackId);
            var raw = localStorage.getItem(key);
            if (raw) {
                var val = JSON.parse(raw);
                if (val && val.lyrics && val.lyrics._pcl === 1) localStorage.removeItem(key);
            }
        } catch (e) {}
    }

    // SP Lyrics кэширует в памяти не только найденные тексты, но и промахи на 10 минут.
    // Если трек уже был разрешён до того, как мы подложили текст, одна запись в кэш ничего
    // не даст до перезапуска. Дёргаем подписку на настройки SP дважды: изменённая копия
    // заставляет его сбросить память и перечитать диск, настоящая возвращает настройки.
    function spNudgeWithSettings(sett) {
        var clone;
        try {
            clone = JSON.parse(JSON.stringify(sett && typeof sett === 'object' ? sett : {}));
        } catch (e) {
            clone = {};
        }
        // Выключаем все источники: такой вариант разрешается мгновенно (без сети),
        // поэтому SP Lyrics успевает сбросить память до того, как мы вернём настройки.
        var fields = ['useSpicy', 'useYandex', 'useLrclib'];
        for (var i = 0; i < fields.length; i++) {
            var name = fields[i];
            var entry = clone[name];
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                var next = { value: false };
                if ('default' in entry) next.default = entry.default;
                clone[name] = next;
            } else {
                clone[name] = false;
            }
        }
        return clone;
    }

    function spNudgeRefresh() {
        try {
            var ps = window.pulsesyncApi;
            var map = ps && ps._addonSettingsListeners;
            var settings = ps && ps._addonSettings;
            if (!map || !settings || !spInfo.present) return false;
            if (typeof map.forEach !== 'function') return false;
            var targets = [];
            map.forEach(function (set, key) {
                if (!set || !set.size || typeof set.forEach !== 'function') return;
                if (!/sp(icy)?[\s_-]*lyrics/i.test(String(key))) return;
                var current = settings[key];
                if (!current || typeof current !== 'object' || !Object.keys(current).length) return;
                var fns = [];
                set.forEach(function (fn) {
                    if (typeof fn === 'function') fns.push(fn);
                });
                if (!fns.length) return;
                var real;
                try {
                    real = JSON.parse(JSON.stringify(current));
                } catch (e) {
                    real = current;
                }
                targets.push({ fns: fns, real: real, flipped: spNudgeWithSettings(current) });
            });
            if (!targets.length) return false;
            for (var i = 0; i < targets.length; i++) {
                for (var j = 0; j < targets[i].fns.length; j++) {
                    try { targets[i].fns[j](targets[i].flipped); } catch (e) {}
                }
            }
            // Возвращаем настоящие настройки чуть позже, когда SP уже сбросил кэш
            // и его первый (пустой) запрос завершился. Иначе новый запрос присоединится
            // к только что отменённому и тоже останется без текста.
            setTimeout(function () {
                for (var k = 0; k < targets.length; k++) {
                    for (var m = 0; m < targets[k].fns.length; m++) {
                        try { targets[k].fns[m](targets[k].real); } catch (e) {}
                    }
                }
            }, 300);
            log('SP Lyrics: попросил перечитать кэш');
            return true;
        } catch (e) {
            warn('SP Lyrics: не удалось применить текст на лету', e);
            return false;
        }
    }

    function patchSpFooter() {
        if (!ownSettings.showInSpLyrics) return;
        if (!currentTrackId || !getEntry(currentTrackId)) return;
        if (!lastSeed || lastSeed.id !== currentTrackId || Date.now() - lastSeed.at > 15000) return;
        var host = document.getElementById('SpicyLyricsHost');
        if (!host) return;
        var provider = host.querySelector('.LyricsProvider');
        if (!provider) return;
        var text = String(provider.textContent || '');
        if (/^Текст:\s*(Spicy Lyrics|Яндекс Музыка|LRCLIB|Apple Music|Spotify)\s*$/.test(text)) {
            provider.textContent = 'Текст: Свои тексты';
        }
    }

    function installSpClickSeeder() {
        window.addEventListener('click', function (event) {
            if (!ownSettings.showInSpLyrics) return;
            var target = event.target;
            if (!(target instanceof Element)) return;
            var button = target.closest(SP_OPEN_BUTTONS);
            if (!button) return;
            var id = currentTrackId || getTrackId(getTrack());
            var entry = id ? getEntry(id) : null;
            if (!entry) return;
            try {
                seedSpLyrics(id, parseLrc(entry.lrc), entry.wordLines, entry.letterLines);
            } catch (e) {}
        }, true);
    }

    // ------------------------------------------------------------------
    // Плеер
    // ------------------------------------------------------------------

    function waitForApi() {
        if (window.pulsesyncApi) {
            api = window.pulsesyncApi;
            setupPlayer();
            return;
        }
        setTimeout(waitForApi, 500);
    }

    function setupPlayer() {
        log('pulsesyncApi найден');
        try {
            if (typeof api._waitForPlayer === 'function') {
                api._waitForPlayer(function () {
                    playerReady = true;
                    log('playerInstance готов');
                    onTrackChanged(true);
                });
            }
        } catch (e) {}
        try {
            if (typeof api.onCurrentTrackChange === 'function') {
                api.onCurrentTrackChange(function () { onTrackChanged(false); });
            }
        } catch (e) {}
        if (!pollTimer) pollTimer = setInterval(function () { onTrackChanged(false); }, 2000);
        onTrackChanged(true);
        bindSettings();
        readOwnSettings();
        readSpSettings();
        syncSpSetting();
        updateNativeSlot(true);
        scheduleAutoNeuralSl(currentTrackId);
        setTimeout(ensureFallbackButton, 2500);
        setTimeout(markNativeButton, 300);
    }

    function getTrack() {
        try {
            if (api && typeof api.getCurrentTrack === 'function') return api.getCurrentTrack() || null;
        } catch (e) {}
        return null;
    }

    function getTrackId(track) {
        if (!track) return '';
        if (track.id === undefined || track.id === null) return '';
        return String(track.id);
    }

    function getCurrentEntity() {
        try {
            var state = api && typeof api.getState === 'function' ? api.getState() : null;
            var current = state && state.queueState && state.queueState.currentEntity;
            var value = current && current.value;
            return value && value.entity ? value.entity : null;
        } catch (e) {
            return null;
        }
    }

    function collectAudioUrls(entity) {
        var out = [];
        var seen = {};
        function add(value) {
            if (typeof value !== 'string') return;
            var s = value.trim();
            if (!s) return;
            var abs;
            try { abs = new URL(s, window.location.href).href; } catch (e) { return; }
            if (!/^(https?|blob):/i.test(abs)) return;
            if (seen[abs]) return;
            seen[abs] = 1;
            out.push(abs);
        }
        if (!entity) return out;
        var msd = entity.mediaSourceData;
        if (msd) {
            try { add(msd.url); } catch (e) {}
            try { add(msd.src); } catch (e) {}
            var data = msd.data;
            if (data && typeof data === 'object') {
                if (Array.isArray(data.urls)) data.urls.forEach(add);
                add(data.url);
                add(data.src);
                add(data.downloadURL);
                if (Array.isArray(data.mirrorUrls)) data.mirrorUrls.forEach(add);
            }
        }
        try { add(entity.data && entity.data.meta && entity.data.meta.stream && entity.data.meta.stream.url); } catch (e) {}
        try { add(entity.entityData && entity.entityData.data && entity.entityData.data.meta && entity.entityData.data.meta.stream && entity.entityData.data.meta.stream.url); } catch (e) {}
        return out;
    }

    function resolveAudioUrls(trackId, signal) {
        var deadline = Date.now() + 20000;
        var last = [];
        function loop() {
            if (signal && signal.aborted) return Promise.reject(abortError());
            if (String(getTrackId(getTrack())) !== String(trackId)) return Promise.resolve(last);
            var urls = collectAudioUrls(getCurrentEntity());
            if (urls.length) return Promise.resolve(urls);
            if (Date.now() >= deadline) return Promise.resolve(last);
            last = urls;
            setStatus('Жду, пока плеер отдаст ссылку на аудио…', 0.04);
            return sleep(500).then(loop);
        }
        return loop();
    }

    function getProgressSec() {
        try {
            var p = api && typeof api.getProgress === 'function' ? api.getProgress() : null;
            if (typeof p === 'number' && isFinite(p)) return Math.max(0, p);
            if (p && typeof p === 'object') {
                var candidates = [p.position, p.value, p.current, p.progress, p.positionSec];
                for (var i = 0; i < candidates.length; i++) {
                    if (typeof candidates[i] === 'number' && isFinite(candidates[i]) && candidates[i] >= 0) return candidates[i];
                }
            }
            var snap = api && typeof api.getPlayerSnapshot === 'function' ? api.getPlayerSnapshot() : null;
            if (snap) {
                if (typeof snap.progress === 'number') return Math.max(0, snap.progress);
                if (snap.progress && typeof snap.progress.position === 'number') return Math.max(0, snap.progress.position);
            }
        } catch (e) {}
        return 0;
    }

    function getDurationSec() {
        var track = currentTrack;
        var ms = durationMsOf(track);
        if (ms > 0) return ms / 1000;
        try {
            var d = api && typeof api.getDuration === 'function' ? api.getDuration() : null;
            if (typeof d === 'number' && isFinite(d) && d > 0) return d > 10000 ? d / 1000 : d;
        } catch (e) {}
        return 0;
    }

    function isPlaying() {
        try {
            return Boolean(api && typeof api.isPlaying === 'function' && api.isPlaying());
        } catch (e) {
            return false;
        }
    }

    function seek(sec) {
        try {
            if (api && typeof api.setProgress === 'function') api.setProgress(Math.max(0, Number(sec) || 0));
        } catch (e) {}
    }

    function hasPlayerControl() {
        return Boolean(api && api.playerInstance && typeof api.playerInstance.togglePause === 'function');
    }

    function togglePlayback() {
        if (!hasPlayerControl()) {
            setStatus('Плеер ещё не готов. Подождите пару секунд и попробуйте снова.', 0, false);
            return;
        }
        try {
            api.playerInstance.togglePause();
        } catch (e) {
            setStatus('Не удалось переключить воспроизведение.', 0, true);
            return;
        }
        setTimeout(updateTransport, 120);
    }

    function nudgePlayback(delta) {
        var dur = getDurationSec();
        var target = getProgressSec() + delta;
        if (target < 0) target = 0;
        if (dur > 0 && target > dur) target = dur;
        seek(target);
        setTimeout(updateTransport, 60);
    }

    function updateTransport() {
        if (!overlay || mode !== 'edit') return;
        var els = overlay.els;
        if (!els.transport) return;
        if (editTrackId !== currentTrackId) {
            els.transport.hidden = true;
            return;
        }
        els.transport.hidden = false;
        var sec = getProgressSec();
        var dur = getDurationSec();
        if (dur > 0 && sec > dur) sec = dur;
        if (els['play-btn']) {
            var label = isPlaying() ? 'Пауза' : 'Играть';
            if (els['play-btn'].textContent !== label) els['play-btn'].textContent = label;
        }
        if (els.seek && !transportDragging) {
            var max = dur > 0 ? Math.round(dur * 10) : 1;
            if (els.seek.max !== String(max)) els.seek.max = String(max);
            var value = dur > 0 ? String(Math.round(Math.min(sec, dur) * 10)) : '0';
            if (els.seek.value !== value) els.seek.value = value;
        }
        if (els['transport-time']) els['transport-time'].textContent = fmtClock(sec) + ' / ' + fmtClock(dur);
    }

    function onTrackChanged(force) {
        var track = getTrack();
        var id = getTrackId(track);
        var changed = force || id !== currentTrackId;
        currentTrack = track;
        currentTrackId = id;
        if (changed) {
            log('трек', id, titleOf(track), artistsOf(track));
            updateNativeSlot();
            updateFallbackButton();
            markNativeButton();
            if (id && getEntry(id)) {
                var seededEntry = getEntry(id);
                try { seedSpLyrics(id, parseLrc(seededEntry.lrc), seededEntry.wordLines, seededEntry.letterLines); } catch (e) {}
            }
            if (id) scheduleAutoNeuralSl(id);
            patchSpFooter();
            if (overlayOpen) {
                if (mode === 'view' || mode === 'diag' || mode === 'help') renderView();
                else if (mode === 'edit' && editTrackId !== id) {
                    var note = overlay && overlay.els && overlay.els['edit-note'];
                    if (note) {
                        note.hidden = false;
                        note.textContent = 'Сейчас играет другой трек. Редактор относится к «' + fullTitleOf(editTrack) + '».';
                    }
                }
            }
        }
    }

    function notify(message, kind) {
        var text = String(message === undefined || message === null ? '' : message).slice(0, 500);
        if (!text) return;
        try {
            if (api && typeof api.showToast === 'function') {
                var p = api.showToast(text, { durationMs: 4500 }, ADDON_ID);
                if (p && typeof p.catch === 'function') p.catch(function () {});
                return;
            }
        } catch (e) {}
        try {
            if (api && typeof api.showNotification === 'function') {
                var p2 = api.showNotification(text, kind === 'error' ? 'error' : 'info', { durationMs: 4500 }, ADDON_ID);
                if (p2 && typeof p2.catch === 'function') p2.catch(function () {});
            }
        } catch (e) {}
    }

    // ------------------------------------------------------------------
    // Кнопка в плеере
    // ------------------------------------------------------------------

    function ensureNativeSlot() {
        var span = document.getElementById(SLOT_SPAN_ID);
        if (!span) {
            span = document.createElement('span');
            span.id = SLOT_SPAN_ID;
            span.hidden = true;
            span.style.display = 'none';
            span.setAttribute('data-pulsesync-native-slot', 'playerBarButtons');
            span.setAttribute('data-pulsesync-addon-id', ADDON_ID);
            span.setAttribute('data-pulsesync-native-slot-item-id', SLOT_ITEM_ID);
            span.setAttribute('data-pulsesync-native-slot-position', 'end');
            span.addEventListener('pulsesync:native-slot-activate', function (event) {
                if (event && typeof event.preventDefault === 'function') event.preventDefault();
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
                toggleOverlay();
            });
            (document.body || document.documentElement).appendChild(span);
        }
        updateNativeSlot();
    }

    function nativePayload() {
        var has = Boolean(currentTrackId && getEntry(currentTrackId));
        return {
            label: 'Свои тексты',
            description: has ? 'Открыть свой текст для этого трека' : 'Добавить свой текст для этого трека',
            icon: 'edit'
        };
    }

    function updateNativeSlot(force) {
        var span = document.getElementById(SLOT_SPAN_ID);
        if (!span) return;
        var payload = nativePayload();
        var key = JSON.stringify(payload);
        if (!force && span.getAttribute('data-pcl-payload') === key) return;
        span.setAttribute('data-pcl-payload', key);
        span.setAttribute('data-pulsesync-native-slot-payload', key);
        try {
            if (api && typeof api.refreshPlayerBar === 'function') api.refreshPlayerBar();
        } catch (e) {}
        setTimeout(markNativeButton, 220);
    }

    function findInjectedButton(label) {
        var buttons = document.querySelectorAll('button[data-pulsesync-addon-player-button]');
        for (var i = 0; i < buttons.length; i++) {
            if (buttons[i].getAttribute('aria-label') === label) return buttons[i];
        }
        return null;
    }

    function markNativeButton() {
        var has = Boolean(currentTrackId && getEntry(currentTrackId));
        var button = findInjectedButton('Свои тексты');
        if (button) button.classList.toggle('pcl-has-custom', has);
    }

    function ensureFallbackButton() {
        var injected = findInjectedButton('Свои тексты');
        var existing = document.querySelector('.pcl-fallback-btn, .pcl-floating-btn');
        if (injected) {
            if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
            nativeButtonMissingSince = 0;
            return;
        }
        if (existing) {
            var has = Boolean(currentTrackId && getEntry(currentTrackId));
            existing.setAttribute('data-pcl-has', has ? '1' : '0');
            return;
        }
        if (!nativeButtonMissingSince) nativeButtonMissingSince = Date.now();
        if (Date.now() - nativeButtonMissingSince < 2500) return;

        var lyricsButton = document.querySelector(LYRICS_BUTTONS);
        if (lyricsButton && lyricsButton.parentElement) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pcl-bar-btn pcl-fallback-btn';
            btn.setAttribute('aria-label', 'Свои тексты');
            btn.title = 'Свои тексты';
            btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 11h10M4 16h7"/><path d="M14.5 20.5l4.6-4.6a1.7 1.7 0 0 0 0-2.4l-.6-.6a1.7 1.7 0 0 0-2.4 0l-4.6 4.6v3z"/></svg>';
            btn.addEventListener('click', function (event) {
                event.preventDefault();
                event.stopPropagation();
                toggleOverlay();
            });
            lyricsButton.parentElement.insertBefore(btn, lyricsButton.nextSibling);
            btn.setAttribute('data-pcl-has', getEntry(currentTrackId) ? '1' : '0');
            return;
        }

        var floating = document.createElement('button');
        floating.type = 'button';
        floating.className = 'pcl-floating-btn';
        floating.textContent = 'Текст';
        floating.setAttribute('aria-label', 'Свои тексты');
        floating.title = 'Свои тексты';
        floating.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();
            toggleOverlay();
        });
        (document.body || document.documentElement).appendChild(floating);
        floating.setAttribute('data-pcl-has', getEntry(currentTrackId) ? '1' : '0');
    }

    function updateFallbackButton() {
        var btn = document.querySelector('.pcl-fallback-btn, .pcl-floating-btn');
        if (!btn) return;
        btn.setAttribute('data-pcl-has', currentTrackId && getEntry(currentTrackId) ? '1' : '0');
    }

    function startEnsureLoop() {
        ensureNativeSlot();
        if (observing) return;
        observing = true;
        var mo = new MutationObserver(function () {
            if (ensureTimer) return;
            ensureTimer = setTimeout(function () {
                ensureTimer = 0;
                ensureNativeSlot();
                ensureFallbackButton();
                markNativeButton();
                patchSpFooter();
            }, 300);
        });
        mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
        intervals.push(setInterval(function () {
            ensureNativeSlot();
            ensureFallbackButton();
            markNativeButton();
            patchSpFooter();
        }, 4000));
        document.addEventListener('fullscreenchange', function () {
            var parent = document.fullscreenElement || document.body;
            if (overlay && overlay.host && overlay.host.parentNode !== parent) parent.appendChild(overlay.host);
            if (intro && intro.host && intro.host.parentNode !== parent) parent.appendChild(intro.host);
        });
    }

    // ------------------------------------------------------------------
    // Экран «Свои тексты»
    // ------------------------------------------------------------------

    var PANEL_CSS = [
        ':host{all:initial;position:fixed;inset:0;z-index:2147482000;display:block;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#f2efe9;}',
        ':host([hidden]){display:none;}',
        '[hidden]{display:none!important;}',
        '*,*::before,*::after{box-sizing:border-box;}',
        '.backdrop{position:absolute;inset:0;background:rgba(7,7,9,.66);}',
        '.panel{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(960px,calc(100vw - 32px));max-height:min(92vh,920px);display:flex;flex-direction:column;background:#141416;border:1px solid rgba(255,255,255,.1);border-radius:14px;overflow:hidden;outline:none;}',
        '.head{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid rgba(255,255,255,.08);}',
        '.eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#9a958c;font-weight:600;white-space:nowrap;}',
        '.head-actions{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;}',
        '.icon-close{width:30px;height:30px;flex:0 0 auto;border:0;border-radius:7px;background:transparent;color:#b8b2a8;font:400 24px/1 system-ui,sans-serif;cursor:pointer;padding:0 0 2px;}',
        '.icon-close:hover{background:rgba(255,255,255,.07);color:#f2efe9;}',
        '.track-row{display:flex;gap:14px;align-items:center;padding:14px 18px;border-bottom:1px solid rgba(255,255,255,.06);}',
        '.cover-wrap{width:56px;height:56px;flex:0 0 auto;border-radius:8px;overflow:hidden;background:#1d1d20;position:relative;}',
        '.cover{width:100%;height:100%;object-fit:cover;display:block;}',
        '.cover-letter{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:600;color:#c9a86a;}',
        '.track-info{min-width:0;flex:1;}',
        '.title{font-size:17px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.sub{font-size:13px;color:#9a958c;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.meta-line{display:flex;align-items:center;gap:10px;margin-top:5px;font-size:12px;color:#7f7b74;min-height:16px;}',
        '.time{margin-left:auto;font-variant-numeric:tabular-nums;white-space:nowrap;}',
        '.body{flex:1;min-height:0;display:flex;flex-direction:column;}',
        '.view{flex:1;min-height:0;display:flex;flex-direction:column;}',
        '.lyrics{position:relative;flex:1;min-height:0;overflow-y:auto;padding:8px 18px 26px 22px;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent;}',
        '.lyrics::-webkit-scrollbar{width:8px;}',
        '.lyrics::-webkit-scrollbar-thumb{background:rgba(255,255,255,.16);border-radius:4px;}',
        '.line{display:block;width:100%;text-align:left;border:0;border-left:2px solid transparent;border-radius:0 6px 6px 0;background:transparent;color:#a9a49b;font:inherit;font-size:19px;line-height:1.4;padding:7px 10px 7px 12px;cursor:pointer;transition:color .15s,border-color .15s,background .15s;}',
        '.line:hover{color:#e6e1d8;background:rgba(255,255,255,.04);}',
        '.line.active{color:#f5f1e9;border-left-color:#c9a86a;}',
        '.line.static{cursor:default;}',
        '.line.static:hover{color:#a9a49b;background:transparent;}',
        '.line .word{transition:color .12s;}',
        '.line .word.done{color:#d8d2c7;}',
        '.line .word.active{color:#c9a86a;}',
        '.line.active .word{color:#f5f1e9;}',
        '.line.active .word.done{color:#cfc9bf;}',
        '.line.active .word.active{color:#c9a86a;}',
        '.empty{flex:1;display:flex;align-items:center;justify-content:center;padding:26px 22px;}',
        '.empty-card{max-width:540px;}',
        '.empty-title{font-size:18px;font-weight:600;margin:0 0 8px;}',
        '.empty-text{font-size:13px;line-height:1.55;color:#9a958c;margin:0;}',
        '.muted{color:#9a958c;font-size:13px;line-height:1.55;}',
        '.empty-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:16px;}',
        '.edit{flex:1;min-height:0;display:flex;flex-direction:column;gap:8px;padding:0 18px 16px;}',
        '.toolbar{display:flex;gap:6px;flex-wrap:wrap;padding-top:12px;}',
        '.transport{display:flex;align-items:center;gap:8px;padding-top:2px;}',
        '.transport .btn{padding:6px 10px;}',
        '.seek{flex:1;min-width:80px;height:16px;-webkit-appearance:none;appearance:none;background:transparent;cursor:pointer;margin:0;}',
        '.seek::-webkit-slider-runnable-track{height:2px;background:rgba(255,255,255,.18);border-radius:1px;}',
        '.seek::-webkit-slider-thumb{-webkit-appearance:none;width:12px;height:12px;border-radius:50%;background:#c9a86a;margin-top:-5px;}',
        '.seek:focus{outline:none;}',
        '.seek:focus-visible::-webkit-slider-thumb{box-shadow:0 0 0 3px rgba(201,168,106,.25);}',
        '.transport-time{font-size:12px;color:#9a958c;font-variant-numeric:tabular-nums;white-space:nowrap;min-width:84px;text-align:right;}',
        '.edit-split{flex:1;min-height:0;display:flex;gap:14px;}',
        '.edit-main{flex:1.15;min-width:0;display:flex;flex-direction:column;gap:8px;}',
        '.edit-preview{flex:0.85;min-width:0;display:flex;flex-direction:column;border-left:1px solid rgba(255,255,255,.08);padding-left:14px;}',
        '.preview-head{display:flex;align-items:center;justify-content:space-between;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#9a958c;font-weight:600;padding:4px 0 6px;}',
        '.preview-badge{font-size:11px;letter-spacing:0;text-transform:none;color:#c9a86a;font-weight:500;}',
        '.preview-lyrics{flex:1;min-height:0;overflow-y:auto;padding-right:4px;}',
        '.preview-line{display:block;width:100%;text-align:left;border:0;border-left:2px solid transparent;background:transparent;color:#9a958c;font:inherit;font-size:15px;line-height:1.4;padding:5px 8px 5px 10px;border-radius:0 5px 5px 0;cursor:pointer;}',
        '.preview-line:hover{color:#e6e1d8;background:rgba(255,255,255,.04);}',
        '.preview-line.active{color:#f5f1e9;border-left-color:#c9a86a;}',
        '.preview-line.static{cursor:default;}',
        '.preview-line .word.done{color:#d8d2c7;}',
        '.preview-line .word.active{color:#c9a86a;}',
        '.preview-line.active .word.active{color:#c9a86a;}',
        '.status-head{display:flex;align-items:center;gap:8px;}',
        '.status-elapsed{margin-left:auto;font-size:12px;color:#9a958c;font-variant-numeric:tabular-nums;white-space:nowrap;}',
        '.spinner{width:14px;height:14px;flex:0 0 auto;border:2px solid rgba(255,255,255,.16);border-top-color:#c9a86a;border-radius:50%;animation:pcl-spin .8s linear infinite;}',
        '@keyframes pcl-spin{to{transform:rotate(360deg);}}',
        '.edit-note{font-size:12px;color:#c9a86a;line-height:1.4;padding-top:10px;}',
        '.editor{flex:1;min-height:220px;width:100%;resize:vertical;background:#0f0f11;color:#ece7de;border:1px solid rgba(255,255,255,.12);border-radius:8px;padding:12px 14px;font:13px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;outline:none;}',
        '.editor:focus{border-color:rgba(201,168,106,.7);}',
        '.editor[readonly]{opacity:.7;}',
        '.status{border:1px solid rgba(255,255,255,.1);border-radius:8px;padding:10px 12px;font-size:13px;color:#c7c2b8;line-height:1.45;}',
        '.status.error{border-color:rgba(209,122,106,.5);color:#e0b0a4;}',
        '.status-bar-wrap{height:2px;background:rgba(255,255,255,.08);margin-top:8px;overflow:hidden;border-radius:1px;}',
        '.status-bar{height:100%;width:0;background:#c9a86a;transition:width .2s;}',
        '.edit-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
        '.spacer{flex:1;}',
        '.btn{border:1px solid rgba(255,255,255,.14);background:transparent;color:#e6e1d8;border-radius:7px;padding:7px 11px;font:500 13px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;}',
        '.btn:hover{background:rgba(255,255,255,.06);}',
        '.btn.primary{border-color:#c9a86a;background:#c9a86a;color:#141416;}',
        '.btn.primary:hover{background:#d4b57a;}',
        '.btn.danger{border-color:rgba(209,122,106,.45);color:#e0b0a4;}',
        '.btn.ghost{border-color:transparent;color:#b9b3a9;}',
        '.btn:disabled{opacity:.45;cursor:default;}',
        '.link{border:0;background:none;color:#c9a86a;font:inherit;font-size:13px;cursor:pointer;padding:0;text-decoration:underline;}',
        '.info h3{margin:0 0 10px;font-size:16px;font-weight:600;}',
        '.info p{margin:0 0 10px;}',
        '.info pre{white-space:pre-wrap;word-break:break-word;background:#0f0f11;border:1px solid rgba(255,255,255,.1);border-radius:8px;padding:12px;font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;color:#cfc9bf;max-height:46vh;overflow:auto;margin:10px 0;}',
        '.toast{position:absolute;left:50%;bottom:18px;transform:translateX(-50%);max-width:80%;background:#222226;border:1px solid rgba(255,255,255,.12);color:#ece7de;font-size:13px;line-height:1.4;padding:9px 14px;border-radius:8px;}',
        '@media (max-width:720px){.panel{width:calc(100vw - 16px);max-height:94vh;}.track-row{padding:12px 14px;}.head{padding:12px 14px;}.line{font-size:17px;}.lyrics{padding:6px 10px 18px 14px;}.cover-wrap{width:44px;height:44px;}.edit{padding:0 14px 12px;}.edit-split{flex-direction:column;gap:8px;}.edit-preview{border-left:0;border-top:1px solid rgba(255,255,255,.08);padding-left:0;padding-top:8px;max-height:170px;}}',
        '@media (prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important;}}'
    ].join('');

    var PANEL_HTML = [
        '<style>' + PANEL_CSS + '</style>',
        '<div class="backdrop" data-pcl-action="backdrop"></div>',
        '<section class="panel" role="dialog" aria-modal="true" aria-label="Свои тексты" tabindex="-1" data-role="panel">',
        '  <header class="head">',
        '    <span class="eyebrow">Свои тексты</span>',
        '    <div class="head-actions" data-role="actions"></div>',
        '    <button type="button" class="icon-close" data-pcl-action="close" aria-label="Закрыть">×</button>',
        '  </header>',
        '  <div class="track-row">',
        '    <div class="cover-wrap"><img class="cover" data-role="cover" alt=""><span class="cover-letter" data-role="cover-letter" hidden></span></div>',
        '    <div class="track-info">',
        '      <div class="title" data-role="title"></div>',
        '      <div class="sub" data-role="artists"></div>',
        '      <div class="meta-line"><span data-role="badges"></span><span class="time" data-role="time"></span></div>',
        '    </div>',
        '  </div>',
        '  <div class="body">',
        '    <div class="view" data-role="view">',
        '      <div class="lyrics" data-role="lyrics" tabindex="0" aria-label="Текст песни"></div>',
        '      <div class="empty" data-role="empty" hidden></div>',
        '    </div>',
        '    <div class="edit" data-role="edit" hidden>',
        '      <div class="toolbar">',
        '        <button type="button" class="btn ghost" data-pcl-action="insert-time">Вставить время</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="make-lrc">Сделать LRC</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="import">Импорт LRC</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="find-lyrics">Найти текст</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="find-azlyrics">Найти на AZLyrics</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="azlyrics-url">Ссылка AZLyrics</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="export">Экспорт LRC</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="clipboard">Из буфера</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="file">Аудиофайл</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="toggle-sync" data-role="sync-toggle">Разметка по клику: выкл</button>',
        '        <button type="button" class="btn" data-pcl-action="recognize">Распознать через Deepgram</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="deepseek-check">Проверить DeepSeek</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="align-audio">Таймкоды Deepgram</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="align-file">Файл для таймкодов</button>',
        '        <button type="button" class="btn" data-pcl-action="neural-align">SL по аудио (нейро)</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="neural-file">Файл для нейро-SL</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="toggle-auto-sl" data-role="auto-sl-toggle">Авто-SL: выкл</button>',
        '      </div>',
        '      <div class="transport" data-role="transport">',
        '        <button type="button" class="btn ghost" data-pcl-action="toggle-play" data-role="play-btn">Играть</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="seek-back">−5 с</button>',
        '        <button type="button" class="btn ghost" data-pcl-action="seek-fwd">+5 с</button>',
        '        <input type="range" class="seek" data-role="seek" min="0" max="1000" step="1" value="0" aria-label="Позиция трека">',
        '        <span class="transport-time" data-role="transport-time">0:00 / 0:00</span>',
        '      </div>',
        '      <div class="edit-note" data-role="edit-note" hidden></div>',
        '      <div class="edit-split">',
        '        <div class="edit-main">',
        '          <textarea class="editor" data-role="editor" spellcheck="false" placeholder="[00:12.34] Первая строка&#10;[00:16.80] Вторая строка&#10;&#10;Можно вставить и обычный текст без таймингов."></textarea>',
        '          <div class="status" data-role="status" hidden>',
        '            <div class="status-head"><span class="spinner" data-role="status-spinner" hidden></span><span data-role="status-text"></span><span class="status-elapsed" data-role="status-elapsed" hidden></span></div>',
        '            <div class="status-bar-wrap"><div class="status-bar" data-role="status-bar"></div></div>',
        '            <button type="button" class="link" data-pcl-action="cancel-busy" data-role="cancel-busy" hidden>Отменить</button>',
        '          </div>',
        '          <div class="edit-actions" data-role="edit-actions"></div>',
        '        </div>',
        '        <div class="edit-preview">',
        '          <div class="preview-head"><span>Предпросмотр</span><span class="preview-badge" data-role="preview-badge"></span></div>',
        '          <div class="preview-lyrics" data-role="preview"></div>',
        '        </div>',
        '      </div>',
        '    </div>',
        '  </div>',
        '  <div class="toast" data-role="toast" hidden></div>',
        '</section>'
    ].join('\n');

    // ------------------------------------------------------------------
    // Первый запуск: инструкция по letter-aligner
    // ------------------------------------------------------------------

    var INTRO_CSS = [
        ':host{all:initial;position:fixed;inset:0;z-index:2147482100;display:block;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#f2efe9;}',
        ':host([hidden]){display:none;}',
        '[hidden]{display:none!important;}',
        '*,*::before,*::after{box-sizing:border-box;}',
        '.backdrop{position:absolute;inset:0;background:rgba(7,7,9,.72);}',
        '.card{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(660px,calc(100vw - 32px));max-height:min(92vh,860px);display:flex;flex-direction:column;background:#141416;border:1px solid rgba(255,255,255,.1);border-radius:14px;overflow:hidden;outline:none;box-shadow:0 30px 90px rgba(0,0,0,.5);}',
        '.head{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid rgba(255,255,255,.08);}',
        '.eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#c9a86a;font-weight:600;}',
        '.icon-close{width:30px;height:30px;margin-left:auto;flex:0 0 auto;border:0;border-radius:7px;background:transparent;color:#b8b2a8;font:400 24px/1 system-ui,sans-serif;cursor:pointer;padding:0 0 2px;}',
        '.icon-close:hover{background:rgba(255,255,255,.07);color:#f2efe9;}',
        '.content{flex:1;min-height:0;padding:22px 24px 18px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent;}',
        'h2{margin:0 0 12px;font-size:23px;line-height:1.25;font-weight:600;}',
        '.lead{margin:0 0 18px;font-size:14px;line-height:1.55;color:#b8b2a8;}',
        '.steps{margin:0;padding:0;list-style:none;counter-reset:step;display:flex;flex-direction:column;gap:14px;}',
        '.steps li{position:relative;padding-left:38px;font-size:13px;line-height:1.55;color:#cfc9bf;}',
        '.steps li::before{counter-increment:step;content:counter(step);position:absolute;left:0;top:1px;width:24px;height:24px;border:1px solid rgba(201,168,106,.45);border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;color:#c9a86a;}',
        '.steps b{color:#f2efe9;font-weight:600;}',
        'code{font:12px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;background:#0f0f11;border:1px solid rgba(255,255,255,.1);border-radius:4px;padding:1px 5px;color:#e6e1d8;white-space:nowrap;}',
        '.link{border:0;background:none;color:#c9a86a;font:inherit;font-size:13px;cursor:pointer;padding:0;text-decoration:underline;}',
        '.link:hover{color:#d4b57a;}',
        '.server-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:18px;padding:10px 12px;border:1px solid rgba(255,255,255,.1);border-radius:8px;background:rgba(0,0,0,.14);}',
        '.server-state{font-size:13px;line-height:1.45;color:#c7c2b8;}',
        '.server-state.ok{color:#c9a86a;}',
        '.server-state.bad{color:#e0b0a4;}',
        '.server-row .link{margin-left:auto;white-space:nowrap;}',
        '.note{margin:16px 0 0;font-size:12px;line-height:1.5;color:#8f8a81;}',
        '.foot{display:flex;align-items:center;gap:14px;flex-wrap:wrap;padding:14px 24px;border-top:1px solid rgba(255,255,255,.08);background:rgba(0,0,0,.12);}',
        '.check{display:flex;align-items:center;gap:8px;font-size:13px;color:#b8b2a8;cursor:pointer;user-select:none;}',
        '.check input{width:15px;height:15px;margin:0;accent-color:#c9a86a;cursor:pointer;}',
        '.foot-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
        '.btn{border:1px solid rgba(255,255,255,.14);background:transparent;color:#e6e1d8;border-radius:7px;padding:8px 12px;font:500 13px/1 system-ui,sans-serif;cursor:pointer;white-space:nowrap;}',
        '.btn:hover{background:rgba(255,255,255,.06);}',
        '.btn.primary{border-color:#c9a86a;background:#c9a86a;color:#141416;}',
        '.btn.primary:hover{background:#d4b57a;}',
        '@media (max-width:560px){.content{padding:18px 16px 14px;}.foot{padding:12px 16px;}.foot-actions{width:100%;}.btn{flex:1;text-align:center;}}',
        '@media (prefers-reduced-motion:reduce){*{transition:none!important;}}'
    ].join('');

    var INTRO_HTML = [
        '<style>' + INTRO_CSS + '</style>',
        '<div class="backdrop" data-intro-action="close"></div>',
        '<section class="card" role="dialog" aria-modal="true" aria-label="Как установить letter-aligner" tabindex="-1" data-role="card">',
        '  <header class="head">',
        '    <span class="eyebrow">Нейро-SL</span>',
        '    <button type="button" class="icon-close" data-intro-action="close" aria-label="Закрыть">×</button>',
        '  </header>',
        '  <div class="content">',
        '    <h2>Для нейронного SL нужен letter-aligner</h2>',
        '    <p class="lead">Это локальный сервер, который расставляет время каждой буквы. Он работает на вашем компьютере: аудио и текст не уходят в интернет.</p>',
        '    <ol class="steps">',
        '      <li><b>Скачайте letter-aligner</b> с GitHub и распакуйте в любую папку. <button type="button" class="link" data-intro-action="github">Открыть GitHub</button></li>',
        '      <li><b>Запустите <code>install.cmd</code></b>. Он поставит uv, Python 3.12, PyTorch и зависимости. Первый раз это занимает несколько минут.</li>',
        '      <li><b>Запустите <code>start-server.cmd</code></b> и не закрывайте окно сервера. Можно свернуть.</li>',
        '      <li><b>Проверьте сервер:</b> <code data-role="intro-url">http://127.0.0.1:8765/api/status</code>. В ответе должно быть <code>"model_exists": true</code>.</li>',
        '      <li><b>Включите «Авто-SL: размечать новые треки автоматически»</b> в настройках аддона: «Нейро-SL (letter-aligner)».</li>',
        '    </ol>',
        '    <div class="server-row"><span class="server-state" data-role="intro-status">Проверяю сервер…</span><button type="button" class="link" data-intro-action="check">Проверить</button></div>',
        '    <p class="note">Подробный гайд: <button type="button" class="link" data-intro-action="guide">инструкция по нейро-SL</button>. Аддон и сервер устанавливаются отдельно.</p>',
        '  </div>',
        '  <footer class="foot">',
        '    <label class="check"><input type="checkbox" data-role="intro-never"> <span>Больше не показывать</span></label>',
        '    <div class="foot-actions">',
        '      <button type="button" class="btn" data-intro-action="close">Закрыть</button>',
        '      <button type="button" class="btn primary" data-intro-action="github">Скачать letter-aligner</button>',
        '    </div>',
        '  </footer>',
        '</section>'
    ].join('\n');

    function ensureIntro() {
        if (intro && intro.host && intro.host.isConnected) return intro;
        var host = document.createElement('div');
        host.id = 'pcl-letter-align-intro';
        host.hidden = true;
        var shadow;
        try {
            shadow = host.attachShadow({ mode: 'open' });
        } catch (e) {
            shadow = host;
        }
        shadow.innerHTML = INTRO_HTML;
        var els = {};
        shadow.querySelectorAll('[data-role]').forEach(function (el) {
            els[el.getAttribute('data-role')] = el;
        });
        var parent = document.fullscreenElement || document.body || document.documentElement;
        parent.appendChild(host);
        intro = { host: host, shadow: shadow, els: els };

        shadow.addEventListener('click', function (event) {
            var target = event.target;
            if (!(target instanceof Element)) return;
            var actionEl = target.closest('[data-intro-action]');
            if (!actionEl) return;
            var action = actionEl.getAttribute('data-intro-action');
            if (action === 'close') closeLetterAlignIntro();
            else if (action === 'github') openExternalUrl('https://github.com/Ap4kG/letter-aligner');
            else if (action === 'guide') openExternalUrl('https://github.com/Ap4kG/pulsesync-custom-lyrics/blob/main/docs/auto-sl-quickstart.md');
            else if (action === 'check') checkIntroServer();
        });

        shadow.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeLetterAlignIntro();
            }
        });

        return intro;
    }

    function openExternalUrl(url) {
        try {
            window.open(url, '_blank', 'noopener');
        } catch (e) {
            warn('не удалось открыть ссылку', e);
        }
    }

    function probeNeuralServer(timeout) {
        var ctl = new AbortController();
        var timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, timeout || 3000);
        return fetch(neuralServerBase() + '/api/status', { signal: ctl.signal, cache: 'no-store' })
            .then(function (response) {
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.json();
            })
            .then(function (data) {
                if (data && data.model_exists === false) return { state: 'no-model', data: data };
                return { state: 'ready', data: data };
            })
            .catch(function (error) { return { state: 'offline', error: error }; })
            .finally(function () { clearTimeout(timer); });
    }

    function renderIntroStatus(state) {
        var statusEl = intro && intro.els ? intro.els['intro-status'] : null;
        if (!statusEl) return;
        if (state === 'ready') {
            statusEl.textContent = 'Сервер готов: модель загружена.';
            statusEl.className = 'server-state ok';
        } else if (state === 'no-model') {
            statusEl.textContent = 'Сервер отвечает, но модель не установлена. Запустите install.cmd.';
            statusEl.className = 'server-state bad';
        } else {
            statusEl.textContent = 'Сервер не отвечает. Установите letter-aligner и запустите start-server.cmd.';
            statusEl.className = 'server-state bad';
        }
    }

    function checkIntroServer() {
        var seq = ++introCheckSeq;
        var statusEl = intro && intro.els ? intro.els['intro-status'] : null;
        if (statusEl) {
            statusEl.textContent = 'Проверяю сервер…';
            statusEl.className = 'server-state';
        }
        return probeNeuralServer(3000).then(function (res) {
            if (seq === introCheckSeq) renderIntroStatus(res.state);
            return res.state;
        });
    }

    function openLetterAlignIntro(state) {
        var it = ensureIntro();
        if (!it) return;
        if (it.els['intro-never']) it.els['intro-never'].checked = introDismissed();
        if (it.els['intro-url']) it.els['intro-url'].textContent = neuralServerBase() + '/api/status';
        it.host.hidden = false;
        if (state) renderIntroStatus(state);
        else checkIntroServer();
        setTimeout(function () {
            try { if (it.els.card) it.els.card.focus(); } catch (e) {}
        }, 0);
    }

    function closeLetterAlignIntro() {
        if (!intro || !intro.host) return;
        var never = intro.els['intro-never'] ? intro.els['intro-never'].checked : false;
        if (never !== introDismissed()) setIntroDismissed(never);
        intro.host.hidden = true;
    }

    function maybeShowLetterAlignIntro() {
        if (introDismissed()) return;
        probeNeuralServer(3000).then(function (res) {
            if (res.state === 'ready' || introDismissed()) return;
            if (overlayOpen) {
                introTimer = setTimeout(maybeShowLetterAlignIntro, 4000);
                return;
            }
            openLetterAlignIntro(res.state);
        });
    }

    function scheduleLetterAlignIntro() {
        if (introDismissed()) return;
        clearTimeout(introTimer);
        introTimer = setTimeout(maybeShowLetterAlignIntro, 2500);
    }

    function ensureOverlay() {
        if (overlay && overlay.host && overlay.host.isConnected) return overlay;
        var host = document.createElement('div');
        host.id = 'pcl-overlay-host';
        host.hidden = true;
        var shadow;
        try {
            shadow = host.attachShadow({ mode: 'open' });
        } catch (e) {
            shadow = host;
        }
        shadow.innerHTML = PANEL_HTML;
        var els = {};
        shadow.querySelectorAll('[data-role]').forEach(function (el) {
            els[el.getAttribute('data-role')] = el;
        });
        var parent = document.fullscreenElement || document.body || document.documentElement;
        parent.appendChild(host);
        overlay = { host: host, shadow: shadow, els: els };

        var cover = els.cover;
        if (cover) {
            cover.addEventListener('error', function () {
                cover.hidden = true;
                if (els['cover-letter']) els['cover-letter'].hidden = false;
            });
        }

        shadow.addEventListener('click', function (event) {
            var target = event.target;
            if (!(target instanceof Element)) return;
            var line = target.closest('.line[data-time]');
            if (line) {
                var clickedWord = target.closest('.word[data-start]');
                if (line.closest('.preview-lyrics')) {
                    handlePreviewLineClick(line, clickedWord);
                    return;
                }
                var time = clickedWord ? Number(clickedWord.getAttribute('data-start')) : Number(line.getAttribute('data-time'));
                if (isFinite(time)) {
                    seek(Math.max(0, time - 0.15));
                    autoScrollLockUntil = Date.now() + 2500;
                }
                return;
            }
            var actionEl = target.closest('[data-pcl-action]');
            if (!actionEl) return;
            var action = actionEl.getAttribute('data-pcl-action');
            handleAction(action, actionEl, event);
        });

        if (els.editor) {
            els.editor.addEventListener('input', function () {
                editDirty = true;
                editLetterLines = null;
                schedulePreview();
            });
            els.editor.addEventListener('keydown', function (event) {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    saveEdit();
                }
            });
        }

        if (els.seek) {
            els.seek.addEventListener('pointerdown', function () {
                transportDragging = true;
            });
            els.seek.addEventListener('input', function () {
                transportDragging = true;
                var dur = getDurationSec();
                var max = Number(els.seek.max) || 1;
                var sec = max > 0 ? (Number(els.seek.value) / max) * dur : 0;
                if (els['transport-time']) els['transport-time'].textContent = fmtClock(sec) + ' / ' + fmtClock(dur);
            });
            els.seek.addEventListener('change', function () {
                var dur = getDurationSec();
                var max = Number(els.seek.max) || 1;
                var sec = max > 0 ? (Number(els.seek.value) / max) * dur : 0;
                seek(sec);
                transportDragging = false;
                setTimeout(updateTransport, 80);
            });
            els.seek.addEventListener('blur', function () {
                transportDragging = false;
                updateTransport();
            });
        }

        if (els.lyrics) {
            els.lyrics.addEventListener('wheel', function () {
                autoScrollLockUntil = Date.now() + 2500;
            }, { passive: true });
        }

        shadow.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeOverlay(false);
            }
        });

        return overlay;
    }

    function addAction(action, label, kind) {
        if (!overlay) return null;
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn ' + (kind || 'ghost');
        btn.textContent = label;
        btn.setAttribute('data-pcl-action', action);
        overlay.els.actions.appendChild(btn);
        return btn;
    }

    function resetActions() {
        if (overlay && overlay.els.actions) overlay.els.actions.innerHTML = '';
    }

    function fillTrack(track) {
        if (!overlay) return;
        var els = overlay.els;
        var cover = coverOf(track);
        if (cover) {
            els.cover.src = cover;
            els.cover.hidden = false;
            els['cover-letter'].hidden = true;
        } else {
            els.cover.removeAttribute('src');
            els.cover.hidden = true;
            els['cover-letter'].textContent = (fullTitleOf(track).charAt(0) || '?').toUpperCase();
            els['cover-letter'].hidden = false;
        }
        els.title.textContent = fullTitleOf(track);
        els.artists.textContent = artistsOf(track) || 'Неизвестный исполнитель';
        if (els['edit-note']) els['edit-note'].hidden = true;
    }

    function addBadge(text) {
        if (!overlay) return;
        var span = document.createElement('span');
        span.textContent = text;
        overlay.els.badges.appendChild(span);
    }

    function setBadges(items) {
        if (!overlay) return;
        overlay.els.badges.innerHTML = '';
        for (var i = 0; i < items.length; i++) {
            if (!items[i]) continue;
            if (i) overlay.els.badges.appendChild(document.createTextNode(' · '));
            overlay.els.badges.appendChild(document.createTextNode(items[i]));
        }
    }

    function updateTimeLine() {
        if (!overlay) return;
        if (mode === 'edit' && editTrackId !== currentTrackId) {
            overlay.els.time.textContent = '';
            return;
        }
        var sec = getProgressSec();
        var dur = getDurationSec();
        overlay.els.time.textContent = dur > 0 ? fmtClock(sec) + ' / ' + fmtClock(dur) : fmtClock(sec);
    }

    function renderView() {
        if (!overlay) return;
        mode = 'view';
        editDirty = false;
        var els = overlay.els;
        els.view.hidden = false;
        els.edit.hidden = true;
        resetActions();
        var track = currentTrack;
        if (!track) {
            fillTrack({ title: 'Ничего не играет', artists: [] });
            setBadges([]);
            els.lyrics.hidden = true;
            els.empty.hidden = false;
            renderEmpty('Ничего не играет', 'Включите трек в Яндекс Музыке и откройте «Свои тексты» снова.');
            addAction('close', 'Закрыть', 'ghost');
            updateTimeLine();
            updateAutoSlToggle();
            return;
        }
        fillTrack(track);
        var id = currentTrackId;
        var entry = id ? getEntry(id) : null;
        var parsed = entry ? parseLrc(entry.lrc) : null;
        els.lyrics.innerHTML = '';
        els.lineEls = [];
        lastActiveLine = -1;

        if (!entry || !parsed || !parsed.lines.length) {
            els.lyrics.hidden = true;
            els.empty.hidden = false;
            var bits = [];
            if (track.lyricsAvailable === false) bits.push('В Яндекс Музыке текста тоже нет.');
            else if (track.lyricsAvailable === true) bits.push('В Яндекс Музыке текст есть, но можно добавить свой.');
            renderEmpty('Для этого трека пока нет своего текста.', bits.concat(['Вставьте LRC или обычный текст либо распознайте аудио через Deepgram.']).join(' '));
            var emptyActions = els.empty.querySelector('.empty-actions');
            if (emptyActions) {
                addEmptyAction(emptyActions, 'neural-sl', 'Сделать SL по аудио', 'primary');
                addEmptyAction(emptyActions, 'edit', 'Добавить текст', '');
                addEmptyAction(emptyActions, 'find-lyrics', 'Найти текст в интернете', '');
                addEmptyAction(emptyActions, 'find-azlyrics', 'Найти на AZLyrics', '');
                if (ownSettings.deepgramApiKey) addEmptyAction(emptyActions, 'recognize', 'Распознать через Deepgram', '');
                else addEmptyAction(emptyActions, 'settings-help', 'Где взять ключ Deepgram', '');
                addEmptyAction(emptyActions, 'diagnostics', 'Диагностика', 'ghost');
                addEmptyAction(emptyActions, 'instruction', 'Инструкция', 'ghost');
            }
            setBadges([]);
            addAction('neural-sl', 'Сделать SL по аудио', 'primary');
            addAction('edit', 'Добавить текст', 'ghost');
            addAction('find-lyrics', 'Найти текст', 'ghost');
            addAction('find-azlyrics', 'Найти на AZLyrics', 'ghost');
            if (ownSettings.deepgramApiKey) addAction('recognize', 'Распознать', 'ghost');
            addAction('close', 'Закрыть', 'ghost');
            addAutoSlAction();
            updateAutoSlToggle();
            updateTimeLine();
            return;
        }

        els.lyrics.hidden = false;
        els.empty.hidden = true;
        renderLyrics(parsed, entry.wordLines);
        var badges = [];
        badges.push(parsed.synced ? 'LRC' : 'Текст');
        if (parsed.synced) badges.push('по словам');
        if (entry.source && entry.source.indexOf('deepgram') >= 0) badges.push('Deepgram');
        if (entry.source && entry.source.indexOf('deepseek') >= 0) badges.push('DeepSeek');
        if (entry.source === 'lrclib') badges.push('LRCLIB');
        if (entry.source === 'azlyrics') badges.push('AZLyrics');
        if (entry.source === 'neural') badges.push('Нейро-SL');
        badges.push(parsed.lines.length + ' строк');
        setBadges(badges);
        addAction('edit', 'Изменить', 'primary');
        addAction('neural-align', 'SL по аудио', 'ghost');
        addAction('find-lyrics', 'Найти текст', 'ghost');
        addAction('find-azlyrics', 'Найти на AZLyrics', 'ghost');
        addAction('recognize', 'Распознать заново', 'ghost');
        if (spInfo.present && ownSettings.showInSpLyrics) addAction('open-sp', 'Открыть в SP Lyrics', 'ghost');
        addAutoSlAction();
        addAction('delete', 'Удалить', 'danger');
        addAction('diagnostics', 'Диагностика', 'ghost');
        addAction('instruction', 'Инструкция', 'ghost');
        addAction('close', 'Закрыть', 'ghost');
        updateAutoSlToggle();
        updateTimeLine();
        setTimeout(function () { updateActiveLine(getProgressSec(), true); }, 0);
    }

    function renderEmpty(title, text) {
        if (!overlay) return;
        var els = overlay.els;
        els.empty.innerHTML = '';
        var card = document.createElement('div');
        card.className = 'empty-card';
        var h = document.createElement('h3');
        h.className = 'empty-title';
        h.textContent = title;
        var p = document.createElement('p');
        p.className = 'empty-text';
        p.textContent = text;
        var actions = document.createElement('div');
        actions.className = 'empty-actions';
        card.appendChild(h);
        card.appendChild(p);
        card.appendChild(actions);
        els.empty.appendChild(card);
    }

    function addEmptyAction(container, action, label, kind) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn ' + (kind || 'ghost');
        btn.textContent = label;
        btn.setAttribute('data-pcl-action', action);
        container.appendChild(btn);
    }

    function buildLyrics(pane, parsed, wordLines, options) {
        var opts = options || {};
        pane.innerHTML = '';
        var entries = [];
        var frag = document.createDocumentFragment();
        for (var i = 0; i < parsed.lines.length; i++) {
            var line = parsed.lines[i];
            var useButton = parsed.synced && opts.button === true;
            var el = document.createElement(useButton ? 'button' : 'div');
            if (useButton) el.type = 'button';
            el.className = 'line' + (parsed.synced ? '' : ' static') + (opts.preview ? ' preview-line' : '');
            var wordSpans = [];
            if (parsed.synced) {
                var words = wordsForLine(line, wordLines, i);
                if (words.length) {
                    for (var j = 0; j < words.length; j++) {
                        var w = words[j];
                        if (j > 0 && w.part !== true) el.appendChild(document.createTextNode(' '));
                        var span = document.createElement('span');
                        span.className = 'word' + (w.part === true ? ' part' : '');
                        span.textContent = w.text;
                        span.setAttribute('data-start', String(w.start));
                        span.setAttribute('data-end', String(w.end));
                        el.appendChild(span);
                        wordSpans.push({ span: span, start: Number(w.start) || 0, end: Number(w.end) || 0 });
                    }
                } else {
                    el.textContent = line.text;
                }
                el.setAttribute('data-time', String(line.time));
                el.setAttribute('data-line-index', String(i));
                el.title = fmtClock(line.time);
            } else {
                el.textContent = line.text;
            }
            if (opts.preview) el.setAttribute('data-preview-line', String(i));
            entries.push({ el: el, words: wordSpans, time: Number(line.time) || 0, index: i });
            frag.appendChild(el);
        }
        pane.appendChild(frag);
        return entries;
    }

    function renderLyrics(parsed, wordLines) {
        if (!overlay) return;
        var pane = overlay.els.lyrics;
        overlay.els.lineEntries = buildLyrics(pane, parsed, wordLines, { button: true });
        overlay.els.lineEls = overlay.els.lineEntries.map(function (e) { return e.el; });
    }

    function applyActiveWords(entries, idx, sec) {
        for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            var active = i === idx;
            if (entry.el.classList.contains('active') !== active) entry.el.classList.toggle('active', active);
            var words = entry.words;
            if (!words.length) continue;
            if (!active) {
                if (entry.wordsTouched) {
                    for (var j = 0; j < words.length; j++) words[j].span.classList.remove('active', 'done');
                    entry.wordsTouched = false;
                }
                continue;
            }
            entry.wordsTouched = true;
            for (var k = 0; k < words.length; k++) {
                var w = words[k];
                var isActive = sec >= w.start - 0.03 && (!w.end || sec < w.end);
                var isDone = sec >= w.start - 0.03 && !isActive;
                w.span.classList.toggle('active', isActive);
                w.span.classList.toggle('done', isDone);
            }
        }
    }

    function findActiveIndex(entries, sec) {
        var idx = -1;
        var best = -Infinity;
        for (var i = 0; i < entries.length; i++) {
            var t = entries[i].time;
            if (t <= sec + 0.05 && t >= best) {
                best = t;
                idx = i;
            }
        }
        return idx;
    }

    function updateActiveLine(sec, force) {
        if (!overlay || !overlay.els.lineEntries || !overlay.els.lineEntries.length) return;
        var entries = overlay.els.lineEntries;
        var idx = findActiveIndex(entries, sec);
        applyActiveWords(entries, idx, sec);
        if (!force && idx === lastActiveLine) return;
        lastActiveLine = idx;
        if (idx >= 0 && Date.now() > autoScrollLockUntil) {
            var el = entries[idx].el;
            var pane = overlay.els.lyrics;
            try {
                var top = el.offsetTop - pane.clientHeight / 2 + el.clientHeight / 2;
                pane.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
            } catch (e) {
                try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e2) {}
            }
        }
    }

    function updatePreviewActive(sec, force) {
        if (!overlay || !overlay.els.previewEntries || !overlay.els.previewEntries.length) return;
        var entries = overlay.els.previewEntries;
        var idx = findActiveIndex(entries, sec);
        applyActiveWords(entries, idx, sec);
        if (!force && idx === lastPreviewActive) return;
        lastPreviewActive = idx;
    }

    function tick() {
        ticker = 0;
        if (!overlayOpen) return;
        updateTimeLine();
        updateTransport();
        var sec = getProgressSec();
        if (mode === 'view') updateActiveLine(sec, false);
        else if (mode === 'edit') updatePreviewActive(sec, false);
        ticker = requestAnimationFrame(tick);
    }

    function startTicker() {
        if (ticker) return;
        ticker = requestAnimationFrame(tick);
    }

    function stopTicker() {
        if (ticker) cancelAnimationFrame(ticker);
        ticker = 0;
    }

    // ------------------------------------------------------------------
    // Редактор
    // ------------------------------------------------------------------

    function startEdit() {
        if (!overlay || !currentTrack) return;
        var id = currentTrackId;
        if (!id) return;
        var entry = getEntry(id);
        editTrack = currentTrack;
        editTrackId = id;
        editSource = entry ? (entry.source || 'manual') : 'manual';
        editWordLines = entry && entry.wordLines ? cloneWordLines(entry.wordLines) : null;
        editLetterLines = entry && entry.letterLines ? cloneLetterLines(entry.letterLines) : null;
        editDirty = false;
        syncMode = false;
        lastPreviewActive = -1;
        mode = 'edit';
        var els = overlay.els;
        els.view.hidden = true;
        els.edit.hidden = false;
        els.editor.value = entry ? entry.lrc : '';
        els.editor.readOnly = false;
        els.status.hidden = true;
        els['edit-note'].hidden = true;
        updateSyncToggle();
        updateAutoSlToggle();
        resetActions();
        els['edit-actions'].innerHTML = '';
        var save = document.createElement('button');
        save.type = 'button';
        save.className = 'btn primary';
        save.textContent = 'Сохранить';
        save.setAttribute('data-pcl-action', 'save');
        var cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn ghost';
        cancel.textContent = 'Отмена';
        cancel.setAttribute('data-pcl-action', 'cancel');
        els['edit-actions'].appendChild(save);
        els['edit-actions'].appendChild(cancel);
        if (entry) {
            var del = document.createElement('button');
            del.type = 'button';
            del.className = 'btn danger';
            del.textContent = 'Удалить';
            del.setAttribute('data-pcl-action', 'delete');
            els['edit-actions'].appendChild(del);
        }
        var spacer = document.createElement('span');
        spacer.className = 'spacer';
        els['edit-actions'].appendChild(spacer);
        fillTrack(editTrack);
        renderPreview();
        updateTransport();
        setTimeout(function () {
            try {
                if (typeof els.editor.focus === 'function') {
                    try { els.editor.focus({ preventScroll: true }); }
                    catch (e) { els.editor.focus(); }
                }
                els.editor.setSelectionRange(els.editor.value.length, els.editor.value.length);
            } catch (e) {}
        }, 0);
    }

    function updateSyncToggle() {
        if (!overlay) return;
        var btn = overlay.els['sync-toggle'];
        if (!btn) return;
        btn.textContent = 'Разметка по клику: ' + (syncMode ? 'вкл' : 'выкл');
        btn.className = 'btn ' + (syncMode ? 'primary' : 'ghost');
    }

    function addAutoSlAction() {
        var btn = addAction('toggle-auto-sl', '', 'ghost');
        if (btn) btn.setAttribute('data-role', 'auto-sl-toggle');
        return btn;
    }

    function updateAutoSlToggle() {
        if (!overlay || !overlay.shadow) return;
        var on = autoSlEffective();
        var buttons = overlay.shadow.querySelectorAll('[data-role="auto-sl-toggle"]');
        for (var i = 0; i < buttons.length; i++) {
            buttons[i].textContent = 'Авто-SL: ' + (on ? 'вкл' : 'выкл');
            buttons[i].className = 'btn ' + (on ? 'primary' : 'ghost');
            buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
            buttons[i].title = 'Автоматически делать SL по аудио для новых треков, у которых нет текста';
        }
    }

    function toggleAutoSl() {
        var next = !autoSlEffective();
        store.ui = store.ui && typeof store.ui === 'object' && !Array.isArray(store.ui) ? store.ui : {};
        store.ui.autoNeuralSl = next;
        autoSlOnLast = next;
        saveStore();
        updateAutoSlToggle();
        if (next) {
            autoNeuralTried = {};
            scheduleAutoNeuralSl(currentTrackId);
        }
        if (overlay) setStatus('Авто-SL ' + (next ? 'включён: для новых треков без текста аддон сам найдёт текст и разметит его по аудио.' : 'выключен.'), 0, false);
    }

    function schedulePreview() {
        if (previewTimer) clearTimeout(previewTimer);
        previewTimer = setTimeout(function () {
            previewTimer = 0;
            renderPreview();
        }, 220);
    }

    function renderPreview() {
        if (!overlay || mode !== 'edit') return;
        var els = overlay.els;
        if (!els.preview) return;
        var parsed = parseLrc(els.editor.value);
        previewParsed = parsed;
        els.previewEntries = buildLyrics(els.preview, parsed, editWordLines, { preview: true });
        lastPreviewActive = -1;
        var badge = '';
        if (!parsed.lines.length) badge = 'пусто';
        else if (parsed.synced) badge = 'по словам · ' + parsed.lines.length + ' строк';
        else badge = parsed.lines.length + ' строк · без таймингов';
        if (els['preview-badge']) els['preview-badge'].textContent = badge;
        updatePreviewActive(getProgressSec(), true);
    }

    function syncPreviewScroll(index) {
        if (!overlay || !overlay.els.previewEntries || !overlay.els.previewEntries[index]) return;
        var entry = overlay.els.previewEntries[index];
        var pane = overlay.els.preview;
        try {
            var top = entry.el.offsetTop - pane.clientHeight / 2 + entry.el.clientHeight / 2;
            pane.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        } catch (e) {}
    }

    function focusEditorLine(index) {
        if (!overlay || !overlay.els.editor) return;
        var editor = overlay.els.editor;
        var parsed = parseLrc(editor.value);
        var line = parsed.lines[index];
        if (!line) return;
        var needle = String(line.text || '').replace(/\s+/g, ' ').trim();
        if (!needle) return;
        var lines = editor.value.split('\n');
        var offset = 0;
        for (var i = 0; i < lines.length; i++) {
            var stripped = lines[i].replace(/\[[^\]]*\]/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            if (stripped === needle) {
                editor.selectionStart = editor.selectionEnd = offset;
                try { editor.focus(); } catch (e) {}
                return;
            }
            offset += lines[i].length + 1;
        }
    }

    function handlePreviewLineClick(line, wordEl) {
        var index = Number(line.getAttribute('data-preview-line'));
        if (!isFinite(index)) return;
        if (syncMode) {
            setPreviewLineTime(index);
            focusEditorLine(index);
            return;
        }
        var time = wordEl ? Number(wordEl.getAttribute('data-start')) : Number(line.getAttribute('data-time'));
        if (isFinite(time)) {
            seek(Math.max(0, time - 0.15));
            setStatus('Перемотка: ' + fmtClock(time), 0.15, false);
        }
        focusEditorLine(index);
    }

    function setPreviewLineTime(index) {
        if (!overlay) return;
        var parsed = parseLrc(overlay.els.editor.value);
        if (!parsed.synced) {
            setStatus('Сначала нажми «Сделать LRC» — потом расставляй время кликами.', 0, false);
            return;
        }
        if (!parsed.lines[index]) return;
        var lines = parsed.lines.slice();
        var sec = Math.round(Math.max(0, getProgressSec()) * 100) / 100;
        var oldTime = Number(lines[index].time) || 0;
        lines[index].time = sec;
        if (editWordLines && wordLinesMatch(parsed, editWordLines)) {
            var wordLine = editWordLines[index];
            if (wordLine) {
                var delta = sec - oldTime;
                wordLine.time = sec;
                wordLine.words = wordLine.words.map(function (w) {
                    return { text: w.text, start: w.start + delta, end: w.end + delta, part: w.part };
                });
            }
        } else {
            editWordLines = wordLinesFromParsed(parsed);
        }
        var text = toLrc({ synced: true, lines: lines, meta: parsed.meta }, { preserveOrder: true });
        overlay.els.editor.value = text;
        editDirty = true;
        renderPreview();
        syncPreviewScroll(index);
        setStatus('Строка ' + (index + 1) + ': ' + fmtLrcTime(sec), 0.1, false);
    }

    function makeLrc() {
        if (!overlay) return;
        var parsed = parseLrc(overlay.els.editor.value);
        if (!parsed.lines.length) {
            setStatus('Нет строк для разметки.', 0, true);
            return;
        }
        if (parsed.synced) {
            setStatus('Тайминги уже есть. Кликай по строкам в предпросмотре с включённой разметкой.', 0.1, false);
            return;
        }
        var duration = getDurationSec();
        if (!(duration > 0)) duration = Math.max(60, parsed.lines.length * 4);
        var step = (duration * 0.88) / parsed.lines.length;
        var lines = parsed.lines.map(function (l, i) {
            var t = Math.round(i * step * 100) / 100;
            return { time: t, endTime: t + step, text: l.text };
        });
        var meta = baseMeta(editTrack, 'Свои тексты');
        overlay.els.editor.value = toLrc({ synced: true, lines: lines, meta: meta }, { preserveOrder: true });
        editWordLines = null;
        editDirty = true;
        renderPreview();
        setStatus('Тайминги расставлены примерно. Включи «Разметка по клику» и поправь строки под музыку.', 0.1, false);
    }

    function setStatus(text, progress, isError) {
        if (!overlay) return;
        var els = overlay.els;
        els.status.hidden = false;
        els.status.classList.toggle('error', Boolean(isError));
        els['status-text'].textContent = text || '';
        var p = clamp(Number(progress) || 0, 0, 1);
        els['status-bar'].style.width = Math.round(p * 100) + '%';
        els['cancel-busy'].hidden = !busy;
        if (els['status-spinner']) els['status-spinner'].hidden = !busy || Boolean(isError);
    }

    function fmtElapsed(sec) {
        var total = Math.max(0, Math.round(Number(sec) || 0));
        if (total < 60) return total + ' с';
        var m = Math.floor(total / 60);
        var s = total % 60;
        return m + ':' + (s < 10 ? '0' : '') + s;
    }

    function updateBusyClock() {
        if (!overlay || !busy) return;
        var el = overlay.els['status-elapsed'];
        if (!el) return;
        el.hidden = false;
        el.textContent = fmtElapsed((Date.now() - busySince) / 1000);
    }

    function setBusy(value) {
        busy = Boolean(value);
        if (busy) {
            busySince = Date.now();
            if (!busyTimer) busyTimer = setInterval(updateBusyClock, 1000);
            updateBusyClock();
        } else {
            busySince = 0;
            if (busyTimer) {
                clearInterval(busyTimer);
                busyTimer = 0;
            }
        }
        if (!overlay) return;
        var els = overlay.els;
        if (els['status-elapsed']) els['status-elapsed'].hidden = !busy;
        if (els['cancel-busy']) els['cancel-busy'].hidden = !busy;
        if (els['status-spinner']) els['status-spinner'].hidden = !busy;
        if (els.editor) els.editor.readOnly = busy;
        var buttons = els.edit.querySelectorAll('button[data-pcl-action]');
        for (var i = 0; i < buttons.length; i++) {
            var action = buttons[i].getAttribute('data-pcl-action');
            if (action === 'cancel-busy') continue;
            buttons[i].disabled = busy;
        }
    }

    function saveEdit() {
        if (!overlay || busy || mode !== 'edit') return;
        var text = normalizeLrcText(overlay.els.editor.value);
        var id = editTrackId;
        var track = editTrack;
        if (!id) return;
        if (!text) {
            if (!window.confirm('Удалить сохранённый текст для этого трека?')) return;
            deleteSaved(id);
            editDirty = false;
            if (id === currentTrackId) {
                renderView();
                showToast('Текст удалён.');
            } else {
                closeOverlay(true);
                notify('Текст удалён для «' + fullTitleOf(track) + '».', 'info');
            }
            return;
        }
        var parsed = parseLrc(text);
        if (!parsed.lines.length) {
            setStatus('В тексте нет ни одной строки.', 0, true);
            return;
        }
        var keptWords = mergeWordLines(parsed, editWordLines);
        if (!putEntry(id, {
            lrc: text,
            wordLines: keptWords,
            letterLines: editLetterLines || null,
            title: fullTitleOf(track),
            artists: artistsOf(track),
            album: albumOf(track),
            durationMs: durationMsOf(track),
            source: editSource || 'manual',
            updatedAt: Date.now()
        })) return;
        seedSpLyrics(id, parsed, keptWords, editLetterLines);
        editDirty = false;
        updateNativeSlot();
        updateFallbackButton();
        markNativeButton();
        if (id === currentTrackId) {
            renderView();
            showToast('Текст сохранён.');
        } else {
            closeOverlay(true);
            notify('Текст сохранён для «' + fullTitleOf(track) + '».', 'info');
        }
    }

    function cancelEdit() {
        if (busy) return;
        if (editDirty && !window.confirm('Закрыть редактор без сохранения?')) return;
        if (editTrackId === currentTrackId) renderView();
        else closeOverlay(true);
    }

    function deleteSaved(id) {
        if (!id) return false;
        deleteEntry(id);
        removeSpLyrics(id);
        updateNativeSlot();
        updateFallbackButton();
        markNativeButton();
        return true;
    }

    function confirmDelete() {
        var id = mode === 'edit' ? editTrackId : currentTrackId;
        var title = mode === 'edit' ? fullTitleOf(editTrack) : fullTitleOf(currentTrack);
        if (!id) return;
        if (!window.confirm('Удалить свой текст' + (title ? ' для «' + title + '»' : '') + '?')) return;
        deleteSaved(id);
        editDirty = false;
        if (id === currentTrackId) {
            renderView();
            showToast('Текст удалён.');
        } else {
            closeOverlay(true);
            notify('Текст удалён для «' + title + '».', 'info');
        }
    }

    function insertCurrentTime() {
        if (!overlay) return;
        var editor = overlay.els.editor;
        if (!editor) return;
        var tag = '[' + fmtLrcTime(getProgressSec()) + ']';
        var value = editor.value;
        var pos = editor.selectionStart || 0;
        var lineStart = value.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
        var lineEnd = value.indexOf('\n', pos);
        if (lineEnd < 0) lineEnd = value.length;
        var line = value.slice(lineStart, lineEnd);
        var m = LRC_TAG_RE.exec(line.trimStart());
        if (m) {
            var offset = line.length - line.trimStart().length;
            var newLine = line.slice(0, offset) + tag + line.slice(offset + m[0].length).replace(/^\s*/, ' ');
            editor.value = value.slice(0, lineStart) + newLine + value.slice(lineEnd);
            editor.selectionStart = editor.selectionEnd = lineStart + newLine.length;
        } else {
            editor.value = value.slice(0, lineStart) + tag + ' ' + value.slice(lineStart);
            editor.selectionStart = editor.selectionEnd = lineStart + tag.length + 1;
        }
        editDirty = true;
        schedulePreview();
        try { editor.focus({ preventScroll: true }); } catch (e) { try { editor.focus(); } catch (e2) {} }
    }

    function importLrcFile() {
        var input = document.createElement('input');
        input.type = 'file';
        input.accept = '.lrc,.txt,text/plain';
        input.style.display = 'none';
        input.addEventListener('change', function () {
            var file = input.files && input.files[0];
            if (!file) return;
            file.text().then(function (text) {
                if (!overlay) return;
                overlay.els.editor.value = normalizeLrcText(text);
                editWordLines = null;
                editDirty = true;
                editSource = 'manual';
                renderPreview();
                setStatus('Файл загружен: ' + file.name, 0.2, false);
            }).catch(function (e) {
                setStatus('Не удалось прочитать файл: ' + e.message, 1, true);
            }).finally(function () {
                if (input.parentNode) input.parentNode.removeChild(input);
            });
        });
        (document.body || document.documentElement).appendChild(input);
        input.click();
    }

    function exportLrc() {
        var text = '';
        var title = '';
        var artists = '';
        if (mode === 'edit' && overlay) {
            text = normalizeLrcText(overlay.els.editor.value);
            title = fullTitleOf(editTrack);
            artists = artistsOf(editTrack);
        } else if (currentTrackId && getEntry(currentTrackId)) {
            text = getEntry(currentTrackId).lrc;
            title = fullTitleOf(currentTrack);
            artists = artistsOf(currentTrack);
        }
        if (!text) {
            showToast('Нечего экспортировать.');
            return;
        }
        var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = safeFileName((title || 'text') + (artists ? ' - ' + artists : '')) + '.lrc';
        a.style.display = 'none';
        (document.body || document.documentElement).appendChild(a);
        a.click();
        setTimeout(function () {
            if (a.parentNode) a.parentNode.removeChild(a);
            URL.revokeObjectURL(url);
        }, 1000);
        showToast('Файл LRC сохранён.');
    }

    function pasteFromClipboard() {
        if (!overlay) return;
        if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
            setStatus('Буфер обмена недоступен. Вставьте текст через Ctrl+V.', 0, true);
            return;
        }
        navigator.clipboard.readText().then(function (text) {
            if (!overlay) return;
            overlay.els.editor.value = normalizeLrcText(text);
            editWordLines = null;
            editDirty = true;
            editSource = 'manual';
            renderPreview();
            setStatus('Текст вставлен из буфера.', 0.2, false);
        }).catch(function () {
            setStatus('Не удалось прочитать буфер. Вставьте текст через Ctrl+V.', 0, true);
        });
    }

    // ------------------------------------------------------------------
    // Проверка DeepSeek и поиск готового текста на LRCLIB
    // ------------------------------------------------------------------

    function deepseekCheckText() {
        if (!overlay || busy) return;
        if (!ownSettings.deepseekApiKey) {
            setStatus('Не указан ключ DeepSeek. Настройки PulseSync → Аддоны → Свои тексты → DeepSeek.', 0, true);
            return;
        }
        var parsed = parseLrc(overlay.els.editor.value);
        if (!parsed.lines.length) {
            setStatus('Нет текста для проверки.', 0, true);
            return;
        }
        var text = parsed.lines.map(function (l) { return l.text; }).join('\n');
        var ctl = new AbortController();
        abortCtl = ctl;
        setBusy(true);
        setStatus('Проверяю текст через DeepSeek…', 0.25);
        deepseekCorrect(text, editTrack || currentTrack, ctl.signal).then(function (corrected) {
            if (!overlay) return;
            var next = null;
            if (parsed.synced) {
                next = buildCorrectedResult(parsed, editWordLines, corrected, {
                    pauseSec: ownSettings.linePause,
                    maxChars: ownSettings.maxLineChars,
                    by: 'DeepSeek'
                });
                if (!next) {
                    setStatus('DeepSeek вернул текст, но слова не сопоставились. Текст не изменён.', 0, true);
                    return;
                }
                overlay.els.editor.value = next.lrc;
                editWordLines = next.wordLines;
            } else {
                var lines = splitStaticText(corrected, ownSettings.maxLineChars).map(tidyLine).filter(Boolean);
                if (!lines.length) {
                    setStatus('DeepSeek вернул пустой текст. Текст не изменён.', 0, true);
                    return;
                }
                overlay.els.editor.value = lines.join('\n') + '\n';
                editWordLines = null;
            }
            editDirty = true;
            editSource = 'deepseek';
            renderPreview();
            setStatus('DeepSeek проверил текст. Проверьте и сохраните.', 1, false);
        }).catch(function (error) {
            if (error && error.name === 'AbortError') {
                setStatus('Отменено.', 0, false);
            } else {
                warn('DeepSeek: проверка текста не удалась', error);
                setStatus(readableDeepseekError(error), 1, true);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    function normalizeSearchTitle(value) {
        return String(value || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
    }

    function scoreLrclibResult(item, track) {
        if (!item || item.instrumental) return -1;
        var synced = typeof item.syncedLyrics === 'string' && item.syncedLyrics.trim();
        var plain = typeof item.plainLyrics === 'string' && item.plainLyrics.trim();
        if (!synced && !plain) return -1;
        var title = normalizeSearchTitle(titleOf(track));
        var itemTitle = normalizeSearchTitle(item.trackName);
        if (!title || !itemTitle) return -1;
        var score = 0;
        if (itemTitle === title) score += 8;
        else if (itemTitle.indexOf(title) >= 0 || title.indexOf(itemTitle) >= 0) score += 4;
        else return -1;
        var artist = normalizeSearchTitle(artistsOf(track));
        var itemArtist = normalizeSearchTitle(item.artistName);
        if (artist && itemArtist && (itemArtist.indexOf(artist) >= 0 || artist.indexOf(itemArtist) >= 0)) score += 4;
        var dur = durationMsOf(track) / 1000;
        var itemDur = Number(item.duration);
        if (dur > 0 && itemDur > 0) {
            var diff = Math.abs(dur - itemDur);
            if (diff <= 3) score += 5;
            else if (diff <= 10) score += 2;
            else if (diff > 30) score -= 4;
        }
        if (synced) score += 4;
        return score;
    }

    function pickLrclibResult(list, track) {
        var items = Array.isArray(list) ? list : [];
        var best = null;
        var bestScore = 0;
        for (var i = 0; i < items.length; i++) {
            var score = scoreLrclibResult(items[i], track);
            if (score > bestScore) {
                bestScore = score;
                best = items[i];
            }
        }
        return best && bestScore >= 8 ? { item: best, score: bestScore } : null;
    }

    function lrclibSearch(track, withArtist, signal) {
        var params = new URLSearchParams();
        params.set('track_name', titleOf(track));
        if (withArtist) {
            var artists = artistsOf(track);
            if (artists) params.set('artist_name', artists);
        }
        return fetch('https://lrclib.net/api/search?' + params.toString(), {
            signal: signal,
            headers: { 'Accept': 'application/json' }
        }).then(function (response) {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.json();
        });
    }

    function fetchTextWithTimeout(url, signal, timeoutMs) {
        var ctl = new AbortController();
        var onAbort = function () { try { ctl.abort(); } catch (e) {} };
        if (signal) {
            if (signal.aborted) return Promise.reject(abortError());
            signal.addEventListener('abort', onAbort, { once: true });
        }
        var timedOut = false;
        var timer = setTimeout(function () {
            timedOut = true;
            try { ctl.abort(); } catch (e) {}
        }, timeoutMs || 20000);
        return fetch(url, {
            signal: ctl.signal,
            credentials: 'omit',
            headers: { 'Accept': 'text/html,application/xhtml+xml' }
        }).then(function (response) {
            if (!response.ok) {
                var err = new Error('HTTP ' + response.status);
                err.status = response.status;
                throw err;
            }
            return response.text();
        }).catch(function (error) {
            if (timedOut && error && error.name === 'AbortError') {
                var timeout = new Error('Таймаут запроса');
                timeout.name = 'TimeoutError';
                throw timeout;
            }
            throw error;
        }).finally(function () {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        });
    }

    function decodeHtmlEntities(text) {
        return String(text === undefined || text === null ? '' : text)
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
            .replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(Number(n) || 0); })
            .replace(/&#x([0-9a-f]+);/gi, function (m, n) { return String.fromCharCode(parseInt(n, 16) || 0); });
    }

    function transliterate(text) {
        var map = {
            'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e',
            'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm',
            'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u',
            'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch',
            'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya',
            'і': 'i', 'ї': 'i', 'є': 'e', 'ґ': 'g', 'ў': 'u',
            'ђ': 'dj', 'ј': 'j', 'љ': 'lj', 'њ': 'nj', 'ћ': 'c', 'џ': 'dz'
        };
        var s = String(text === undefined || text === null ? '' : text).toLowerCase();
        var out = '';
        for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i);
            out += Object.prototype.hasOwnProperty.call(map, ch) ? map[ch] : ch;
        }
        return out;
    }

    function azSlug(name) {
        var s = transliterate(name);
        try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
        s = s.toLowerCase().replace(/\s+/g, ' ').trim();
        s = s.replace(/^the\s+/, '');
        return s.replace(/[^a-z0-9]+/g, '');
    }

    function azArtistCandidates(track) {
        var artists = artistsOf(track);
        if (!artists) return [];
        var names = [artists];
        var parts = artists.split(/\s*(?:,|;|&|\bfeat\.?\b|\bft\.?\b|\bvs\.?\b)\s*/i);
        for (var i = 0; i < parts.length && i < 3; i++) {
            var part = String(parts[i] || '').trim();
            if (part && names.indexOf(part) < 0) names.push(part);
        }
        var out = [];
        var seen = {};
        for (var n = 0; n < names.length; n++) {
            var variants = [names[n]];
            if (/^the\s+/i.test(names[n])) variants.push(names[n].replace(/^the\s+/i, ''));
            for (var v = 0; v < variants.length; v++) {
                var slugs = [azSlug(variants[v]), azSlug(variants[v].replace(/&/g, ' and '))];
                for (var k = 0; k < slugs.length; k++) {
                    var slug = slugs[k];
                    if (!slug || seen[slug]) continue;
                    seen[slug] = true;
                    var letter = slug.charAt(0);
                    out.push({ slug: slug, letter: /[a-z]/.test(letter) ? letter : '19' });
                    if (out.length >= 3) return out;
                }
            }
        }
        return out;
    }

    function fetchAzPage(url, signal) {
        return fetchTextWithTimeout(url, signal, 20000).then(function (html) {
            var head = String(html || '').slice(0, 12000);
            if (/Just a moment\.\.\.|Attention Required|cf-browser-verification|cf-chl-|challenge-platform|_cf_chl_opt|cf-challenge|request for access|unusual activity from your IP|regain access to AZLyrics|check the box below|Enable JavaScript and cookies/i.test(head)) {
                var err = new Error('AZLyrics закрыт проверкой Cloudflare');
                err.azBlocked = true;
                throw err;
            }
            return html;
        });
    }

    function parseAzArtistLinks(html, slug) {
        var links = [];
        var re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        var m;
        while ((m = re.exec(html))) {
            var href = decodeHtmlEntities(m[1]);
            if (href.indexOf('/lyrics/') < 0) continue;
            var url = href;
            if (/^\/\//.test(url)) url = 'https:' + url;
            else if (/^\//.test(url)) url = 'https://www.azlyrics.com' + url;
            else if (!/^https?:\/\//i.test(url)) url = 'https://www.azlyrics.com/' + url.replace(/^\.?\//, '');
            var host = '';
            try { host = new URL(url).hostname; } catch (e) { continue; }
            if (!/^([a-z0-9-]+\.)?azlyrics\.com$/i.test(host)) continue;
            var pathMatch = /\/lyrics\/([^\/]+)\//i.exec(url);
            if (slug && pathMatch && pathMatch[1].toLowerCase() !== slug) continue;
            var text = decodeHtmlEntities(String(m[2]).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
            if (!text) continue;
            links.push({ url: url, text: text });
        }
        return links;
    }

    function azTitleKey(text) {
        return String(text || '').toLowerCase().replace(/ё/g, 'е')
            .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
            .replace(/[^a-zа-я0-9]+/g, ' ')
            .replace(/\s+/g, ' ').trim();
    }

    function matchAzSong(links, track) {
        var targets = [azTitleKey(titleOf(track)), azTitleKey(fullTitleOf(track))];
        var best = null;
        var bestScore = 0;
        for (var i = 0; i < links.length; i++) {
            var key = azTitleKey(links[i].text);
            if (!key) continue;
            var score = 0;
            for (var t = 0; t < targets.length; t++) {
                var target = targets[t];
                if (!target) continue;
                if (key === target) score = Math.max(score, 100);
                else if (key.indexOf(target) >= 0 || target.indexOf(key) >= 0) score = Math.max(score, 70);
                else {
                    var tokens = target.split(' ');
                    var all = tokens.length > 0;
                    for (var k = 0; k < tokens.length; k++) {
                        if (tokens[k].length > 1 && key.indexOf(tokens[k]) < 0) { all = false; break; }
                    }
                    if (all) score = Math.max(score, 50);
                }
            }
            if (score > bestScore) {
                bestScore = score;
                best = links[i];
            }
        }
        return bestScore >= 50 ? best : null;
    }

    function parseAzLyricsHtml(html) {
        var s = String(html || '');
        var marker = s.indexOf('class="lyricsh"');
        if (marker < 0) return '';
        var bodyStart = s.indexOf('<div>', marker);
        if (bodyStart < 0) return '';
        var bodyEnd = s.indexOf('</div>', bodyStart + 5);
        if (bodyEnd < 0) return '';
        var body = s.slice(bodyStart + 5, bodyEnd);
        body = body.replace(/<!--[\s\S]*?-->/g, '');
        body = body.replace(/<br\s*\/?>/gi, '\n');
        body = body.replace(/<[^>]+>/g, '');
        body = decodeHtmlEntities(body);
        body = body.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n');
        var lines = body.split('\n').map(function (line) {
            return line.replace(/[ \t]+/g, ' ').replace(/\s+$/, '');
        });
        return lines.join('\n').trim();
    }

    function azlyricsLookup(track, signal) {
        var candidates = azArtistCandidates(track);
        if (!candidates.length) return Promise.resolve(null);
        var index = 0;
        function useLinks(links) {
            var match = matchAzSong(links, track);
            if (!match) return tryNext();
            setStatus('Загружаю текст с AZLyrics…', 0.5);
            return fetchAzPage(match.url, signal).then(function (songHtml) {
                var text = parseAzLyricsHtml(songHtml);
                if (!text || text.length < 20) return tryNext();
                return { text: text, url: match.url, title: match.text };
            });
        }
        function tryNext() {
            if (signal && signal.aborted) return Promise.reject(abortError());
            if (index >= candidates.length) return Promise.resolve(null);
            var candidate = candidates[index++];
            var cached = azArtistCache[candidate.slug];
            if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
                setStatus('Ищу текст на AZLyrics…', 0.35);
                return useLinks(cached.links);
            }
            var artistUrl = 'https://www.azlyrics.com/' + candidate.letter + '/' + candidate.slug + '.html';
            setStatus('Ищу текст на AZLyrics…', 0.35);
            return fetchAzPage(artistUrl, signal).then(function (html) {
                var links = parseAzArtistLinks(html, candidate.slug);
                azArtistCache[candidate.slug] = { at: Date.now(), links: links };
                return useLinks(links);
            }).catch(function (error) {
                if (error && error.name === 'AbortError') throw error;
                if (error && error.azBlocked) {
                    azBlockedUntil = Date.now() + 30 * 60 * 1000;
                    throw error;
                }
                if (error && error.status === 404) return tryNext();
                if (error && error.status === 403) {
                    azBlockedUntil = Date.now() + 30 * 60 * 1000;
                    throw error;
                }
                warn('AZLyrics: не удалось загрузить', error);
                throw error;
            });
        }
        return tryNext();
    }

    function lrclibFind(track, signal) {
        setStatus('Ищу готовый текст на LRCLIB…', 0.15);
        return lrclibSearch(track, true, signal).then(function (list) {
            var found = pickLrclibResult(list, track);
            if (found) return found;
            setStatus('Ищу текст без исполнителя…', 0.25);
            return lrclibSearch(track, false, signal).then(function (list2) {
                return pickLrclibResult(list2, track);
            });
        });
    }

    function azCanLookup() {
        if (azBlockedUntil && Date.now() < azBlockedUntil) return false;
        if (Date.now() - azLastLookupAt < 60000) return false;
        return true;
    }

    function azCooldownMessage() {
        if (azBlockedUntil && Date.now() < azBlockedUntil) {
            var mins = Math.max(1, Math.ceil((azBlockedUntil - Date.now()) / 60000));
            return 'AZLyrics временно не отвечает после проверки доступа. Подожди примерно ' + mins + ' мин.';
        }
        var left = Math.max(1, Math.ceil((60000 - (Date.now() - azLastLookupAt)) / 1000));
        return 'AZLyrics: не чаще одного запроса в минуту. Подожди ' + left + ' с.';
    }

    function loadAzResult(az) {
        if (!overlay) return;
        overlay.els.editor.value = normalizeLrcText(az.text);
        editWordLines = null;
        editLetterLines = null;
        editSource = 'azlyrics';
        editDirty = true;
        renderPreview();
        setStatus('Найден текст на AZLyrics: ' + az.title + '. Без таймингов. Нажми «Таймкоды Deepgram» или разметь вручную, потом сохрани.', 0.2, false);
        showToast('Текст с AZLyrics загружен в редактор.');
    }

    function findAzLyricsOnline() {
        if (busy) return;
        var track = mode === 'edit' ? editTrack : currentTrack;
        if (!track) {
            showToast('Нет трека для поиска.');
            return;
        }
        if (!azCanLookup()) {
            setStatus(azCooldownMessage(), 0.1, false);
            return;
        }
        if (mode !== 'edit') startEdit();
        if (!overlay) return;
        var existing = overlay.els.editor.value.trim();
        if (existing && !window.confirm('Заменить текущий текст найденным на AZLyrics?')) return;
        var ctl = new AbortController();
        abortCtl = ctl;
        azLastLookupAt = Date.now();
        setBusy(true);
        setStatus('Ищу текст на AZLyrics…', 0.25);
        azlyricsLookup(track, ctl.signal).then(function (az) {
            if (!overlay) return;
            if (!az) {
                setStatus('На AZLyrics песня не нашлась.', 0.1, false);
                showToast('На AZLyrics текста нет.');
                return;
            }
            loadAzResult(az);
        }).catch(function (error) {
            if (error && error.name === 'AbortError') {
                setStatus('Поиск отменён.', 0, false);
            } else if (error && error.azBlocked) {
                setStatus('AZLyrics требует капчу. Открой страницу в браузере и вставь текст через «Из буфера».', 0, true);
                showToast('AZLyrics закрыт проверкой доступа.');
            } else {
                setStatus('Не удалось загрузить AZLyrics: ' + (error.message || 'сеть'), 0, true);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    function findLyricsOnline() {
        if (busy) return;
        var track = mode === 'edit' ? editTrack : currentTrack;
        if (!track) {
            showToast('Нет трека для поиска.');
            return;
        }
        if (mode !== 'edit') startEdit();
        if (!overlay) return;
        var existing = overlay.els.editor.value.trim();
        if (existing && !window.confirm('Заменить текущий текст найденным в интернете?')) return;
        var ctl = new AbortController();
        abortCtl = ctl;
        setBusy(true);
        var azError = null;
        var azSkipped = false;
        lrclibFind(track, ctl.signal).catch(function (error) {
            if (error && error.name === 'AbortError') throw error;
            warn('LRCLIB: поиск не удался', error);
            return null;
        }).then(function (found) {
            if (found) return { kind: 'lrclib', data: found };
            if (!ownSettings.azlyricsAuto) {
                azSkipped = true;
                setStatus('На LRCLIB текста нет. Можно нажать «Найти на AZLyrics».', 0.1, false);
                showToast('На LRCLIB текста нет.');
                return null;
            }
            if (!azCanLookup()) {
                azSkipped = true;
                setStatus('На LRCLIB текста нет. ' + azCooldownMessage(), 0.1, false);
                return null;
            }
            azLastLookupAt = Date.now();
            setStatus('На LRCLIB нет, ищу на AZLyrics…', 0.3);
            return azlyricsLookup(track, ctl.signal).then(function (az) {
                return az ? { kind: 'azlyrics', data: az } : null;
            }).catch(function (error) {
                if (error && error.name === 'AbortError') throw error;
                azError = error;
                warn('AZLyrics: поиск не удался', error);
                return null;
            });
        }).then(function (found) {
            if (!overlay) return;
            if (!found) {
                if (azSkipped) return;
                var message = 'Готового текста нет ни на LRCLIB, ни на AZLyrics.';
                if (azError && azError.azBlocked) message = 'AZLyrics требует капчу из-за подозрительной активности. Открой страницу в браузере и вставь текст через «Из буфера».';
                else if (azError) message = 'LRCLIB и AZLyrics не ответили: ' + (azError.message || 'сеть') + '.';
                setStatus(message, 0.1, false);
                showToast('Готового текста не нашлось.');
                return;
            }
            if (found.kind === 'lrclib') {
                var item = found.data.item;
                var syncedText = typeof item.syncedLyrics === 'string' ? item.syncedLyrics.trim() : '';
                var plainText = typeof item.plainLyrics === 'string' ? item.plainLyrics.trim() : '';
                var text = syncedText || plainText;
                if (!text) {
                    setStatus('LRCLIB вернул пустой текст.', 0, true);
                    return;
                }
                var parsed = parseLrc(text);
                overlay.els.editor.value = normalizeLrcText(text);
                editWordLines = parsed.synced ? wordLinesFromParsed(parsed) : null;
                editLetterLines = null;
                editSource = 'lrclib';
                editDirty = true;
                renderPreview();
                var who = (item.artistName || '') + (item.trackName ? ' — ' + item.trackName : '');
                setStatus('Найден текст на LRCLIB: ' + who + '. ' + (parsed.synced ? 'С таймингами.' : 'Без таймингов.') + ' Проверьте и сохраните.', 0.2, false);
                showToast('Текст с LRCLIB загружен в редактор.');
                return;
            }
            loadAzResult(found.data);
        }).catch(function (error) {
            if (error && error.name === 'AbortError') {
                setStatus('Поиск отменён.', 0, false);
            } else {
                warn('Поиск текста не удался', error);
                setStatus('Не удалось найти текст: ' + (error.message || 'сеть'), 0, true);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    function azlyricsFromUrl() {
        if (busy || !overlay) return;
        if (azBlockedUntil && Date.now() < azBlockedUntil) {
            setStatus(azCooldownMessage(), 0.1, false);
            return;
        }
        var raw = window.prompt('Ссылка на страницу AZLyrics (https://www.azlyrics.com/lyrics/…):', '');
        if (!raw) return;
        var url;
        try {
            url = new URL(String(raw).trim());
        } catch (e) {
            setStatus('Неверная ссылка.', 0, true);
            return;
        }
        if (!/^([a-z0-9-]+\.)?azlyrics\.com$/i.test(url.hostname) || url.pathname.indexOf('/lyrics/') !== 0) {
            setStatus('Нужна ссылка на страницу azlyrics.com/lyrics/…', 0, true);
            return;
        }
        url.protocol = 'https:';
        var existing = overlay.els.editor.value.trim();
        if (existing && !window.confirm('Заменить текущий текст текстом с AZLyrics?')) return;
        var ctl = new AbortController();
        abortCtl = ctl;
        azLastLookupAt = Date.now();
        setBusy(true);
        setStatus('Загружаю AZLyrics…', 0.2);
        fetchAzPage(url.href, ctl.signal).then(function (page) {
            var text = parseAzLyricsHtml(page);
            if (!text || text.length < 20) throw new Error('На странице не нашлось текста песни.');
            if (!overlay) return;
            overlay.els.editor.value = normalizeLrcText(text);
            editWordLines = null;
            editSource = 'azlyrics';
            editDirty = true;
            renderPreview();
            setStatus('Текст с AZLyrics загружен. Без таймингов. Нажми «Таймкоды Deepgram» или разметь вручную, потом сохрани.', 0.25, false);
            showToast('Текст с AZLyrics загружен.');
        }).catch(function (error) {
            if (error && error.name === 'AbortError') {
                setStatus('Отменено.', 0, false);
            } else if (error && error.azBlocked) {
                azBlockedUntil = Date.now() + 30 * 60 * 1000;
                setStatus('AZLyrics требует капчу. Откройте страницу в браузере, скопируйте текст и вставьте через «Из буфера».', 0, true);
                if (window.confirm('AZLyrics требует проверку в браузере. Открыть страницу?')) {
                    try { window.open(url.href, '_blank'); } catch (e) {}
                }
            } else {
                warn('AZLyrics: загрузка по ссылке не удалась', error);
                setStatus('Не удалось загрузить AZLyrics: ' + (error.message || 'сеть'), 0, true);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    // ------------------------------------------------------------------
    // Таймкоды для готового текста по Deepgram
    // ------------------------------------------------------------------

    function flattenDeepgramWordLines(wordLines) {
        var out = [];
        if (!wordLines) return out;
        for (var i = 0; i < wordLines.length; i++) {
            var words = wordLines[i] && wordLines[i].words || [];
            for (var j = 0; j < words.length; j++) {
                var w = words[j];
                out.push({
                    text: w.text,
                    norm: normalizeWord(w.text),
                    start: Math.max(0, Number(w.start) || 0),
                    end: Math.max(0, Number(w.end) || 0)
                });
            }
        }
        return out;
    }

    function alignParsedToWordLines(parsed, wordLines, opts) {
        if (!parsed || !parsed.lines || !parsed.lines.length || !wordLines || !wordLines.length) return null;
        var original = flattenDeepgramWordLines(wordLines);
        if (!original.length) return null;
        var lineTokens = [];
        var flat = [];
        for (var i = 0; i < parsed.lines.length; i++) {
            var text = String(parsed.lines[i].text || '').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            var parts = text.match(/\S+/g) || [];
            if (!parts.length) continue;
            var tokens = parts.map(function (part) {
                return { text: part, norm: normalizeWord(part), start: 0, end: 0, lineIndex: i };
            });
            lineTokens.push({ index: i, text: text, tokens: tokens });
            flat = flat.concat(tokens);
        }
        if (!flat.length) return null;
        var timed = timedCorrectedWords(flat, original, 0.2, 'lcs');
        if (!timed) return null;
        var groups = {};
        for (var t = 0; t < timed.length; t++) {
            var token = timed[t];
            if (!groups[token.lineIndex]) groups[token.lineIndex] = [];
            groups[token.lineIndex].push(token);
        }
        var meta = {};
        if (parsed.meta) {
            for (var key in parsed.meta) {
                if (Object.prototype.hasOwnProperty.call(parsed.meta, key)) meta[key] = parsed.meta[key];
            }
        }
        if (opts && opts.by) meta.by = opts.by;
        var lines = [];
        for (var g = 0; g < lineTokens.length; g++) {
            var lt = lineTokens[g];
            var tokensOut = groups[lt.index] || [];
            if (!tokensOut.length) continue;
            var start = tokensOut[0].start;
            var end = tokensOut[0].end;
            for (var w = 1; w < tokensOut.length; w++) {
                if (tokensOut[w].start < start) start = tokensOut[w].start;
                if (tokensOut[w].end > end) end = tokensOut[w].end;
            }
            if (!(end > start)) end = start + Math.max(0.3, tokensOut.length * 0.25);
            lines.push({
                time: Math.round(start * 1000) / 1000,
                endTime: Math.round(end * 1000) / 1000,
                text: lt.text,
                words: tokensOut.map(function (tk) {
                    return {
                        text: tk.text,
                        start: Math.round(tk.start * 1000) / 1000,
                        end: Math.round(tk.end * 1000) / 1000,
                        part: false
                    };
                })
            });
        }
        if (!lines.length) return null;
        for (var l = 0; l < lines.length; l++) {
            if (l + 1 < lines.length && lines[l + 1].time > lines[l].endTime) {
                lines[l].endTime = lines[l + 1].time;
            }
            if (lines[l].endTime <= lines[l].time) lines[l].endTime = lines[l].time + 0.3;
        }
        var wordLinesOut = lines.map(function (line) {
            return { time: line.time, endTime: line.endTime, text: line.text, words: line.words.slice() };
        });
        return {
            lrc: toLrc({ synced: true, lines: lines, meta: meta }, { preserveOrder: true }),
            lineCount: lines.length,
            wordLines: wordLinesOut,
            totalWords: flat.length
        };
    }

    function alignmentCoverage(parsed, wordLines) {
        var original = flattenDeepgramWordLines(wordLines);
        if (!parsed || !parsed.lines || !original.length) {
            return { percent: 0, total: 0, hit: 0, deepgramWords: original.length };
        }
        var set = {};
        for (var i = 0; i < original.length; i++) {
            if (original[i].norm) set[original[i].norm] = true;
        }
        var hit = 0;
        var total = 0;
        for (var l = 0; l < parsed.lines.length; l++) {
            var parts = String(parsed.lines[l].text || '').match(/\S+/g) || [];
            for (var p = 0; p < parts.length; p++) {
                var norm = normalizeWord(parts[p]);
                if (!norm) continue;
                total++;
                if (set[norm]) hit++;
            }
        }
        return {
            percent: total ? hit / total : 0,
            total: total,
            hit: hit,
            deepgramWords: original.length
        };
    }

    function alignTextToAudio(file) {
        if (!overlay || busy) return;
        if (!ownSettings.deepgramApiKey) {
            setStatus('Не указан ключ Deepgram. Настройки PulseSync → Аддоны → Свои тексты → Deepgram.', 0, true);
            return;
        }
        var parsed = parseLrc(overlay.els.editor.value);
        if (!parsed.lines.length) {
            setStatus('Нет текста для расстановки таймкодов.', 0, true);
            return;
        }
        var question;
        if (file) {
            question = 'Отправить файл «' + file.name + '» в Deepgram, чтобы расставить таймкоды? Это расходует баланс Deepgram.';
        } else if (parsed.synced) {
            question = 'Пересчитать таймкоды по аудио? Текущие тайминги будут заменены, аудио уйдёт в Deepgram.';
        } else {
            question = 'Отправить аудио в Deepgram, чтобы расставить таймкоды? Это расходует баланс Deepgram.';
        }
        if (!window.confirm(question)) return;
        var track = editTrack;
        if (!track) {
            setStatus('Нет трека для расстановки таймкодов.', 0, true);
            return;
        }
        var ctl = new AbortController();
        abortCtl = ctl;
        setBusy(true);
        setStatus(file ? 'Читаю аудиофайл для таймкодов…' : 'Распознаю аудио для таймкодов…', 0.03);
        recognize(track, file || null, ctl.signal, { skipDeepseek: true }).then(function (result) {
            if (!overlay) return;
            if (!result || !result.wordLines || !result.wordLines.length) {
                setStatus('Deepgram не вернул пословные тайминги. Возможно, это инструментал.', 0, true);
                return;
            }
            setStatus('Сопоставляю текст с аудио…', 0.95);
            var coverage = alignmentCoverage(parsed, result.wordLines);
            var percent = Math.round(coverage.percent * 100);
            var aligned = alignParsedToWordLines(parsed, result.wordLines, { by: 'Deepgram' });
            if (!aligned) {
                var detail = ' Deepgram распознал ' + coverage.deepgramWords + ' слов, совпало примерно ' + percent + '%.';
                setStatus('Не удалось сопоставить текст с распознанной речью.' + detail + ' Проверь, что файл и текст от одной песни и версии.', 0, true);
                return;
            }
            overlay.els.editor.value = aligned.lrc;
            editWordLines = aligned.wordLines;
            editDirty = true;
            renderPreview();
            var note = percent < 60 ? ' Сопоставление частичное (совпало ~' + percent + '%), проверь строки.' : '';
            setStatus('Таймкоды расставлены по Deepgram: ' + aligned.lineCount + ' строк.' + note + ' Проверьте и сохраните.', 1, false);
        }).catch(function (error) {
            if (error && error.name === 'AbortError') {
                setStatus('Отменено.', 0, false);
            } else {
                warn('таймкоды по Deepgram не удались', error);
                var message = readableError(error);
                if (error && error.noAudio && !file) {
                    message += ' Для готового текста нажми «Файл для таймкодов».';
                }
                setStatus(message, 1, true);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    function pickAlignAudioFile() {
        if (!overlay || busy) return;
        var input = document.createElement('input');
        input.type = 'file';
        input.accept = 'audio/*,.mp3,.m4a,.aac,.flac,.ogg,.opus,.wav,.webm';
        input.style.display = 'none';
        input.addEventListener('change', function () {
            var file = input.files && input.files[0];
            if (file) alignTextToAudio(file);
            if (input.parentNode) input.parentNode.removeChild(input);
        });
        (document.body || document.documentElement).appendChild(input);
        input.click();
    }

    function pickNeuralAudioFile() {
        if (!overlay || busy) return;
        var input = document.createElement('input');
        input.type = 'file';
        input.accept = 'audio/*,.mp3,.m4a,.aac,.flac,.ogg,.opus,.wav,.webm';
        input.style.display = 'none';
        input.addEventListener('change', function () {
            var file = input.files && input.files[0];
            if (file) neuralAlignFromEditor(file);
            if (input.parentNode) input.parentNode.removeChild(input);
        });
        (document.body || document.documentElement).appendChild(input);
        input.click();
    }

    // ------------------------------------------------------------------
    // Нейро-SL: выравнивание текста по аудио через letter-aligner
    // ------------------------------------------------------------------

    var NEURAL_MAX_BYTES = 150 * 1024 * 1024;

    function neuralServerBase() {
        return normalizeNeuralUrl(ownSettings.neuralAlignUrl);
    }

    function neuralServerAlive(signal) {
        var ctl = new AbortController();
        var onAbort = function () { try { ctl.abort(); } catch (e) {} };
        if (signal) {
            if (signal.aborted) return Promise.resolve(false);
            signal.addEventListener('abort', onAbort, { once: true });
        }
        var timer = setTimeout(onAbort, 2500);
        return fetch(neuralServerBase() + '/api/status', { signal: ctl.signal, cache: 'no-store' })
            .then(function (response) { return response.ok; })
            .catch(function () { return false; })
            .finally(function () {
                clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
            });
    }

    function encrawKey(entity) {
        var msd = entity && entity.mediaSourceData;
        if (!msd) return '';
        var data = msd.data;
        var key = data && data.key;
        if (!key) {
            try { key = msd.key; } catch (e) {}
        }
        return typeof key === 'string' ? key.trim() : '';
    }

    function encrawMime(info) {
        var codec = String(info && info.codec || '').toLowerCase();
        if (codec.indexOf('flac') === 0) return codec.indexOf('mp4') >= 0 ? 'audio/mp4' : 'audio/flac';
        if (codec.indexOf('mp3') === 0) return 'audio/mpeg';
        if (codec.indexOf('aac') >= 0) return codec.indexOf('mp4') >= 0 ? 'audio/mp4' : 'audio/aac';
        return 'application/octet-stream';
    }

    function encrawUrlFromData(info, msd) {
        if (!info || !Array.isArray(info.urls) || !info.urls[0]) return '';
        var codec = String(info.codec || '').toLowerCase();
        var mapped = codec === 'aac-mp4' ? 'mp4a.40.2'
            : codec === 'he-aac-mp4' ? 'mp4a.40.5'
            : codec === 'flac-mp4' ? 'flac'
            : '';
        var params = [];
        if (mapped) params.push('container=mp4', 'codec=' + encodeURIComponent(mapped));
        var vsid = msd && msd.vsid;
        if (vsid) params.push('vsid=' + encodeURIComponent(String(vsid)));
        if (msd && msd.sourceIndex !== undefined && msd.sourceIndex !== null) {
            params.push('source_index=' + encodeURIComponent(String(msd.sourceIndex)));
        }
        var base = String(info.urls[0]);
        if (!params.length) return base;
        return base + (base.indexOf('?') >= 0 ? '&' : '?') + params.join('&');
    }

    function decryptAesCtr(buffer, keyHex) {
        var clean = String(keyHex || '').replace(/[^0-9a-f]/gi, '');
        if (!clean || clean.length % 2) throw new UserError('Плеер вернул ключ расшифровки в неожиданном формате.');
        var bytes = new Uint8Array(clean.match(/.{1,2}/g).map(function (pair) { return parseInt(pair, 16); }));
        if (bytes.length !== 16 && bytes.length !== 24 && bytes.length !== 32) {
            throw new UserError('Плеер вернул ключ расшифровки неожиданной длины.');
        }
        var subtle = window.crypto && window.crypto.subtle;
        if (!subtle) throw new UserError('Web Crypto недоступен: не могу расшифровать аудио.');
        return subtle.importKey('raw', bytes, 'AES-CTR', false, ['decrypt']).then(function (key) {
            return subtle.decrypt({ name: 'AES-CTR', counter: new Uint8Array(16), length: 128 }, key, buffer);
        });
    }

    function downloadEncrawAudio(trackId, entity, signal, onProgress, maxBytes) {
        var msd = entity && entity.mediaSourceData;
        var info = msd && msd.data;
        var keyHex = encrawKey(entity);
        log('ENCRAW: codec', info && info.codec, 'transport', info && info.transport,
            'urls', info && Array.isArray(info.urls) ? info.urls.length : 0, 'keyLen', keyHex.length);
        if (!keyHex) {
            return Promise.reject(noAudioError('Плеер не отдал ключ расшифровки потока. Скачайте трек и выберите аудиофайл.'));
        }
        var cap = maxBytes || MAX_AUDIO_BYTES;
        return resolveAudioUrls(trackId, signal).then(function () {
            var current = getCurrentEntity() || entity;
            var list = [];
            var seen = {};
            function add(value) {
                if (typeof value !== 'string') return;
                var s = value.trim();
                if (!s || !/^https?:/i.test(s)) return;
                if (seen[s]) return;
                seen[s] = 1;
                list.push(s);
            }
            try { add(current.mediaSourceData && current.mediaSourceData.src); } catch (e) {}
            add(encrawUrlFromData(info, msd));
            if (info && Array.isArray(info.urls)) info.urls.forEach(add);
            collectAudioUrls(current).forEach(add);
            if (!list.length) {
                throw noAudioError('Плеер не отдал ссылку на зашифрованное аудио. Скачайте трек и выберите аудиофайл.');
            }

            function tryNext(index) {
                if (signal && signal.aborted) throw abortError();
                if (index >= list.length) {
                    throw noAudioError('Не удалось скачать и расшифровать аудио из плеера. Выберите аудиофайл.');
                }
                var url = list[index];
                return downloadAudio(url, signal, function (got, total) {
                    var fraction = total > 0 ? 0.05 + 0.35 * Math.min(1, got / total) : 0.15;
                    onProgress('Скачиваю и расшифровываю аудио… ' + fmtBytes(got) + (total ? ' из ' + fmtBytes(total) : ''), fraction);
                }).then(function (result) {
                    if (result.data.byteLength > cap) {
                        throw new UserError('Аудио больше ' + Math.round(cap / 1048576) + ' МБ: сервер не примет такой файл.');
                    }
                    onProgress('Расшифровываю аудио…', 0.4);
                    return decryptAesCtr(result.data, keyHex).then(function (plain) {
                        if (!plain || !plain.byteLength) throw new Error('пустой файл после расшифровки');
                        return { data: plain, mime: encrawMime(info) };
                    });
                }).catch(function (error) {
                    if (error && error.name === 'AbortError') throw error;
                    if (error instanceof UserError) throw error;
                    log('расшифровка: попытка не удалась', String(url).split('?')[0], error && error.message);
                    return tryNext(index + 1);
                });
            }

            return tryNext(0);
        });
    }

    function obtainNeuralAudio(track, file, signal, onProgress) {
        if (file) {
            if (Number(file.size) > NEURAL_MAX_BYTES) {
                return Promise.reject(new UserError('Аудиофайл больше 150 МБ: сервер не примет такой файл.'));
            }
            onProgress('Читаю аудиофайл…', 0.1);
            return file.arrayBuffer().then(function (data) {
                if (data.byteLength > NEURAL_MAX_BYTES) throw new UserError('Аудиофайл больше 150 МБ: сервер не примет такой файл.');
                var mime = file.type || guessAudioMime(file.name, new Uint8Array(data.slice(0, 16)));
                return { data: data, mime: mime };
            });
        }
        var currentId = getTrackId(getTrack());
        if (String(track.id) !== String(currentId)) {
            return Promise.reject(noAudioError('Этот трек сейчас не играет. Включите его снова.'));
        }
        var sourceEntity = getCurrentEntity();
        var sourceData = sourceEntity && sourceEntity.mediaSourceData && sourceEntity.mediaSourceData.data;
        var sourceReplaced = Boolean(sourceData && sourceData.pulseSyncReplacement);
        if (sourceData && !sourceReplaced && String(sourceData.transport || '').toLowerCase() === 'encraw') {
            onProgress('Расшифровываю аудио плеера…', 0.02);
            return downloadEncrawAudio(track.id, sourceEntity, signal, onProgress, NEURAL_MAX_BYTES);
        }
        onProgress('Ищу аудио в плеере…', 0.03);
        return resolveAudioUrls(track.id, signal).then(function (urls) {
            if (!urls.length) {
                throw noAudioError('Плеер не отдал ссылку на аудио. Скачайте трек и выберите аудиофайл.');
            }
            var ordered = urls.filter(function (u) { return u.indexOf('blob:') === 0; })
                .concat(urls.filter(function (u) { return /^https?:/i.test(u); }));

            function tryNext(index) {
                if (signal && signal.aborted) throw abortError();
                if (index >= ordered.length) {
                    return Promise.reject(noAudioError('Не удалось скачать аудио из плеера. Выберите аудиофайл в редакторе.'));
                }
                var url = ordered[index];
                onProgress('Скачиваю аудио…', 0.06);
                return downloadAudio(url, signal, function (got, total) {
                    var fraction = total > 0 ? 0.06 + 0.34 * Math.min(1, got / total) : 0.12;
                    onProgress('Скачиваю аудио… ' + fmtBytes(got) + (total ? ' из ' + fmtBytes(total) : ''), fraction);
                }).then(function (result) {
                    return {
                        data: result.data,
                        mime: result.mime || guessAudioMime(url, new Uint8Array(result.data.slice(0, 16)))
                    };
                }).catch(function (error) {
                    if (error && error.name === 'AbortError') throw error;
                    log('нейро-SL: не удалось скачать аудио', url.split('?')[0], error && error.message);
                    return tryNext(index + 1);
                });
            }

            return tryNext(0).then(function (audio) {
                if (audio.data.byteLength > NEURAL_MAX_BYTES) {
                    throw new UserError('Аудио текущего трека больше 150 МБ: сервер не примет такой файл.');
                }
                return audio;
            });
        });
    }

    function neuralAlignRequest(audio, mime, text, signal, windows) {
        var base = neuralServerBase();
        var form = new FormData();
        var ext = /mpeg|mp3/i.test(String(mime || '')) ? 'mp3'
            : /mp4|m4a|aac/i.test(String(mime || '')) ? 'm4a'
            : /ogg|opus/i.test(String(mime || '')) ? 'ogg'
            : /flac/i.test(String(mime || '')) ? 'flac'
            : /wav/i.test(String(mime || '')) ? 'wav'
            : 'audio';
        form.append('audio', new Blob([audio], { type: mime || 'application/octet-stream' }), 'track.' + ext);
        form.append('text', text);
        if (windows && windows.length) {
            try { form.append('windows', JSON.stringify(windows)); } catch (e) {}
        }

        var ctl = new AbortController();
        var onAbort = function () { try { ctl.abort(); } catch (e) {} };
        if (signal) {
            if (signal.aborted) return Promise.reject(abortError());
            signal.addEventListener('abort', onAbort, { once: true });
        }
        var timedOut = false;
        var timer = setTimeout(function () {
            timedOut = true;
            try { ctl.abort(); } catch (e) {}
        }, 120000);

        return fetch(base + '/api/align', { method: 'POST', body: form, signal: ctl.signal })
            .catch(function (error) {
                if (error && error.name === 'AbortError' && timedOut) {
                    throw new UserError('Нейро-сервер не ответил за 2 минуты.');
                }
                if (error && error.name === 'AbortError') throw abortError();
                warn('нейро-SL: сервер недоступен', error);
                throw new UserError('Не удалось связаться с нейро-сервером ' + base + '. Запустите letter-aligner serve.');
            })
            .then(function (response) {
                return response.text().then(function (raw) {
                    var data = null;
                    try { data = raw ? JSON.parse(raw) : null; } catch (e) {}
                    if (!response.ok) {
                        var detail = data && (data.detail || data.error) || String(raw || '').slice(0, 200) || ('HTTP ' + response.status);
                        throw new UserError('Нейро-сервер: ' + detail);
                    }
                    if (!data || !Array.isArray(data.lines)) {
                        throw new UserError('Нейро-сервер вернул неожиданный ответ.');
                    }
                    return data;
                });
            })
            .finally(function () {
                clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
            });
    }

    var BG_MARKER_WORDS = {
        'куплет': 1, 'припев': 1, 'бридж': 1, 'переход': 1, 'проигрыш': 1,
        'интро': 1, 'аутро': 1, 'соло': 1, 'кода': 1, 'вступление': 1,
        'chorus': 1, 'verse': 1, 'bridge': 1, 'hook': 1, 'intro': 1,
        'outro': 1, 'solo': 1, 'drop': 1, 'instrumental': 1, 'refrain': 1,
        'feat': 1, 'ft': 1, 'prod': 1
    };

    // Содержимое скобок — бек-вокал, если это не пометка вроде "(x2)",
    // "(куплет 2)" или "(feat. ...)".
    function backingGroupIsText(inner) {
        var s = String(inner || '').trim();
        if (!s) return false;
        if (!/\p{L}/u.test(s)) return false;
        var lower = s.toLowerCase();
        if (/^[xх]\s*\d+$/.test(lower) || /^\d+\s*[xх]$/.test(lower)) return false;
        if (/^\d+\s*раз(?:а)?$/.test(lower)) return false;
        var first = lower.split(/\s+/)[0].replace(/[.,:;!?…]+$/, '');
        return !BG_MARKER_WORDS[first];
    }

    function splitBackingLine(text) {
        var src = String(text || '');
        var stack = [];
        var groups = [];
        for (var i = 0; i < src.length; i++) {
            var ch = src.charAt(i);
            if (ch === '(') stack.push(i);
            else if (ch === ')' && stack.length) {
                var open = stack.pop();
                if (!stack.length) {
                    var inner = src.slice(open + 1, i);
                    if (backingGroupIsText(inner)) groups.push({ open: open, close: i, inner: inner });
                }
            }
        }
        if (!groups.length) return null;
        var removed = {};
        for (var g = 0; g < groups.length; g++) {
            for (var k = groups[g].open; k <= groups[g].close; k++) removed[k] = true;
        }
        var leadIdx = [];
        for (var c = 0; c < src.length; c++) if (!removed[c]) leadIdx.push(c);
        var leadFrom = 0;
        var leadTo = leadIdx.length;
        while (leadFrom < leadTo && /\s/.test(src.charAt(leadIdx[leadFrom]))) leadFrom++;
        while (leadTo > leadFrom && /\s/.test(src.charAt(leadIdx[leadTo - 1]))) leadTo--;
        leadIdx = leadIdx.slice(leadFrom, leadTo);
        var bgs = [];
        for (var b = 0; b < groups.length; b++) {
            var gr = groups[b];
            var idx = [];
            for (var q = gr.open + 1; q < gr.close; q++) idx.push(q);
            var from = 0;
            var to = idx.length;
            while (from < to && /\s/.test(src.charAt(idx[from]))) from++;
            while (to > from && /\s/.test(src.charAt(idx[to - 1]))) to--;
            if (from >= to) continue;
            idx = idx.slice(from, to);
            var bgText = '';
            for (var t = 0; t < idx.length; t++) bgText += src.charAt(idx[t]);
            bgs.push({ open: gr.open, close: gr.close, idx: idx, text: bgText });
        }
        var leadText = '';
        for (var lt = 0; lt < leadIdx.length; lt++) leadText += src.charAt(leadIdx[lt]);
        return { lead: leadIdx.length ? { idx: leadIdx, text: leadText } : null, bgs: bgs };
    }

    // Раскладывает строки на обычные и бек-строки. Если у строк есть окна,
    // бек выравнивается как обычная строка в окне своей строки — так точнее,
    // чем широкое окно [BG] вокруг соседних строк. Без окон — через [BG].
    function neuralBackingPlan(parsed, windows) {
        if (!parsed || !parsed.lines || !parsed.lines.length) return null;
        if (!parenBackingEnabled()) return null;
        var splits = [];
        var anyBg = false;
        var anyLead = false;
        for (var i = 0; i < parsed.lines.length; i++) {
            var split = splitBackingLine(parsed.lines[i].text);
            splits.push(split);
            if (split) {
                anyBg = true;
                if (split.lead) anyLead = true;
            } else {
                anyLead = true;
            }
        }
        if (!anyBg || !anyLead) return null;
        var hasWindows = Boolean(windows && windows.length === parsed.lines.length);
        var reqTexts = [];
        var outWindows = [];
        var plans = [];
        for (var i2 = 0; i2 < parsed.lines.length; i2++) {
            var sp = splits[i2];
            var fullText = String(parsed.lines[i2].text || '');
            if (!sp) {
                var fullIdx = [];
                for (var z = 0; z < fullText.length; z++) fullIdx.push(z);
                var req = reqTexts.length;
                reqTexts.push(fullText);
                if (hasWindows) outWindows.push(windows[i2]);
                plans.push({ leadReq: req, leadText: fullText, leadIdx: fullIdx, bgs: [] });
                continue;
            }
            var leadReq = null;
            if (sp.lead) {
                leadReq = reqTexts.length;
                reqTexts.push(sp.lead.text);
                if (hasWindows) outWindows.push(windows[i2]);
            }
            var bgPlans = [];
            for (var g2 = 0; g2 < sp.bgs.length; g2++) {
                var bg = sp.bgs[g2];
                bgPlans.push({ req: reqTexts.length, text: bg.text, idx: bg.idx, open: bg.open, close: bg.close });
                reqTexts.push(hasWindows ? bg.text : '[BG] ' + bg.text);
                if (hasWindows) outWindows.push(windows[i2]);
            }
            plans.push({
                leadReq: leadReq,
                leadText: sp.lead ? sp.lead.text : '',
                leadIdx: sp.lead ? sp.lead.idx : [],
                bgs: bgPlans
            });
        }
        return {
            text: reqTexts.join('\n'),
            windows: hasWindows && outWindows.length ? outWindows : null,
            reqTexts: reqTexts,
            lines: plans
        };
    }

    function extractSpans(text, serverLine) {
        var times = (serverLine && serverLine.times) || [];
        var offset = 0;
        var serverText = String((serverLine && serverLine.text) || '');
        if (serverText && serverText !== text) {
            var at = text.indexOf(serverText);
            if (at >= 0) offset = at;
        }
        var spans = [];
        var real = [];
        for (var j = 0; j < text.length; j++) {
            var span = times[j - offset];
            if (span && span.length >= 2 && isFinite(span[0]) && isFinite(span[1])) {
                var st = Math.max(0, Number(span[0]));
                var en = Math.max(st, Number(span[1]));
                spans[j] = [st, en];
                real[j] = true;
            } else {
                spans[j] = null;
                real[j] = false;
            }
        }
        return { spans: spans, real: real };
    }

    function neuralTimings(parsed, result, plan) {
        var lines = result.lines || [];
        var expected = plan ? plan.reqTexts.length : parsed.lines.length;
        if (lines.length !== expected) {
            throw new UserError('Сервер вернул ' + lines.length + ' строк вместо ' + expected + '. Проверьте текст и попробуйте снова.');
        }
        var wordLines = [];
        var letterLines = [];
        var hasRealLines = [];
        for (var i = 0; i < parsed.lines.length; i++) {
            var text = String(parsed.lines[i].text || '');
            var planLine = plan ? plan.lines[i] : null;
            var serverLine;
            var spans;
            var real;
            if (!planLine) {
                serverLine = lines[i] || {};
                var direct = extractSpans(text, serverLine);
                spans = direct.spans;
                real = direct.real;
            } else {
                spans = [];
                real = [];
                for (var q0 = 0; q0 < text.length; q0++) { spans[q0] = null; real[q0] = false; }
                serverLine = planLine.leadReq !== null ? (lines[planLine.leadReq] || {}) : {};
                if (planLine.leadReq !== null) {
                    var leadSpans = extractSpans(planLine.leadText, serverLine);
                    for (var lp = 0; lp < planLine.leadIdx.length; lp++) {
                        var li = planLine.leadIdx[lp];
                        spans[li] = leadSpans.spans[lp];
                        real[li] = leadSpans.real[lp];
                    }
                }
                for (var bp = 0; bp < planLine.bgs.length; bp++) {
                    var bg = planLine.bgs[bp];
                    var bgServer = lines[bg.req] || {};
                    if (!serverLine || !serverLine.times) serverLine = bgServer;
                    var bgSpans = extractSpans(bg.text, bgServer);
                    for (var bq = 0; bq < bg.idx.length; bq++) {
                        var bi = bg.idx[bq];
                        spans[bi] = bgSpans.spans[bq];
                        real[bi] = bgSpans.real[bq];
                    }
                }
            }
            for (var j2 = 0; j2 < text.length; j2++) {
                if (spans[j2]) continue;
                var prev = null;
                var next = null;
                for (var k = j2 - 1; k >= 0; k--) { if (spans[k]) { prev = spans[k]; break; } }
                for (var k2 = j2 + 1; k2 < text.length; k2++) { if (spans[k2]) { next = spans[k2]; break; } }
                var fillStart;
                if (prev) fillStart = prev[1];
                else if (next) fillStart = Math.max(0, next[0] - 0.05);
                else fillStart = 0;
                spans[j2] = [fillStart, fillStart + 0.01];
            }
            var inWord = [];
            var wordIds = [];
            var tokenStart = -1;
            for (var w = 0; w <= text.length; w++) {
                var isSpace = w === text.length || /\s/.test(text.charAt(w));
                if (!isSpace && tokenStart < 0) tokenStart = w;
                if (isSpace && tokenStart >= 0) {
                    for (var w2 = tokenStart; w2 < w; w2++) {
                        inWord[w2] = true;
                        wordIds[w2] = tokenStart;
                    }
                    tokenStart = -1;
                }
            }
            var realStarts = [];
            for (var r = 0; r < text.length; r++) { if (real[r]) realStarts.push(r); }
            for (var ri = 0; ri < realStarts.length; ri++) {
                var cj = realStarts[ri];
                var nj = ri + 1 < realStarts.length ? realStarts[ri + 1] : -1;
                var cstart = spans[cj][0];
                var limit = nj >= 0 ? spans[nj][0] : cstart + 0.15;
                var cend;
                if (nj >= 0 && inWord[cj] && inWord[nj] && wordIds[cj] === wordIds[nj] && limit > cstart) {
                    cend = limit;
                } else {
                    cend = cstart + 0.15;
                    if (nj >= 0 && limit > cstart) cend = Math.min(cend, limit);
                }
                if (cend > spans[cj][1]) spans[cj][1] = cend;
            }
            var vocalStart = null;
            var vocalEnd = null;
            for (var v = 0; v < text.length; v++) {
                if (!real[v]) continue;
                if (vocalStart === null || spans[v][0] < vocalStart) vocalStart = spans[v][0];
                if (vocalEnd === null || spans[v][1] > vocalEnd) vocalEnd = spans[v][1];
            }
            var words = [];
            var wordStart = -1;
            var wordEnd = -1;
            var wordText = '';
            var letters = [];
            for (var c = 0; c < text.length; c++) {
                var ch = text.charAt(c);
                var sp = spans[c];
                var start = sp ? sp[0] : 0;
                var end = sp ? sp[1] : start + 0.01;
                var nextInWord = c + 1 < text.length && inWord[c + 1] === true;
                var part = inWord[c] === true && nextInWord;
                if (inWord[c]) {
                    if (wordStart < 0) { wordStart = start; wordText = ''; wordEnd = start; }
                    wordText += ch;
                    if (end > wordEnd) wordEnd = end;
                    if (!nextInWord) {
                        words.push({
                            text: wordText,
                            start: Math.round(wordStart * 1000) / 1000,
                            end: Math.round(Math.max(wordEnd, wordStart + 0.05) * 1000) / 1000,
                            part: false
                        });
                        wordStart = -1;
                        wordEnd = -1;
                        wordText = '';
                    }
                }
                letters.push({
                    text: ch,
                    start: Math.round(start * 1000) / 1000,
                    end: Math.round(end * 1000) / 1000,
                    part: part
                });
            }
            if (planLine) {
                for (var bm = 0; bm < planLine.bgs.length; bm++) {
                    var mark = planLine.bgs[bm];
                    for (var mk = mark.open; mk <= mark.close; mk++) {
                        if (!letters[mk]) continue;
                        letters[mk].bg = bm + 1;
                        if (mk === mark.open || mk === mark.close) letters[mk].bgParen = true;
                    }
                }
            }
            var t0 = serverLine.t0 === null || serverLine.t0 === undefined ? NaN : Number(serverLine.t0);
            var t1 = serverLine.t1 === null || serverLine.t1 === undefined ? NaN : Number(serverLine.t1);
            var lineStart = isFinite(t0) ? Math.max(0, t0) : (vocalStart === null ? 0 : vocalStart);
            var lineEnd = Math.max(
                isFinite(t1) ? t1 : 0,
                vocalEnd === null ? 0 : vocalEnd,
                lineStart + 0.3
            );
            wordLines.push({
                time: Math.round(lineStart * 1000) / 1000,
                endTime: Math.round(lineEnd * 1000) / 1000,
                text: text,
                words: words
            });
            letterLines.push(letters);
            hasRealLines.push(realStarts.length > 0);
        }
        // Строки, где ни одна буква не сопоставилась, раскладываем между соседними
        // размеченными строками, иначе они все оказываются на нуле.
        var rnd = function (value) { return Math.round(value * 1000) / 1000; };
        for (var ci = 0; ci < wordLines.length; ci++) {
            if (!hasRealLines[ci]) continue;
            var nextReal = null;
            for (var cn = ci + 1; cn < wordLines.length; cn++) {
                if (hasRealLines[cn]) { nextReal = cn; break; }
            }
            if (nextReal !== null && wordLines[ci].endTime > wordLines[nextReal].time) {
                wordLines[ci].endTime = Math.max(wordLines[ci].time + 0.05, wordLines[nextReal].time);
            }
        }
        var spreadLine = function (index, start, end) {
            var line = wordLines[index];
            var letters = letterLines[index] || [];
            var count = letters.length;
            var span = Math.max(0.05, end - start);
            for (var q = 0; q < count; q++) {
                var ls = start + span * q / count;
                var le = start + span * (q + 1) / count;
                letters[q].start = rnd(ls);
                letters[q].end = rnd(Math.max(ls + 0.01, le));
            }
            var wordCount = line.words.length;
            for (var qw = 0; qw < wordCount; qw++) {
                var ws = start + span * qw / wordCount;
                var we = start + span * (qw + 1) / wordCount;
                line.words[qw].start = rnd(ws);
                line.words[qw].end = rnd(Math.max(ws + 0.05, we));
            }
            line.time = rnd(start);
            line.endTime = rnd(Math.max(end, start + 0.3));
        };
        var li = 0;
        while (li < hasRealLines.length) {
            if (hasRealLines[li]) { li++; continue; }
            var lj = li;
            while (lj < hasRealLines.length && !hasRealLines[lj]) lj++;
            var missing = lj - li;
            var prevEnd = li > 0 ? wordLines[li - 1].endTime : null;
            var nextStart = lj < hasRealLines.length ? wordLines[lj].time : null;
            var lo = prevEnd !== null ? prevEnd : (nextStart !== null ? Math.max(0, nextStart - 0.3 * missing) : 0);
            var hi = nextStart !== null ? nextStart : lo + 0.3 * missing;
            if (hi < lo) hi = lo;
            var gap = hi - lo;
            for (var lm = 0; lm < missing; lm++) {
                var ms0 = lo + gap * lm / missing;
                var me0 = lo + gap * (lm + 1) / missing;
                if (me0 <= ms0) me0 = ms0 + 0.05;
                spreadLine(li + lm, ms0, me0);
            }
            li = lj;
        }
        if (!wordLines.length) throw new UserError('Не удалось построить тайминги: в тексте нет букв.');
        return { wordLines: wordLines, letterLines: letterLines };
    }

    function applyNeuralTimings(track, id, parsed, result, options) {
        var opts = options || {};
        var timings = neuralTimings(parsed, result, opts.plan);
        var lrcPrev = -1;
        var lrc = parsed.lines.map(function (line, index) {
            var lineTime = Number(timings.wordLines[index].time) || 0;
            if (lineTime < lrcPrev) lineTime = lrcPrev;
            lrcPrev = lineTime;
            return '[' + fmtLrcTime(lineTime) + ']' + line.text;
        }).join('\n') + '\n';
        var normalized = normalizeLrcText(lrc);
        if (!opts.quiet && overlay && mode === 'edit') {
            overlay.els.editor.value = lrc;
            editWordLines = timings.wordLines;
            editLetterLines = timings.letterLines;
            editSource = 'neural';
            editDirty = true;
            renderPreview();
        }
        if (ownSettings.autoSaveTranscription || opts.forceSave) {
            if (!putEntry(id, {
                lrc: normalized,
                wordLines: timings.wordLines,
                letterLines: timings.letterLines,
                title: fullTitleOf(track),
                artists: artistsOf(track),
                album: albumOf(track),
                durationMs: durationMsOf(track),
                source: 'neural',
                updatedAt: Date.now()
            })) return timings;
            seedSpLyrics(id, parseLrc(normalized), timings.wordLines, timings.letterLines);
            if (!opts.quiet) editDirty = false;
            updateNativeSlot();
            updateFallbackButton();
            markNativeButton();
        } else {
            seedSpLyrics(id, parseLrc(normalized), timings.wordLines, timings.letterLines);
        }
        return timings;
    }

    function runNeuralAlign(parsed, file) {
        if (busy) return;
        var track = editTrack || currentTrack;
        var id = editTrackId || currentTrackId;
        if (!track || !id) {
            showToast('Нет трека для выравнивания.');
            return;
        }
        var windows = windowsFromParsed(parsed);
        var plan = neuralBackingPlan(parsed, windows);
        var plainText = plan ? plan.text : parsed.lines.map(function (line) { return line.text; }).join('\n');
        var ctl = new AbortController();
        abortCtl = ctl;
        setBusy(true);
        setStatus('Проверяю нейро-сервер…', 0.02);
        neuralServerAlive(ctl.signal).then(function (alive) {
            if (!alive) {
                if (ctl.signal.aborted) throw abortError();
                throw new UserError('Не удалось связаться с нейро-сервером ' + neuralServerBase() + '. Запустите letter-aligner serve.');
            }
            setStatus('Готовлю аудио…', 0.03);
            return obtainNeuralAudio(track, file || null, ctl.signal, setStatus);
        }).then(function (audio) {
            setStatus('Отправляю в нейро-сервер…', 0.45);
            return neuralAlignRequest(audio.data, audio.mime, plainText, ctl.signal, plan ? plan.windows : windows);
        }).then(function (result) {
            setStatus('Сопоставляю тайминги…', 0.97);
            var timings = applyNeuralTimings(track, id, parsed, result, { plan: plan });
            var letters = 0;
            for (var i = 0; i < timings.letterLines.length; i++) letters += timings.letterLines[i].length;
            var confidence = Number(result.confidence);
            var note = isFinite(confidence) && confidence < 0.55
                ? ' Уверенность низкая (' + confidence.toFixed(2) + '), проверьте результат.'
                : '';
            setBusy(false);
            setStatus('SL готов: ' + parsed.lines.length + ' строк, ' + letters + ' символов.' + note, 1, false);
            showToast('SL-тайминги готовы.');
        }).catch(function (error) {
            setBusy(false);
            if (error && error.name === 'AbortError') {
                setStatus('Отменено.', 0, false);
            } else {
                warn('нейро-SL не удался', error);
                setStatus(readableError(error), 1, true);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    function neuralAlignFromEditor(file) {
        if (!overlay || busy) return;
        if (mode !== 'edit') startEdit();
        if (!overlay || !editTrack) {
            showToast('Нет трека для выравнивания.');
            return;
        }
        var parsed = parseLrc(overlay.els.editor.value);
        if (!parsed.lines.length) {
            setStatus('Сначала вставьте текст песни или нажмите «SL по аудио» в пустом окне.', 0, true);
            return;
        }
        runNeuralAlign(parsed, file || null);
    }

    function neuralAlignFromScratch() {
        if (busy) return;
        var track = currentTrack;
        if (!track) {
            showToast('Нет текущего трека.');
            return;
        }
        if (mode !== 'edit') startEdit();
        if (!overlay) return;
        var current = parseLrc(overlay.els.editor.value);
        if (current.lines.length) {
            runNeuralAlign(current, null);
            return;
        }
        var ctl = new AbortController();
        abortCtl = ctl;
        setBusy(true);
        setStatus('Ищу текст на LRCLIB…', 0.05);
        lrclibFind(track, ctl.signal).then(function (found) {
            var item = found && found.item;
            var text = item ? String(item.syncedLyrics || item.plainLyrics || '').trim() : '';
            if (!text) {
                throw new UserError('На LRCLIB текста нет. Вставьте текст вручную и нажмите «SL по аудио».');
            }
            overlay.els.editor.value = normalizeLrcText(text);
            var parsed = parseLrc(text);
            editWordLines = parsed.synced ? wordLinesFromParsed(parsed) : null;
            editLetterLines = null;
            editSource = 'lrclib';
            editDirty = true;
            renderPreview();
            setBusy(false);
            setStatus('Текст найден. Выравниваю по аудио…', 0.2);
            setTimeout(function () {
                if (overlay) runNeuralAlign(parseLrc(overlay.els.editor.value), null);
            }, 0);
        }).catch(function (error) {
            setBusy(false);
            if (error && error.name === 'AbortError') {
                setStatus('Отменено.', 0, false);
            } else {
                warn('нейро-SL: поиск текста не удался', error);
                setStatus(readableError(error), 1, true);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    function readSpCachedLyrics(id) {
        try {
            var raw = localStorage.getItem(spCachePrefix() + 'lyrics:' + String(id));
            if (!raw) return null;
            var val = JSON.parse(raw);
            return val && val.lyrics && typeof val.lyrics === 'object' ? val.lyrics : null;
        } catch (e) {
            return null;
        }
    }

    // Настоящая побуквенная разметка Spicy Lyrics. Наша подложка (_pcl) и построчные
    // тексты (Line/Static) сюда не считаются: их можно улучшить нейро-SL.
    function spHasLetterLyrics(id) {
        var lyrics = readSpCachedLyrics(id);
        if (!lyrics || lyrics._pcl === 1) return false;
        return String(lyrics.Type || '') === 'Syllable' && Array.isArray(lyrics.Content) && lyrics.Content.length > 0;
    }

    function spLyricsText(lyrics) {
        if (!lyrics) return '';
        var lines = [];
        var type = String(lyrics.Type || '');
        if (Array.isArray(lyrics.Content)) {
            for (var i = 0; i < lyrics.Content.length; i++) {
                var item = lyrics.Content[i] || {};
                if (type === 'Syllable') {
                    var syllables = item.Lead && Array.isArray(item.Lead.Syllables) ? item.Lead.Syllables : [];
                    var joined = '';
                    for (var j = 0; j < syllables.length; j++) joined += String((syllables[j] || {}).Text || '');
                    lines.push(joined);
                } else {
                    lines.push(String(item.Text || ''));
                }
            }
        } else if (Array.isArray(lyrics.Lines)) {
            for (var k = 0; k < lyrics.Lines.length; k++) lines.push(String((lyrics.Lines[k] || {}).Text || ''));
        }
        var out = [];
        for (var m = 0; m < lines.length; m++) {
            var text = lines[m].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            if (text) out.push(text);
        }
        return out.join('\n');
    }

    function hasLetterTimings(entry) {
        if (!entry || !Array.isArray(entry.letterLines) || !entry.letterLines.length) return false;
        var any = false;
        for (var i = 0; i < entry.letterLines.length; i++) {
            if (entry.letterLines[i] && entry.letterLines[i].length) { any = true; break; }
        }
        if (!any) return false;
        // После ручной правки текста старые буквы не подходят — такой текст надо разметить заново.
        try {
            return letterLinesMatch(parseLrc(entry.lrc || ''), entry.letterLines);
        } catch (e) {
            return true;
        }
    }

    function scheduleAutoNeuralSl(id, delayMs, attempt) {
        if (autoNeuralTimer) {
            clearTimeout(autoNeuralTimer);
            autoNeuralTimer = 0;
        }
        if (!autoSlEffective() || !id || !ownSettings.neuralAlignUrl) return;
        var delay = Number(delayMs);
        if (!isFinite(delay) || delay < 0) delay = 8000;
        var nextAttempt = Number(attempt) || 0;
        autoNeuralTimer = setTimeout(function () {
            autoNeuralTimer = 0;
            autoNeuralSlTick(String(id), nextAttempt);
        }, delay);
    }

    function autoNeuralSlTick(id, attempt) {
        if (!autoSlEffective() || !id) return;
        if (String(getTrackId(getTrack())) !== String(id)) return;
        if (autoNeuralTried[id]) return;
        if (hasLetterTimings(getEntry(id))) return;
        if (spHasLetterLyrics(id)) {
            log('авто-SL: у SP Lyrics уже есть буквенная разметка', id);
            return;
        }
        // В редакторе авто-SL не запускаем: он перезапишет несохранённый текст.
        if (busy || (overlayOpen && mode === 'edit')) {
            if (attempt < 12) setTimeout(function () { autoNeuralSlTick(id, attempt + 1); }, 5000);
            return;
        }
        autoNeuralSlRun(id, attempt || 0);
    }

    // Окна строк из LRC: сервер выровняет каждую строку локально, без дрейфа
    // глобального CTC-прохода по всей песне.
    function windowsFromParsed(parsed) {
        if (!parsed || !parsed.synced || !parsed.lines || !parsed.lines.length) return null;
        var wins = [];
        for (var i = 0; i < parsed.lines.length; i++) {
            var line = parsed.lines[i];
            if (line.time === null || line.time === undefined) return null;
            var start = Number(line.time);
            if (!isFinite(start)) return null;
            var end = line.endTime === null || line.endTime === undefined ? NaN : Number(line.endTime);
            if (!isFinite(end) || end <= start) {
                var next = parsed.lines[i + 1];
                var nextTime = next && next.time !== null && next.time !== undefined ? Number(next.time) : NaN;
                if (isFinite(nextTime) && nextTime > start) end = nextTime;
                else end = start + Math.max(1.5, String(line.text || '').length * 0.12);
            }
            wins.push({ start: start, end: end });
        }
        return wins;
    }

    // Окна из построчного кэша SP Lyrics. Годятся, только если строки текста
    // совпадают один в один с тем текстом, который отправляем на выравнивание.
    function spLineWindows(id, parsed) {
        var lyrics = readSpCachedLyrics(id);
        if (!lyrics || String(lyrics.Type || '') !== 'Line' || !Array.isArray(lyrics.Content)) return null;
        if (!parsed || !parsed.lines || lyrics.Content.length !== parsed.lines.length) return null;
        var wins = [];
        for (var i = 0; i < lyrics.Content.length; i++) {
            var item = lyrics.Content[i] || {};
            var text = String(item.Text || '').trim();
            var start = Number(item.StartTime);
            var end = Number(item.EndTime);
            if (!text || !isFinite(start) || !isFinite(end) || end <= start) return null;
            if (text !== String(parsed.lines[i].text || '').trim()) return null;
            wins.push({ start: start, end: end });
        }
        return wins.length ? wins : null;
    }

    // Текст для авто-разметки: сохранённый пользователем, затем кэш SP Lyrics
    // (построчный или статичный), затем LRCLIB.
    function autoNeuralSourceText(track, id, signal) {
        var entry = getEntry(id);
        if (entry && entry.lrc) {
            var saved = parseLrc(entry.lrc);
            if (saved.lines.length) {
                return Promise.resolve({ parsed: saved, source: 'сохранённый текст', windows: windowsFromParsed(saved) });
            }
        }
        var spText = spLyricsText(readSpCachedLyrics(id));
        if (spText) {
            var spParsed = parseLrc(spText);
            if (spParsed.lines.length) {
                return Promise.resolve({ parsed: spParsed, source: 'SP Lyrics', windows: spLineWindows(id, spParsed) });
            }
        }
        setStatus('Авто-SL: ищу текст на LRCLIB…', 0.05);
        return lrclibFind(track, signal).then(function (found) {
            var item = found && found.item;
            var text = item ? String(item.syncedLyrics || item.plainLyrics || '').trim() : '';
            if (text) {
                var parsed = parseLrc(normalizeLrcText(text));
                if (parsed.lines.length) {
                    return { parsed: parsed, source: 'LRCLIB', windows: windowsFromParsed(parsed) };
                }
            }
            return null;
        });
    }

    function autoNeuralErrorText(error) {
        var message = error && error.message ? String(error.message) : '';
        if (!message) return 'неизвестная ошибка';
        if (/failed to fetch|networkerror|load failed/i.test(message)) return 'ошибка сети';
        return message;
    }

    function autoNeuralSlRun(id, attempt) {
        var track = getTrack();
        if (!track || String(getTrackId(track)) !== String(id)) return;
        if (!autoSlEffective()) return;
        autoNeuralTried[id] = true;
        var ctl = new AbortController();
        abortCtl = ctl;
        var retry = false;
        setBusy(true);
        setStatus('Авто-SL: проверяю сервер…', 0.02);
        neuralServerAlive(ctl.signal).then(function (alive) {
            if (!alive) {
                if (!ctl.signal.aborted) {
                    log('авто-SL: нейро-сервер не отвечает', id);
                    if (!autoNeuralServerWarned) {
                        autoNeuralServerWarned = true;
                        notify('Авто-SL: нейро-сервер не отвечает. Запустите letter-aligner serve.', 'error');
                    }
                }
                retry = true;
                return null;
            }
            setStatus('Авто-SL: ищу текст…', 0.05);
            return autoNeuralSourceText(track, id, ctl.signal);
        }).then(function (found) {
            if (!found) {
                if (!ctl.signal.aborted && !retry) {
                    log('авто-SL: текста нет ни в сохранённом, ни в SP Lyrics, ни на LRCLIB', id);
                    // SP Lyrics мог ещё не дописать кэш — даём ему второй шанс.
                    if (spInfo.present && attempt < 1) retry = true;
                    else notify('Авто-SL: не нашёл текст для «' + titleOf(track) + '».');
                }
                return null;
            }
            setStatus('Авто-SL: готовлю аудио…', 0.15);
            return obtainNeuralAudio(track, null, ctl.signal, setStatus).then(function (audio) {
                setStatus('Авто-SL: размечаю по аудио…', 0.5);
                var plan = neuralBackingPlan(found.parsed, found.windows);
                var plain = plan ? plan.text : found.parsed.lines.map(function (line) { return line.text; }).join('\n');
                return neuralAlignRequest(audio.data, audio.mime, plain, ctl.signal, plan ? plan.windows : found.windows).then(function (result) {
                    if (spHasLetterLyrics(id)) {
                        log('авто-SL: SP Lyrics успел найти буквенный SL, не перезаписываю', id);
                        return;
                    }
                    var confidence = Number(result.confidence);
                    if (isFinite(confidence) && confidence < 0.5) {
                        log('авто-SL: низкая уверенность ' + confidence.toFixed(2) + ', пропускаю', id);
                        notify('Авто-SL: низкая уверенность разметки, пропустил «' + titleOf(track) + '».');
                        return;
                    }
                    applyNeuralTimings(track, id, found.parsed, result, { forceSave: true, quiet: true, plan: plan });
                    notify('Свои тексты: SL готов для «' + titleOf(track) + '»');
                    log('авто-SL: готово (' + found.source + ')', id);
                    if (overlayOpen && mode === 'view' && String(currentTrackId) === String(id)) renderView();
                });
            });
        }).catch(function (error) {
            if (error && error.name === 'AbortError') return;
            warn('авто-SL не удался', error);
            if (!(error && (error.noAudio || error.name === 'UserError'))) retry = true;
            if (!attempt) notify('Авто-SL не удался: ' + autoNeuralErrorText(error), 'error');
        }).finally(function () {
            if (abortCtl === ctl) abortCtl = null;
            setBusy(false);
            if (retry) {
                delete autoNeuralTried[id];
                if (attempt < 2 && autoSlEffective() && String(getTrackId(getTrack())) === String(id)) {
                    scheduleAutoNeuralSl(id, 90000, attempt + 1);
                }
            }
        });
    }

    // ------------------------------------------------------------------
    // Deepgram
    // ------------------------------------------------------------------

    function UserError(message) {
        this.name = 'UserError';
        this.message = message;
        this.stack = new Error(message).stack;
    }
    UserError.prototype = Object.create(Error.prototype);
    UserError.prototype.constructor = UserError;

    function noAudioError(message) {
        var err = new UserError(message);
        err.noAudio = true;
        return err;
    }

    function DeepgramError(status, message) {
        this.name = 'DeepgramError';
        this.status = status;
        this.message = message;
        this.stack = new Error(message).stack;
    }
    DeepgramError.prototype = Object.create(Error.prototype);
    DeepgramError.prototype.constructor = DeepgramError;

    function abortError() {
        try {
            return new DOMException('Отменено', 'AbortError');
        } catch (e) {
            var err = new Error('Отменено');
            err.name = 'AbortError';
            return err;
        }
    }

    function guessAudioMime(source, bytes) {
        var s = String(source || '').toLowerCase();
        var clean = s.split('?')[0].split('#')[0];
        var ext = clean.slice(clean.lastIndexOf('.') + 1);
        var map = {
            mp3: 'audio/mpeg',
            m4a: 'audio/mp4',
            aac: 'audio/aac',
            flac: 'audio/flac',
            ogg: 'audio/ogg',
            opus: 'audio/ogg',
            wav: 'audio/wav',
            webm: 'audio/webm',
            mp4: 'audio/mp4'
        };
        if (map[ext]) return map[ext];
        if (bytes && bytes.length) {
            var b = bytes;
            if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'audio/mpeg';
            if (b[0] === 0xff && (b[1] === 0xfb || b[1] === 0xf3 || b[1] === 0xf2)) return 'audio/mpeg';
            if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'audio/ogg';
            if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return 'audio/flac';
            if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return 'audio/wav';
            if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
            if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'audio/mp4';
        }
        return 'application/octet-stream';
    }

    function downloadAudio(url, signal, onProgress) {
        var ctl = new AbortController();
        var onAbort = function () { try { ctl.abort(); } catch (e) {} };
        if (signal) {
            if (signal.aborted) return Promise.reject(abortError());
            signal.addEventListener('abort', onAbort, { once: true });
        }
        var timer = setTimeout(function () {
            try {
                ctl.abort(new DOMException('Таймаут загрузки аудио', 'TimeoutError'));
            } catch (e) {
                try { ctl.abort(); } catch (e2) {}
            }
        }, 180000);

        return fetch(url, { signal: ctl.signal, credentials: 'omit', cache: 'no-store' }).then(function (response) {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            var type = (response.headers.get('content-type') || '').split(';')[0].trim();
            if (/^text\/html/i.test(type)) throw new Error('вместо аудио пришла HTML-страница');
            var total = Number(response.headers.get('content-length') || 0);
            if (!response.body || typeof response.body.getReader !== 'function') {
                return response.arrayBuffer().then(function (buffer) {
                    if (buffer.byteLength > MAX_AUDIO_BYTES) throw new Error('аудио больше 250 МБ');
                    var mime = type && !/octet-stream/i.test(type) ? type : guessAudioMime(url, new Uint8Array(buffer));
                    return { data: buffer, mime: mime };
                });
            }
            var reader = response.body.getReader();
            var chunks = [];
            var got = 0;
            function pump() {
                return reader.read().then(function (step) {
                    if (step.done) {
                        var out = new Uint8Array(got);
                        var offset = 0;
                        for (var i = 0; i < chunks.length; i++) {
                            out.set(chunks[i], offset);
                            offset += chunks[i].byteLength;
                        }
                        var mime = type && !/octet-stream/i.test(type) ? type : guessAudioMime(url, out);
                        return { data: out.buffer, mime: mime };
                    }
                    got += step.value.byteLength;
                    if (got > MAX_AUDIO_BYTES) {
                        try { ctl.abort(); } catch (e) {}
                        throw new Error('аудио больше 250 МБ');
                    }
                    chunks.push(step.value);
                    if (onProgress) onProgress(got, total);
                    return pump();
                });
            }
            return pump();
        }).finally(function () {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        });
    }

    function deepgramListen(options) {
        var params = new URLSearchParams();
        params.set('model', options.model || 'nova-3');
        if (options.language === 'multi') {
            if (options.model === 'nova-3') params.set('language', 'multi');
            else params.set('detect_language', 'true');
        } else {
            params.set('language', options.language || 'ru');
        }
        params.set('smart_format', 'true');
        params.set('punctuate', 'true');
        params.set('utterances', 'true');
        params.set('words', 'true');
        params.set('filler_words', 'false');
        params.set('diarize', 'false');
        var url = 'https://api.deepgram.com/v1/listen?' + params.toString();
        var headers = {
            'Authorization': 'Token ' + options.key,
            'Content-Type': options.contentType || 'application/octet-stream'
        };
        return fetch(url, {
            method: 'POST',
            headers: headers,
            body: options.body,
            signal: options.signal
        }).then(function (response) {
            return response.text().then(function (raw) {
                var json = null;
                try { json = raw ? JSON.parse(raw) : null; } catch (e) {}
                if (!response.ok) {
                    var msg = json && (json.err_msg || json.error || (json.error && json.error.message)) || raw.slice(0, 240) || ('HTTP ' + response.status);
                    throw new DeepgramError(response.status, msg);
                }
                if (!json) throw new DeepgramError(response.status, 'Deepgram вернул пустой ответ.');
                return json;
            });
        });
    }

    function recognize(track, file, signal, options) {
        var s = ownSettings;
        if (!s.deepgramApiKey) {
            return Promise.reject(new UserError('Не указан ключ Deepgram. Откройте настройки PulseSync → Аддоны → Свои тексты.'));
        }
        var request = { key: s.deepgramApiKey, model: s.deepgramModel, language: s.deepgramLanguage, signal: signal };

        function finish(json) {
            var result = deepgramToLrc(json, track, { pauseSec: s.linePause, maxChars: s.maxLineChars });
            if (options && options.skipDeepseek) return result;
            return enhanceWithDeepseek(result, track, signal);
        }

        if (file) {
            if (Number(file.size) > MAX_AUDIO_BYTES) {
                return Promise.reject(new UserError('Аудиофайл больше 250 МБ. Deepgram не примет такой файл.'));
            }
            setStatus('Читаю аудиофайл…', 0.05);
            return file.arrayBuffer().then(function (data) {
                if (data.byteLength > MAX_AUDIO_BYTES) throw new UserError('Аудиофайл больше 250 МБ. Deepgram не примет такой файл.');
                request.body = data;
                request.contentType = file.type || guessAudioMime(file.name, new Uint8Array(data));
                setStatus('Отправляю в Deepgram…', 0.4);
                return deepgramListen(request);
            }).then(function (json) {
                setStatus('Собираю строки…', 0.9);
                return finish(json);
            });
        }

        var currentId = getTrackId(getTrack());
        if (String(track.id) !== String(currentId)) {
            return Promise.reject(noAudioError('Этот трек сейчас не играет. Включите его снова или выберите аудиофайл.'));
        }
        var sourceEntity = getCurrentEntity();
        var sourceData = sourceEntity && sourceEntity.mediaSourceData && sourceEntity.mediaSourceData.data;
        var sourceReplaced = Boolean(sourceData && sourceData.pulseSyncReplacement);
        if (sourceData && !sourceReplaced && String(sourceData.transport || '').toLowerCase() === 'encraw') {
            setStatus('Расшифровываю аудио…', 0.02);
            return downloadEncrawAudio(track.id, sourceEntity, signal, setStatus).then(function (audio) {
                request.body = audio.data;
                request.contentType = audio.mime;
                setStatus('Отправляю в Deepgram…', 0.45);
                return deepgramListen(request);
            }).then(function (json) {
                setStatus('Собираю строки…', 0.9);
                return finish(json);
            });
        }
        setStatus('Ищу аудио в плеере…', 0.03);
        return resolveAudioUrls(track.id, signal).then(function (urls) {
            if (!urls.length) {
                throw noAudioError('Плеер не отдал ссылку на аудио. Скачайте трек и выберите аудиофайл в редакторе.');
            }
            var blobUrls = urls.filter(function (u) { return u.indexOf('blob:') === 0; });
            var httpUrls = urls.filter(function (u) { return /^https?:/i.test(u); });
            var ordered = blobUrls.concat(httpUrls);
            var bytes = null;
            var bytesMime = '';
            var usedUrl = '';

            function tryNext(index) {
                if (signal && signal.aborted) throw abortError();
                if (index >= ordered.length) return Promise.resolve(null);
                var url = ordered[index];
                setStatus('Скачиваю аудио…', 0.06);
                return downloadAudio(url, signal, function (got, total) {
                    var p = total > 0 ? 0.06 + 0.34 * Math.min(1, got / total) : 0.12;
                    setStatus('Скачиваю аудио… ' + fmtBytes(got) + (total ? ' из ' + fmtBytes(total) : ''), p);
                }).then(function (result) {
                    bytes = result.data;
                    bytesMime = result.mime || guessAudioMime(url, new Uint8Array(result.data.slice(0, 16)));
                    usedUrl = url;
                    return true;
                }).catch(function (error) {
                    if (error && error.name === 'AbortError') throw error;
                    log('не удалось скачать аудио', url.split('?')[0], error && error.message);
                    return tryNext(index + 1);
                });
            }

            return tryNext(0).then(function (ok) {
                if (ok && bytes) {
                    request.body = bytes;
                    request.contentType = bytesMime;
                    setStatus('Отправляю в Deepgram…', 0.42);
                    return deepgramListen(request);
                }
                if (httpUrls.length) {
                    request.body = JSON.stringify({ url: httpUrls[0] });
                    request.contentType = 'application/json';
                    setStatus('Передаю ссылку в Deepgram…', 0.2);
                    return deepgramListen(request);
                }
                throw noAudioError('Не удалось получить аудио. Скачайте трек и выберите аудиофайл в редакторе.');
            }).then(function (json) {
                setStatus('Собираю строки…', 0.9);
                log('Deepgram ответил через', usedUrl ? 'прямую загрузку' : 'ссылку');
                return finish(json);
            });
        });
    }

    function DeepseekError(status, message) {
        this.name = 'DeepseekError';
        this.status = status;
        this.message = message;
        this.stack = new Error(message).stack;
    }
    DeepseekError.prototype = Object.create(Error.prototype);
    DeepseekError.prototype.constructor = DeepseekError;

    function readableDeepseekError(error) {
        if (!error) return 'DeepSeek недоступен.';
        if (error.status === 401 || error.status === 403) return 'DeepSeek отклонил ключ.';
        if (error.status === 402) return 'DeepSeek: нужно пополнить баланс.';
        if (error.status === 429) return 'DeepSeek: превышен лимит запросов.';
        if (error.status === 400) return 'DeepSeek: неверный запрос.';
        if (error.status) return 'DeepSeek: HTTP ' + error.status + '.';
        var message = error.message || String(error);
        if (/failed to fetch|networkerror|load failed/i.test(message)) return 'DeepSeek недоступен: проверьте интернет и VPN.';
        return 'DeepSeek: ' + message;
    }

    function deepseekCorrect(text, track, signal) {
        var s = ownSettings;
        var title = fullTitleOf(track);
        var artists = artistsOf(track);
        var songLine = 'Песня: ' + title + (artists ? ' — ' + artists : '');
        var system = [
            'Ты корректор текста песен. Тебе дают черновик автоматического распознавания речи.',
            'Исправляй только явные ошибки распознавания: неверно услышанные слова, пунктуацию, заглавные буквы.',
            'Не переписывай смысл, не меняй порядок слов, не добавляй и не удаляй фразы и строки.',
            'Верни только исправленный текст одним абзацем, без переносов строк, без пояснений и без markdown.'
        ].join(' ');
        var body = {
            model: s.deepseekModel || 'deepseek-chat',
            temperature: 0.2,
            max_tokens: 4096,
            stream: false,
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: songLine + '\n\nЧерновик распознавания:\n' + text }
            ]
        };
        return fetch('https://api.deepseek.com/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + s.deepseekApiKey
            },
            body: JSON.stringify(body),
            signal: signal
        }).then(function (response) {
            return response.text().then(function (raw) {
                var json = null;
                try { json = raw ? JSON.parse(raw) : null; } catch (e) {}
                if (!response.ok) {
                    var msg = json && json.error && (json.error.message || json.error.code) || raw.slice(0, 200) || ('HTTP ' + response.status);
                    throw new DeepseekError(response.status, msg);
                }
                var content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
                if (typeof content !== 'string' || !content.trim()) {
                    throw new DeepseekError(response.status, 'DeepSeek вернул пустой ответ.');
                }
                return content.trim();
            });
        });
    }

    function enhanceWithDeepseek(result, track, signal) {
        var s = ownSettings;
        if (!result || !s.deepseekCheck || !s.deepseekApiKey) return Promise.resolve(result);
        var parsed = parseLrc(result.lrc);
        var draft = parsed.lines.map(function (l) { return l.text; }).join('\n');
        if (!draft) return Promise.resolve(result);
        setStatus('Проверяю текст через DeepSeek…', 0.94);
        return deepseekCorrect(draft, track, signal).then(function (corrected) {
            var enhanced = buildCorrectedResult(parsed, result.wordLines, corrected, {
                pauseSec: s.linePause,
                maxChars: s.maxLineChars,
                by: 'Deepgram + DeepSeek'
            });
            if (!enhanced) {
                result.warning = 'DeepSeek вернул текст, но сопоставить его со словами не удалось. Оставил вариант Deepgram.';
                return result;
            }
            enhanced.source = 'deepgram+deepseek';
            return enhanced;
        }).catch(function (error) {
            if (error && error.name === 'AbortError') throw error;
            warn('DeepSeek: проверка не удалась', error);
            result.warning = readableDeepseekError(error);
            return result;
        });
    }

    function readableError(error) {
        if (!error) return 'Неизвестная ошибка.';
        if (error.status === 401 || error.status === 403) return 'Deepgram отклонил ключ (HTTP ' + error.status + '). Проверьте API-ключ в настройках аддона.';
        if (error.status === 402) return 'Deepgram: нужно пополнить баланс или включить оплату (HTTP 402).';
        if (error.status === 429) return 'Deepgram: превышен лимит запросов (HTTP 429). Попробуйте позже.';
        if (error.status === 413) return 'Deepgram: аудиофайл слишком большой (HTTP 413).';
        if (error.status) return 'Deepgram: HTTP ' + error.status + (error.message ? ' — ' + error.message : '');
        if (error.name === 'AbortError') return 'Отменено.';
        var message = error.message || String(error);
        if (/failed to fetch|networkerror|load failed/i.test(message)) {
            return 'Не удалось связаться с Deepgram. Проверьте интернет и VPN. Если аддон только что включён, перезапустите PulseSync.';
        }
        return message;
    }

    function recognizeCurrent(file) {
        if (busy) return;
        if (mode !== 'edit') startEdit();
        if (!editTrack) {
            showToast('Нет трека для распознавания.');
            return;
        }
        if (!ownSettings.deepgramApiKey) {
            setStatus('Не указан ключ Deepgram. Настройки PulseSync → Аддоны → Свои тексты.', 0, true);
            return;
        }
        var existing = overlay && overlay.els.editor ? overlay.els.editor.value.trim() : '';
        if (!file && existing && !window.confirm('Заменить текущий текст результатом распознавания?')) return;

        var track = editTrack;
        var id = editTrackId;
        var ctl = new AbortController();
        abortCtl = ctl;
        setBusy(true);
        setStatus(file ? 'Готовлю файл…' : 'Готовлю распознавание…', 0.02);

        recognize(track, file, ctl.signal).then(function (result) {
            if (!overlay) return;
            var doneText = 'Готово: ' + result.lineCount + ' строк.' + (result.warning ? ' ' + result.warning : '');
            overlay.els.editor.value = result.lrc;
            editSource = result.source || 'deepgram';
            editDirty = true;
            editLetterLines = result.letterLines || null;
            if (ownSettings.autoSaveTranscription) {
                if (!putEntry(id, {
                    lrc: result.lrc,
                    wordLines: result.wordLines || null,
                    letterLines: result.letterLines || null,
                    title: fullTitleOf(track),
                    artists: artistsOf(track),
                    album: albumOf(track),
                    durationMs: durationMsOf(track),
                    source: result.source || 'deepgram',
                    updatedAt: Date.now()
                })) return;
                seedSpLyrics(id, parseLrc(result.lrc), result.wordLines, result.letterLines);
                editDirty = false;
                updateNativeSlot();
                updateFallbackButton();
                markNativeButton();
                setBusy(false);
                if (id === currentTrackId) renderView();
                else { closeOverlay(true); notify(doneText + ' Текст сохранён для «' + fullTitleOf(track) + '».', 'info'); return; }
                showToast(doneText + ' Текст сохранён.');
            } else {
                editWordLines = result.wordLines || null;
                renderPreview();
                setBusy(false);
                setStatus(doneText + ' Проверьте текст и нажмите «Сохранить».', 1, false);
                showToast('Текст распознан. Проверьте и сохраните.');
            }
        }).catch(function (error) {
            setBusy(false);
            if (error && error.name === 'AbortError') {
                setStatus('Отменено.', 0, false);
            } else {
                var message = readableError(error);
                setStatus(message, 1, true);
                warn('распознавание не удалось', error);
            }
        }).finally(function () {
            abortCtl = null;
            setBusy(false);
        });
    }

    function pickAudioFile() {
        var input = document.createElement('input');
        input.type = 'file';
        input.accept = 'audio/*,.mp3,.m4a,.aac,.flac,.ogg,.opus,.wav,.webm';
        input.style.display = 'none';
        input.addEventListener('change', function () {
            var file = input.files && input.files[0];
            if (file) recognizeCurrent(file);
            if (input.parentNode) input.parentNode.removeChild(input);
        });
        (document.body || document.documentElement).appendChild(input);
        input.click();
    }

    // ------------------------------------------------------------------
    // Служебные экраны
    // ------------------------------------------------------------------

    function maskedUrl(value) {
        try {
            var u = new URL(value);
            if (u.protocol === 'blob:') return 'blob:' + (u.origin || '');
            return u.origin + u.pathname;
        } catch (e) {
            return String(value || '').split('?')[0];
        }
    }

    function diagnosticsText() {
        var entity = getCurrentEntity();
        var urls = collectAudioUrls(entity);
        var spCache = scanSpCache();
        var key = ownSettings.deepgramApiKey;
        var mask = key ? (key.slice(0, 4) + '…' + key.slice(-4)) : '';
        var deepseekKey = ownSettings.deepseekApiKey;
        var deepseekMask = deepseekKey ? (deepseekKey.slice(0, 4) + '…' + deepseekKey.slice(-4)) : '';
        var data = {
            addon: ADDON_NAME,
            version: VERSION,
            pulsesyncApi: Boolean(api),
            playerReady: playerReady,
            track: currentTrack ? {
                id: currentTrackId,
                title: fullTitleOf(currentTrack),
                artists: artistsOf(currentTrack),
                lyricsAvailable: currentTrack.lyricsAvailable
            } : null,
            audio: {
                entity: Boolean(entity),
                mediaSourceType: entity && entity.mediaSourceData && entity.mediaSourceData.type || null,
                transport: entity && entity.mediaSourceData && entity.mediaSourceData.data && entity.mediaSourceData.data.transport || null,
                codec: entity && entity.mediaSourceData && entity.mediaSourceData.data && entity.mediaSourceData.data.codec || null,
                encrawKeyLength: encrawKey(entity).length,
                encrawUrls: entity && entity.mediaSourceData && entity.mediaSourceData.data && Array.isArray(entity.mediaSourceData.data.urls)
                    ? entity.mediaSourceData.data.urls.length : 0,
                urls: urls.map(maskedUrl)
            },
            settings: {
                deepgramKey: mask,
                model: ownSettings.deepgramModel,
                language: ownSettings.deepgramLanguage,
                linePause: ownSettings.linePause,
                maxLineChars: ownSettings.maxLineChars,
                autoNeuralSl: autoSlEffective(),
                showInSpLyrics: ownSettings.showInSpLyrics,
                deepseekKey: deepseekMask,
                deepseekModel: ownSettings.deepseekModel,
                deepseekCheck: ownSettings.deepseekCheck,
                neuralAlignUrl: ownSettings.neuralAlignUrl
            },
            spLyrics: {
                present: spInfo.present,
                cacheVersion: spCache.version,
                cachedEntries: spCache.entries.length,
                computedSig: computeSpSig(spInfo.raw),
                chosenSig: chooseSpSig(spCache)
            },
            storage: {
                tracks: Object.keys(store.tracks).length,
                bytes: (function () {
                    try { return JSON.stringify(store).length; } catch (e) { return 0; }
                })()
            }
        };
        try {
            return JSON.stringify(data, null, 2);
        } catch (e) {
            return 'Диагностика недоступна: ' + e.message;
        }
    }

    function renderInfo(title, text, actions) {
        if (!overlay) return;
        mode = 'diag';
        var els = overlay.els;
        els.view.hidden = false;
        els.edit.hidden = true;
        els.empty.hidden = true;
        els.lyrics.hidden = false;
        els.lyrics.innerHTML = '';
        var info = document.createElement('div');
        info.className = 'info';
        var h = document.createElement('h3');
        h.textContent = title;
        var pre = document.createElement('pre');
        pre.textContent = text;
        info.appendChild(h);
        info.appendChild(pre);
        els.lyrics.appendChild(info);
        resetActions();
        if (actions) {
            for (var i = 0; i < actions.length; i++) addAction(actions[i][0], actions[i][1], actions[i][2] || 'ghost');
        }
        addAction('back-view', 'Назад', 'ghost');
        addAction('close', 'Закрыть', 'ghost');
    }

    function showDiagnostics() {
        renderInfo('Диагностика', diagnosticsText(), [['copy-diagnostics', 'Копировать', 'primary']]);
    }

    function showSettingsHelp() {
        var text = [
            '1. Откройте PulseSync и перейдите в раздел «Аддоны».',
            '2. Найдите «Свои тексты» и откройте его настройки.',
            '3. Раздел Deepgram → «API-ключ Deepgram»: вставьте ключ.',
            '',
            'Ключ создаётся на console.deepgram.com: API Keys → Create Key.',
            'Ключ хранится в настройках аддона и отправляется только на api.deepgram.com.',
            '',
            'После сохранения ключа вернитесь к треку и нажмите «Распознать через Deepgram».'
        ].join('\n');
        renderInfo('Ключ Deepgram', text, [['copy-help', 'Копировать инструкцию', 'primary']]);
    }

    function copyText(text, okMessage) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(function () {
                showToast(okMessage || 'Скопировано.');
            }).catch(function () {
                showToast('Не удалось скопировать.');
            });
            return;
        }
        try {
            var area = document.createElement('textarea');
            area.value = text;
            area.style.position = 'fixed';
            area.style.opacity = '0';
            (document.body || document.documentElement).appendChild(area);
            area.select();
            document.execCommand('copy');
            if (area.parentNode) area.parentNode.removeChild(area);
            showToast(okMessage || 'Скопировано.');
        } catch (e) {
            showToast('Не удалось скопировать.');
        }
    }

    // ------------------------------------------------------------------
    // Overlay
    // ------------------------------------------------------------------

    function openOverlay() {
        ensureOverlay();
        if (!overlay) return;
        var parent = document.fullscreenElement || document.body || document.documentElement;
        if (overlay.host.parentNode !== parent) parent.appendChild(overlay.host);
        overlay.host.hidden = false;
        overlayOpen = true;
        overlay.els.toast.hidden = true;
        renderView();
        startTicker();
        setTimeout(function () {
            try {
                try { overlay.els.panel.focus({ preventScroll: true }); }
                catch (e) { overlay.els.panel.focus(); }
            } catch (e) {}
        }, 0);
    }

    function closeOverlay(force) {
        if (!overlay || !overlayOpen) return;
        if (!force) {
            if (mode === 'edit' && editDirty && !window.confirm('Закрыть без сохранения?')) return;
            if (busy) {
                if (!window.confirm('Распознавание ещё идёт. Отменить и закрыть?')) return;
            }
        }
        if (busy && abortCtl) {
            try { abortCtl.abort(); } catch (e) {}
        }
        setBusy(false);
        overlayOpen = false;
        if (overlay.els.toast) overlay.els.toast.hidden = true;
        if (overlay.host) overlay.host.hidden = true;
        stopTicker();
        mode = 'view';
        editDirty = false;
        if (autoSlEffective()) scheduleAutoNeuralSl(currentTrackId);
    }

    function toggleOverlay() {
        if (overlayOpen) closeOverlay(false);
        else openOverlay();
    }

    function showToast(message) {
        if (!overlay) return;
        var toast = overlay.els.toast;
        if (!toast) return;
        toast.textContent = message;
        toast.hidden = false;
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            toast.hidden = true;
            toastTimer = 0;
        }, 3500);
    }

    function handleAction(action, el, event) {
        if (!action) return;
        switch (action) {
            case 'close':
                if (event) { event.preventDefault(); }
                closeOverlay(false);
                break;
            case 'backdrop':
                if (mode === 'view' || mode === 'diag' || mode === 'help') closeOverlay(false);
                break;
            case 'edit':
                startEdit();
                break;
            case 'save':
                saveEdit();
                break;
            case 'cancel':
                cancelEdit();
                break;
            case 'delete':
                confirmDelete();
                break;
            case 'recognize':
                recognizeCurrent(null);
                break;
            case 'find-lyrics':
                findLyricsOnline();
                break;
            case 'find-azlyrics':
                findAzLyricsOnline();
                break;
            case 'azlyrics-url':
                azlyricsFromUrl();
                break;
            case 'deepseek-check':
                deepseekCheckText();
                break;
            case 'align-audio':
                alignTextToAudio(null);
                break;
            case 'align-file':
                pickAlignAudioFile();
                break;
            case 'neural-align':
                neuralAlignFromEditor(null);
                break;
            case 'neural-file':
                pickNeuralAudioFile();
                break;
            case 'toggle-auto-sl':
                toggleAutoSl();
                break;
            case 'neural-sl':
                neuralAlignFromScratch();
                break;
            case 'file':
                pickAudioFile();
                break;
            case 'import':
                importLrcFile();
                break;
            case 'export':
                exportLrc();
                break;
            case 'clipboard':
                pasteFromClipboard();
                break;
            case 'insert-time':
                insertCurrentTime();
                break;
            case 'make-lrc':
                makeLrc();
                break;
            case 'toggle-sync':
                syncMode = !syncMode;
                updateSyncToggle();
                setStatus(syncMode ? 'Клик по строке в предпросмотре ставит текущее время.' : 'Разметка по клику выключена.', 0, false);
                break;
            case 'toggle-play':
                togglePlayback();
                break;
            case 'seek-back':
                nudgePlayback(-5);
                break;
            case 'seek-fwd':
                nudgePlayback(5);
                break;
            case 'cancel-busy':
                if (abortCtl) {
                    try { abortCtl.abort(); } catch (e) {}
                    setStatus('Отмена…', 0, false);
                }
                break;
            case 'open-sp':
                openInSpLyrics();
                break;
            case 'diagnostics':
                showDiagnostics();
                break;
            case 'instruction':
                openLetterAlignIntro();
                break;
            case 'copy-diagnostics':
                copyText(diagnosticsText(), 'Диагностика скопирована.');
                break;
            case 'settings-help':
                showSettingsHelp();
                break;
            case 'copy-help':
                copyText('PulseSync → Аддоны → Свои тексты → Настройки → Deepgram → API-ключ. Ключ: console.deepgram.com → API Keys.', 'Инструкция скопирована.');
                break;
            case 'back-view':
                renderView();
                break;
            default:
                break;
        }
    }

    function isSpOpen() {
        var host = document.getElementById('SpicyLyricsHost');
        if (!host || !host.isConnected) return false;
        try {
            if (host.classList && host.classList.contains('Visible')) return true;
        } catch (e) {}
        return false;
    }

    function openInSpLyrics() {
        if (!currentTrackId) return;
        var entry = getEntry(currentTrackId);
        if (!entry) {
            showToast('Сначала добавьте текст.');
            return;
        }
        seedSpLyrics(currentTrackId, parseLrc(entry.lrc), entry.wordLines, entry.letterLines);
        closeOverlay(true);
        setTimeout(function () {
            if (isSpOpen()) {
                notify('SP Lyrics уже открыт. Если текст не обновился, перезагрузите страницу (Ctrl+R) или откройте «Свои тексты».', 'info');
                return;
            }
            var spButton = findInjectedButton('SP Lyrics') ||
                document.querySelector('button[data-pulsesync-addon-player-button][aria-label*="SP Lyrics"]');
            var nativeButton = document.querySelector('[data-test-id="PLAYERBAR_DESKTOP_SYNC_LYRICS_BUTTON"]') ||
                document.querySelector('[data-test-id="SYNC_LYRICS_BUTTON"]');
            var target = spButton || nativeButton;
            if (!target) {
                notify('Кнопка SP Lyrics не найдена. Откройте текст кнопкой в плеере.', 'error');
                return;
            }
            if (target.disabled) target.disabled = false;
            target.removeAttribute('aria-disabled');
            target.removeAttribute('data-disabled');
            target.click();
            setTimeout(function () {
                var host = document.getElementById('SpicyLyricsHost');
                if (host && /Текст не найден/i.test(host.textContent || '')) {
                    notify('SP Lyrics закэшировал отсутствие текста. Перезагрузите страницу (Ctrl+R) или откройте «Свои тексты».', 'info');
                }
            }, 1600);
        }, 120);
    }

    // ------------------------------------------------------------------
    // Запуск
    // ------------------------------------------------------------------

    function isEditorFocused() {
        if (!overlay || !overlay.shadow || !overlay.els || !overlay.els.editor) return false;
        try {
            return overlay.shadow.activeElement === overlay.els.editor;
        } catch (e) {
            return false;
        }
    }

    function eventTargetsEditable(event) {
        var path = [];
        try {
            path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
        } catch (e) {
            path = [event.target];
        }
        for (var i = 0; i < path.length; i++) {
            var node = path[i];
            if (!node || !node.tagName) continue;
            var tag = String(node.tagName).toUpperCase();
            if (tag === 'INPUT' || tag === 'TEXTAREA' || node.isContentEditable) return true;
        }
        return isEditorFocused();
    }

    function blockPageHotkeys(event) {
        if (!overlayOpen || mode !== 'edit' || !isEditorFocused()) return;
        if (event.key === 'Escape') return;
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') return;
        event.stopPropagation();
    }

    function installHotkey() {
        window.addEventListener('keydown', blockPageHotkeys, true);
        window.addEventListener('keyup', blockPageHotkeys, true);
        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && overlayOpen) {
                event.preventDefault();
                event.stopPropagation();
                closeOverlay(false);
                return;
            }
            if (!event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey) return;
            if (String(event.key).toLowerCase() !== 'l') return;
            if (eventTargetsEditable(event)) return;
            event.preventDefault();
            toggleOverlay();
        }, true);
    }

    function revive() {
        ensureNativeSlot();
        ensureFallbackButton();
        markNativeButton();
        var parent = document.fullscreenElement || document.body || document.documentElement;
        if (overlay && overlay.host && !overlay.host.isConnected) parent.appendChild(overlay.host);
        if (intro && intro.host && !intro.host.isConnected) parent.appendChild(intro.host);
        scheduleLetterAlignIntro();
    }

    function destroy() {
        if (overlay && overlay.host && overlay.host.parentNode) overlay.host.parentNode.removeChild(overlay.host);
        if (introTimer) clearTimeout(introTimer);
        introTimer = 0;
        if (intro && intro.host && intro.host.parentNode) intro.host.parentNode.removeChild(intro.host);
        intro = null;
        var slot = document.getElementById(SLOT_SPAN_ID);
        if (slot && slot.parentNode) slot.parentNode.removeChild(slot);
        var fallback = document.querySelector('.pcl-fallback-btn, .pcl-floating-btn');
        if (fallback && fallback.parentNode) fallback.parentNode.removeChild(fallback);
        stopTicker();
        for (var i = 0; i < intervals.length; i++) clearInterval(intervals[i]);
        intervals = [];
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = 0;
        if (busyTimer) clearInterval(busyTimer);
        busyTimer = 0;
        busy = false;
        overlay = null;
        overlayOpen = false;
        api = null;
    }

    function patchOldOverlay() {
        var host = document.getElementById('pcl-overlay-host');
        if (!host || !host.shadowRoot) return;
        var sr = host.shadowRoot;
        if (!sr.querySelector('#pcl-hotfix-style')) {
            var fix = document.createElement('style');
            fix.id = 'pcl-hotfix-style';
            fix.textContent = '[hidden]{display:none!important;} .panel{overflow:hidden;}';
            sr.appendChild(fix);
        }
        var panel = sr.querySelector('.panel');
        if (panel) panel.scrollTop = 0;
    }

    function boot() {
        if (window.__pclAddon && window.__pclAddon.version === VERSION) {
            try { patchOldOverlay(); } catch (e) {}
            try { window.__pclAddon.revive(); } catch (e) {}
            return;
        }
        if (window.__pclAddon && typeof window.__pclAddon.destroy === 'function') {
            try { window.__pclAddon.destroy(); } catch (e) {}
        }
        window.__pclAddon = {
            version: VERSION,
            revive: revive,
            destroy: destroy,
            open: openOverlay,
            close: function () { closeOverlay(true); },
            diagnostics: diagnosticsText,
            instruction: openLetterAlignIntro,
            settings: function () { return readOwnSettings(); },
            seedSp: function (trackId) {
                var entry = getEntry(trackId || currentTrackId);
                return entry ? seedSpLyrics(trackId || currentTrackId, parseLrc(entry.lrc), entry.wordLines, entry.letterLines) : false;
            },
            _test: {
                parseLrc: parseLrc,
                toLrc: toLrc,
                buildLinesFromWords: buildLinesFromWords,
                deepgramToLrc: deepgramToLrc,
                fnv1a: fnv1a,
                computeSpSig: computeSpSig,
                spLyricsFromParsed: spLyricsFromParsed,
                wordLinesFromParsed: wordLinesFromParsed,
                mergeWordLines: mergeWordLines,
                cloneWordLines: cloneWordLines,
                synthesizeWords: synthesizeWords,
                normalizeWord: normalizeWord,
                timedCorrectedWords: timedCorrectedWords,
                buildCorrectedResult: buildCorrectedResult,
                splitStaticText: splitStaticText,
                scoreLrclibResult: scoreLrclibResult,
                azSlug: azSlug,
                azArtistCandidates: azArtistCandidates,
                azTitleKey: azTitleKey,
                matchAzSong: matchAzSong,
                parseAzArtistLinks: parseAzArtistLinks,
                parseAzLyricsHtml: parseAzLyricsHtml,
                alignParsedToWordLines: alignParsedToWordLines,
                neuralTimings: neuralTimings,
                readSpCachedLyrics: readSpCachedLyrics,
                spHasLetterLyrics: spHasLetterLyrics,
                spLyricsText: spLyricsText,
                hasLetterTimings: hasLetterTimings,
                windowsFromParsed: windowsFromParsed,
                spLineWindows: spLineWindows,
                spNudgeWithSettings: spNudgeWithSettings,
                letterLinesMatch: letterLinesMatch,
                spLyricsFromLetterLines: spLyricsFromLetterLines,
                decryptAesCtr: decryptAesCtr,
                encrawMime: encrawMime,
                encrawUrlFromData: encrawUrlFromData
            }
        };

        loadStore();
        readOwnSettings();
        installHotkey();
        installSpClickSeeder();
        startEnsureLoop();
        waitForApi();
        scheduleLetterAlignIntro();

        var footerWatch = new MutationObserver(function () {
            var now = Date.now();
            if (now - spFooterLast < 500) return;
            spFooterLast = now;
            patchSpFooter();
        });
        try {
            footerWatch.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
        } catch (e) {}
        intervals.push(setInterval(function () {
            readOwnSettings();
            syncSpSetting();
            if (!spInfo.present) readSpSettings();
            patchSpFooter();
            if (currentTrackId && getEntry(currentTrackId) && Date.now() - lastSeed.at > 12 * 60 * 60 * 1000) {
                var periodicEntry = getEntry(currentTrackId);
                try { seedSpLyrics(currentTrackId, parseLrc(periodicEntry.lrc), periodicEntry.wordLines, periodicEntry.letterLines); } catch (e) {}
            }
        }, 10000));

        console.info('[Свои тексты] аддон запущен, версия ' + VERSION);
    }

    boot();
})();
