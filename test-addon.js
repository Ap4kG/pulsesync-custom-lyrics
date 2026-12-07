/* Тесты чистых функций аддона. Запуск: node test-addon.js */
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');

class FakeEl {
    constructor(tag) {
        this.tagName = String(tag || 'div').toUpperCase();
        this.style = {};
        this.attrs = {};
        this.children = [];
        this.dataset = {};
        this.hidden = false;
        this.isConnected = true;
        this.parentNode = null;
        this.textContent = '';
        this.innerHTML = '';
        this.classList = {
            add() {},
            remove() {},
            toggle() {},
            contains() { return false; }
        };
    }
    setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k === 'id') this.id = String(v);
        if (k.indexOf('data-') === 0) {
            const key = k.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase());
            this.dataset[key] = String(v);
        }
    }
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; }
    removeAttribute(k) { delete this.attrs[k]; }
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
    insertBefore(c, ref) {
        const i = this.children.indexOf(ref);
        if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c);
        c.parentNode = this;
        return c;
    }
    removeChild(c) {
        const i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
        c.parentNode = null;
        return c;
    }
    addEventListener() {}
    removeEventListener() {}
    querySelectorAll() { return []; }
    querySelector() { return null; }
    focus() {}
    contains() { return false; }
    scrollTo() {}
}

const elements = new Map();
const document = {
    body: new FakeEl('body'),
    documentElement: new FakeEl('html'),
    head: new FakeEl('head'),
    fullscreenElement: null,
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) {
        const el = new FakeEl(tag);
        return el;
    },
    getElementById(id) { return elements.get(id) || null; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
};
// Настоящий DOM регистрирует id при вставке; для теста — при создании id.
const origCreate = document.createElement;
document.createElement = function (tag) {
    const el = origCreate(tag);
    const setAttr = el.setAttribute.bind(el);
    el.setAttribute = function (k, v) {
        setAttr(k, v);
        if (k === 'id') elements.set(String(v), el);
    };
    if (el.attrs.id) elements.set(el.attrs.id, el);
    return el;
};

const localMap = new Map();
const localStorage = {
    get length() { return localMap.size; },
    key(i) { return Array.from(localMap.keys())[i] ?? null; },
    getItem(k) { return localMap.has(k) ? localMap.get(k) : null; },
    setItem(k, v) { localMap.set(String(k), String(v)); },
    removeItem(k) { localMap.delete(k); }
};

const MutationObserver = class {
    constructor() {}
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
};

const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 16),
    cancelAnimationFrame: (id) => clearTimeout(id),
    URL,
    URLSearchParams,
    AbortController,
    Blob,
    Uint8Array,
    ArrayBuffer,
    Math,
    JSON,
    Date,
    String,
    Number,
    Boolean,
    Object,
    Array,
    Promise,
    Error,
    DOMException: global.DOMException,
    localStorage,
    crypto: globalThis.crypto,
    document,
    MutationObserver,
    Element: FakeEl,
    NodeFilter: { SHOW_TEXT: 4 },
    navigator: {},
    location: { href: 'music-application://desktop/' }
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.window.location = sandbox.location;
sandbox.addEventListener = function () {};
sandbox.removeEventListener = function () {};

const code = fs.readFileSync('script.js', 'utf8');
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'script.js' });

const addon = sandbox.window.__pclAddon;
assert(addon && addon._test, 'Аддон не инициализировался');

const t = addon._test;

// FNV и подпись SP Lyrics: в сигнатуре только хэш встроенного ключа Spicy
assert.strictEqual(t.fnv1a(':'), 'hhsact');
assert.strictEqual(t.computeSpSig({}), 'spicy,lrclibWord,yandexSynced,lrclibSynced,yandexPlain,lrclibPlain|1pxfi69|hhsact');
assert.strictEqual(
    t.computeSpSig({ sourceOrder: { value: 'yandexFirst' }, useLrclib: { value: false } }),
    'yandexSynced,spicy,yandexPlain|1pxfi69|hhsact'
);

// LRC: метаданные, несколько меток времени, offset
const sample = [
    '[ti:Тест]',
    '[ar:Артист]',
    '[al:Альбом]',
    '[offset:-500]',
    '[00:01.00]Первая строка',
    '[00:05.50][00:10.00]Повтор',
    '[00:15]',
    'просто строка без времени'
].join('\n');
const parsed = t.parseLrc(sample);
assert.strictEqual(parsed.synced, true);
assert.strictEqual(parsed.meta.ti, 'Тест');
assert.strictEqual(parsed.lines.length, 3);
assert.strictEqual(parsed.lines[0].text, 'Первая строка');
assert(Math.abs(parsed.lines[0].time - 1.5) < 0.001, 'offset должен прибавлять 0.5 с');
assert.strictEqual(parsed.lines[2].text, 'Повтор');
assert.strictEqual(parsed.lines[1].endTime, parsed.lines[2].time);

// LRC без таймингов
const plain = t.parseLrc('Строка один\n\nСтрока два');
assert.strictEqual(plain.synced, false);
assert.strictEqual(plain.lines.length, 2);

// Генерация LRC и обратный разбор
const generated = t.toLrc({
    synced: true,
    meta: { ti: 'Название', ar: 'Исполнитель', al: 'Альбом', by: 'Deepgram' },
    lines: [
        { time: 1.25, endTime: 4, text: 'Первая' },
        { time: 5, endTime: 8, text: 'Вторая' }
    ]
});
const reparsed = t.parseLrc(generated);
assert.strictEqual(reparsed.synced, true);
assert.strictEqual(reparsed.lines.length, 2);
assert(Math.abs(reparsed.lines[0].time - 1.25) < 0.001);

// Улучшенный LRC: теги слов внутри строки
const wordLrc = '[00:10.00]<00:10.00>Привет <00:10.50>как <00:11.00>дела';
const wparsed = t.parseLrc(wordLrc);
assert.strictEqual(wparsed.synced, true);
assert.strictEqual(wparsed.lines[0].text, 'Привет как дела');
assert(wparsed.lines[0].words && wparsed.lines[0].words.length === 3, 'теги слов должны разобраться');
assert(Math.abs(wparsed.lines[0].words[0].start - 10) < 0.001);
assert(Math.abs(wparsed.lines[0].words[2].start - 11) < 0.001);
const wl = t.wordLinesFromParsed(wparsed);
assert(wl && wl.length === 1 && wl[0].words.length === 3);

// Слияние сохранённых слов с изменённым текстом
const mergedSame = t.mergeWordLines(wparsed, wl);
assert(mergedSame && mergedSame[0].words.length === 3 && mergedSame[0].words[0].text === 'Привет');
const changedParsed = t.parseLrc('[00:10.00]Совсем другой текст');
const mergedChanged = t.mergeWordLines(changedParsed, wl);
assert(mergedChanged && mergedChanged.length === 1 && mergedChanged[0].words.length === 3, 'изменённая строка должна получить синтетические слова');
assert.strictEqual(mergedChanged[0].words[0].text, 'Совсем');

// Клон для редактора: правки не должны менять сохранённые данные
const cloned = t.cloneWordLines(wl);
cloned[0].time = 99;
cloned[0].words[0].start = 99;
assert.strictEqual(wl[0].time, 10);
assert.strictEqual(wl[0].words[0].start, 10);

// Разбивка слов Deepgram
const words = [
    { word: 'привет', start: 0.5, end: 1.0, punctuated_word: 'Привет' },
    { word: 'как', start: 1.1, end: 1.2, punctuated_word: 'как' },
    { word: 'дела', start: 1.25, end: 1.6, punctuated_word: 'дела' },
    { word: 'я', start: 3.5, end: 3.6, punctuated_word: 'я' },
    { word: 'вернулся', start: 3.7, end: 4.3, punctuated_word: 'вернулся.' },
    { word: 'и', start: 4.4, end: 4.5, punctuated_word: 'И' },
    { word: 'снова', start: 4.6, end: 5.0, punctuated_word: 'снова' }
];
const built = t.buildLinesFromWords(words, { pauseSec: 0.8, maxChars: 70 });
assert(built.length >= 3, 'должно быть минимум 3 строки, получено ' + built.length);
assert.strictEqual(built[0].text, 'Привет как дела');
assert(built[1].text.indexOf('вернулся') >= 0, built[1].text);

// Полный ответ Deepgram
const fake = {
    results: {
        channels: [{
            alternatives: [{
                transcript: 'Привет как дела. Я вернулся и снова тут.',
                words: words
            }]
        }]
    }
};
const deep = t.deepgramToLrc(fake, { title: 'Песня', artists: [{ name: 'Артист' }], albums: [{ title: 'Альбом' }] }, { pauseSec: 0.8, maxChars: 70 });
assert(deep.synced, 'Deepgram-результат должен быть синхронизированным');
assert(deep.lineCount >= 3);
assert(deep.lrc.indexOf('[ti:Песня]') === 0);
assert(deep.lrc.indexOf('[00:00.50]') > 0);
assert(Array.isArray(deep.wordLines), 'Deepgram должен отдавать по-словные тайминги');
assert.strictEqual(deep.wordLines.length, deep.lineCount);
assert.strictEqual(
    deep.wordLines[0].words.map((w) => w.text).join('|'),
    'Привет|как|дела'
);
assert(Math.abs(deep.wordLines[0].words[1].start - 1.1) < 0.001);

// Формат для SP Lyrics: строки с словами -> Syllable (пословная анимация SPL)
const sp = t.spLyricsFromParsed(parsed);
assert.strictEqual(sp.Type, 'Syllable');
assert.strictEqual(sp._pcl, 1);
assert.strictEqual(sp.Content.length, parsed.lines.length);
assert(sp.Content[0].Lead, 'у строки должен быть Lead');
assert(sp.Content[0].Lead.StartTime < sp.Content[0].Lead.EndTime);
assert.strictEqual(sp.Content[0].Lead.Syllables[0].Text, 'Первая');
const spWords = t.spLyricsFromParsed(wparsed, wl);
assert.strictEqual(spWords.Type, 'Syllable');
assert.strictEqual(spWords.Content[0].Lead.Syllables.length, 3);
assert.strictEqual(spWords.Content[0].Lead.Syllables[0].Text, 'Привет');
assert(Math.abs(spWords.Content[0].Lead.Syllables[2].StartTime - 11) < 0.001);
const spStatic = t.spLyricsFromParsed(plain);
assert.strictEqual(spStatic.Type, 'Static');

// Разбивка по предложениям, даже если пауза маленькая
const sentenceWords = [
    { word: 'раз', start: 0, end: 0.2, punctuated_word: 'Раз' },
    { word: 'два', start: 0.25, end: 0.4, punctuated_word: 'два.' },
    { word: 'три', start: 0.5, end: 0.7, punctuated_word: 'Три' },
    { word: 'четыре', start: 0.75, end: 0.9, punctuated_word: 'четыре.' }
];
const sentences = t.buildLinesFromWords(sentenceWords, { pauseSec: 0.8, maxChars: 70 });
assert.strictEqual(sentences.length, 2);
assert.strictEqual(sentences[0].text, 'Раз два.');
assert.strictEqual(sentences[1].text, 'Три четыре.');

// Исправленный DeepSeek текст: выравнивание по исходным словам и таймингам
assert.strictEqual(t.normalizeWord('Ёлка!'), 'елка');
const origWordLines = [
    {
        time: 1, endTime: 2, text: 'Привет как дела',
        words: [
            { text: 'Привет', start: 1.0, end: 1.2 },
            { text: 'как', start: 1.25, end: 1.4 },
            { text: 'дела', start: 1.45, end: 1.8 }
        ]
    },
    {
        time: 3.2, endTime: 4.2, text: 'Я вернулся',
        words: [
            { text: 'Я', start: 3.2, end: 3.3 },
            { text: 'вернулся', start: 3.35, end: 3.9 }
        ]
    }
];
const origParsed = t.parseLrc('[00:01.00]Привет как дела\n[00:03.20]Я вернулся');
const corrected = t.buildCorrectedResult(origParsed, origWordLines, 'Привет, как дела? Я вернулся домой.', {
    pauseSec: 0.8, maxChars: 70, by: 'DeepSeek'
});
assert(corrected && corrected.synced, 'исправленный текст должен остаться синхронизированным');
const correctedParsed = t.parseLrc(corrected.lrc);
assert.strictEqual(correctedParsed.lines[0].text, 'Привет, как дела?');
assert.strictEqual(correctedParsed.lines[1].text, 'Я вернулся домой.');
assert(Math.abs(corrected.wordLines[0].words[0].start - 1.0) < 0.001);
assert(Math.abs(corrected.wordLines[1].time - 3.2) < 0.001);
assert(corrected.wordLines && corrected.wordLines.length === 2);

// Статичный текст после DeepSeek делится по предложениям
const staticCorrected = t.buildCorrectedResult(t.parseLrc('Привет как дела'), null, 'Привет, как дела? Я вернулся.', { maxChars: 70, by: 'DeepSeek' });
assert(staticCorrected && !staticCorrected.synced);
assert.strictEqual(staticCorrected.lineCount, 2);

// Оценка результатов LRCLIB
const lrTrack = { title: 'Песня', artists: [{ name: 'Артист' }], durationMs: 180000 };
assert(t.scoreLrclibResult({ trackName: 'Песня', artistName: 'Артист', duration: 180, syncedLyrics: '[00:01.00]x' }, lrTrack) >= 17);
assert(t.scoreLrclibResult({ trackName: 'Другая', artistName: 'Артист', duration: 180, syncedLyrics: '[00:01.00]x' }, lrTrack) === -1);
assert(t.scoreLrclibResult({ trackName: 'Песня', artistName: 'Артист', duration: 300, plainLyrics: 'x' }, lrTrack) <= 8);

// AZLyrics: транслитерация, поиск ссылки и разбор текста
assert.strictEqual(t.azSlug('Слава КПСС'), 'slavakpss');
assert.strictEqual(t.azSlug('The Weeknd'), 'weeknd');
assert.strictEqual(t.azTitleKey('Детство Лапы'), 'детство лапы');
const azTrack = { title: 'Детство лапы', artists: [{ name: 'Слава КПСС' }] };
const azCandidates = t.azArtistCandidates(azTrack);
assert(azCandidates.length >= 1);
assert.strictEqual(azCandidates[0].slug, 'slavakpss');
assert.strictEqual(azCandidates[0].letter, 's');
const azMatch = t.matchAzSong([
    { url: 'https://www.azlyrics.com/lyrics/slavakpss/1.html', text: 'Другая песня' },
    { url: 'https://www.azlyrics.com/lyrics/slavakpss/1929130.html', text: 'Детство Лапы' }
], azTrack);
assert(azMatch && azMatch.text === 'Детство Лапы');
const azMass = t.matchAzSong([
    { url: 'https://www.azlyrics.com/lyrics/slavakpss/1929134.html', text: 'Массаж Йони' }
], { title: 'Массаж йони', artists: [{ name: 'Слава КПСС' }] });
assert(azMass && azMass.url.indexOf('1929134') >= 0);
const azLinks = t.parseAzArtistLinks(
    '<a href="/lyrics/slavakpss/1929130.html">Детство Лапы</a><a href="/lyrics/other/1.html">Чужое</a>',
    'slavakpss'
);
assert.strictEqual(azLinks.length, 1);
assert.strictEqual(azLinks[0].url, 'https://www.azlyrics.com/lyrics/slavakpss/1929130.html');
const azHtml = '<div class="lyricsh"><h2><a href="//www.azlyrics.com/s/slavakpss.html"><b>Slava KPSS Lyrics</b></a></h2></div>' +
    '<div class="ringtone"><span id="cf_text_top"></span></div>' +
    '<b>"Детство Лапы"</b><br><br><div>' +
    '<!-- notice -->' +
    'Ей (Е-е-е-е)<br>Ей (А-а-а-а)<br><br>Tom &amp; Jerry<br>' +
    '</div><div class="footer">не текст</div>';
assert.strictEqual(t.parseAzLyricsHtml(azHtml), 'Ей (Е-е-е-е)\nЕй (А-а-а-а)\n\nTom & Jerry');
assert.strictEqual(t.parseAzLyricsHtml('<html>Just a moment...</html>'), '');

// Таймкоды для готового текста по словам Deepgram
const dgWordLines = [
    {
        time: 1, endTime: 2, words: [
            { text: 'Привет', start: 1.0, end: 1.2 },
            { text: 'как', start: 1.25, end: 1.4 },
            { text: 'дела', start: 1.45, end: 1.8 }
        ]
    },
    {
        time: 3.2, endTime: 4.2, words: [
            { text: 'Я', start: 3.2, end: 3.3 },
            { text: 'вернулся', start: 3.35, end: 3.9 },
            { text: 'домой', start: 3.95, end: 4.2 }
        ]
    }
];
const plainForAlign = t.parseLrc('Привет, как дела?\nЯ вернулся домой.');
const aligned = t.alignParsedToWordLines(plainForAlign, dgWordLines, { by: 'Deepgram' });
assert(aligned && aligned.lineCount === 2, 'текст не сопоставился с таймингами');
const alignedParsed = t.parseLrc(aligned.lrc);
assert.strictEqual(alignedParsed.lines[0].text, 'Привет, как дела?');
assert.strictEqual(alignedParsed.lines[1].text, 'Я вернулся домой.');
assert(Math.abs(aligned.wordLines[0].time - 1.0) < 0.001);
assert(Math.abs(aligned.wordLines[1].time - 3.2) < 0.001);
assert.strictEqual(aligned.wordLines[0].words.length, 3);
assert.strictEqual(aligned.wordLines[0].words[0].text, 'Привет,');
const badAligned = t.alignParsedToWordLines(t.parseLrc('Совсем другой текст без совпадений'), dgWordLines, {});
assert.strictEqual(badAligned, null);

// LCS: длинная вставка не сбивает сопоставление
const lcsWords = [];
for (let i = 0; i < 30; i++) lcsWords.push({ text: 'слово' + i, start: i, end: i + 0.5 });
const lcsLines = [{ time: 0, endTime: 30, words: lcsWords }];
const lcsText = [];
for (let i = 0; i < 10; i++) lcsText.push('слово' + i);
for (let i = 0; i < 50; i++) lcsText.push('вставка' + i);
for (let i = 10; i < 30; i++) lcsText.push('слово' + i);
const lcsAligned = t.alignParsedToWordLines(t.parseLrc(lcsText.join('\n')), lcsLines, { by: 'Deepgram' });
assert(lcsAligned, 'LCS не сопоставил текст с длинной вставкой');
assert.strictEqual(lcsAligned.lineCount, lcsText.length);
const lcsLast = lcsAligned.wordLines[lcsAligned.wordLines.length - 1].words.slice(-1)[0];
assert.strictEqual(lcsLast.text, 'слово29');
assert(Math.abs(lcsLast.start - 29) < 0.001);

// Нейро-SL: времена сервера letter-aligner превращаются в строки, слова и буквы
const neuralParsed = t.parseLrc('Привет мир\nВторой день');
const neuralResult = {
    confidence: 0.8,
    lines: [
        {
            text: 'Привет мир', t0: 1.0, t1: 2.5,
            times: [
                [1.00, 1.02], [1.05, 1.07], [1.10, 1.12], [1.15, 1.17], [1.20, 1.22], [1.25, 1.27],
                null,
                [1.40, 1.42], [1.45, 1.47], [1.50, 1.52]
            ]
        },
        {
            text: 'Второй день', t0: 3.0, t1: 4.5,
            times: [
                [3.00, 3.02], [3.05, 3.07], [3.10, 3.12], [3.15, 3.17], [3.20, 3.22], [3.25, 3.27],
                null,
                [3.40, 3.42], [3.45, 3.47], [3.50, 3.52], [3.55, 3.57]
            ]
        }
    ]
};
const neural = t.neuralTimings(neuralParsed, neuralResult);
assert.strictEqual(neural.wordLines.length, 2);
assert.strictEqual(neural.wordLines[0].words.length, 2);
assert.strictEqual(neural.wordLines[0].words[0].text, 'Привет');
assert.strictEqual(neural.wordLines[0].words[1].text, 'мир');
assert(Math.abs(neural.wordLines[0].time - 1.0) < 0.001);
assert(Math.abs(neural.wordLines[0].words[0].end - 1.4) < 0.001, 'последняя буква слова должна тянуться до следующего слова');
assert.strictEqual(neural.letterLines[0].map((l) => l.text).join(''), 'Привет мир');
assert.strictEqual(neural.letterLines[0][0].part, true);
assert.strictEqual(neural.letterLines[0][5].part, false, 'последняя буква слова не IsPartOfWord');
assert.strictEqual(neural.letterLines[0][6].part, false, 'пробел не IsPartOfWord');
assert(t.letterLinesMatch(neuralParsed, neural.letterLines), 'letterLines должны совпадать с текстом');

// Смещение: сервер срезал метку в начале строки и вернул более короткий текст
const offsetParsed = t.parseLrc('[Куплет] Привет');
const offsetResult = {
    confidence: 0.7,
    lines: [{ text: 'Привет', t0: 5, t1: 6, times: [[5.0, 5.02], [5.1, 5.12], [5.2, 5.22], [5.3, 5.32], [5.4, 5.42], [5.5, 5.52]] }]
};
const offsetNeural = t.neuralTimings(offsetParsed, offsetResult);
const markerLetters = offsetNeural.letterLines[0].slice(0, '[Куплет] '.length);
assert(markerLetters.every((l) => l.start < 5.5), 'метка до текста не должна получать время последних букв');
assert(Math.abs(offsetNeural.letterLines[0]['[Куплет] '.length].start - 5.0) < 0.001, 'первая буква текста должна получить 5.0');
const lastLetter = offsetNeural.letterLines[0][offsetNeural.letterLines[0].length - 1];
assert(Math.abs(lastLetter.start - 5.5) < 0.001, 'буквы после метки должны получить времена со сдвигом');

// SP Lyrics: буквы уходят в кэш как Syllable-разметка
const seeded = t.spLyricsFromParsed(neuralParsed, neural.wordLines, neural.letterLines);
assert(seeded && seeded.Type === 'Syllable');
assert.strictEqual(seeded.Content.length, 2);
const seededSyllables = seeded.Content[0].Lead.Syllables;
assert.strictEqual(seededSyllables.map((s) => s.Text).join(''), 'Привет мир');
assert.strictEqual(seededSyllables[0].IsPartOfWord, true);
assert.strictEqual(seededSyllables[6].IsPartOfWord, false);

// Несовпадение числа строк — понятная ошибка, а не битые тайминги
assert.throws(() => t.neuralTimings(neuralParsed, { lines: neuralResult.lines.slice(0, 1) }), /строк/);

// Сброс кэша SP: все источники выключаются, остальные настройки не трогаем
const nudgeSrc = {
    useSpicy: { value: true, default: true },
    useYandex: { value: true, default: true },
    useLrclib: { value: true, default: true },
    sourceOrder: { value: 'best', default: 'best' },
    simpleLyricsMode: { value: false, default: false }
};
const nudgeFlip = t.spNudgeWithSettings(nudgeSrc);
assert.strictEqual(nudgeFlip.useSpicy.value, false);
assert.strictEqual(nudgeFlip.useYandex.value, false);
assert.strictEqual(nudgeFlip.useLrclib.value, false);
assert.strictEqual(nudgeFlip.useLrclib.default, true);
assert.deepStrictEqual(nudgeFlip.sourceOrder, nudgeSrc.sourceOrder, 'другие настройки не меняются');
assert.strictEqual(nudgeSrc.useSpicy.value, true, 'исходный объект не мутируется');
const nudgePlain = t.spNudgeWithSettings({ useLrclib: false });
assert.strictEqual(nudgePlain.useLrclib, false);
const nudgeMissing = t.spNudgeWithSettings({});
assert.strictEqual(nudgeMissing.useSpicy, false, 'отсутствующие поля тоже выключаются');

// SP Lyrics: текст достаём из Line/Static/Syllable, готовым SL считаем только Syllable
const spLine = {
    Type: 'Line',
    Content: [
        { Text: 'Первая строка', StartTime: 1, EndTime: 3 },
        { Text: 'Вторая строка', StartTime: 4, EndTime: 6 }
    ]
};
assert.strictEqual(t.spLyricsText(spLine), 'Первая строка\nВторая строка');
const spStaticCache = { Type: 'Static', Lines: [{ Text: 'А' }, { Text: '   ' }, { Text: 'Б' }] };
assert.strictEqual(t.spLyricsText(spStaticCache), 'А\nБ');
const spSyllable = { Type: 'Syllable', Content: [{ Lead: { Syllables: [{ Text: 'При' }, { Text: 'вет' }] } }] };
assert.strictEqual(t.spLyricsText(spSyllable), 'Привет');
assert.strictEqual(t.spLyricsText(null), '');

assert.strictEqual(t.hasLetterTimings({ letterLines: null }), false);
assert.strictEqual(t.hasLetterTimings({ letterLines: [] }), false);
assert.strictEqual(t.hasLetterTimings({ letterLines: [[], []] }), false);
assert.strictEqual(t.hasLetterTimings({
    lrc: 'аб',
    letterLines: [[{ text: 'а', start: 0, end: 0.1 }, { text: 'б', start: 0.1, end: 0.2 }]]
}), true);
assert.strictEqual(t.hasLetterTimings({
    lrc: 'абв',
    letterLines: [[{ text: 'а', start: 0, end: 0.1 }, { text: 'б', start: 0.1, end: 0.2 }]]
}), false, 'устаревшие буквы не считаются готовым SL');

const spKey = 'pulsesync:addon-storage:"spicy-lyrics":lyrics:42';
localStorage.setItem(spKey, JSON.stringify({ v: 5, at: Date.now(), sig: 'x', lyrics: spLine }));
assert.strictEqual(t.readSpCachedLyrics('42').Type, 'Line');
assert.strictEqual(t.spHasLetterLyrics('42'), false, 'Line — не буквенный SL');
localStorage.setItem(spKey, JSON.stringify({ v: 5, at: Date.now(), sig: 'x', lyrics: { Type: 'Syllable', Content: [{}], source: 'spicy' } }));
assert.strictEqual(t.spHasLetterLyrics('42'), true, 'чужой Syllable блокирует авто-SL');
localStorage.setItem(spKey, JSON.stringify({ v: 5, at: Date.now(), sig: 'x', lyrics: { Type: 'Syllable', Content: [{}], _pcl: 1 } }));
assert.strictEqual(t.spHasLetterLyrics('42'), false, 'наша подложка не блокирует авто-SL');
assert.strictEqual(t.spHasLetterLyrics('404'), false);
localStorage.removeItem(spKey);

// Окна строк для якорного выравнивания
const winParsed = t.parseLrc('[00:10.00]Первая строка\n[00:15.00]Вторая строка');
const winList = t.windowsFromParsed(winParsed);
assert.strictEqual(winList.length, 2);
assert(Math.abs(winList[0].start - 10) < 0.001);
assert(Math.abs(winList[0].end - 15) < 0.001);
assert(Math.abs(winList[1].start - 15) < 0.001);
assert(winList[1].end > winList[1].start);
assert.strictEqual(t.windowsFromParsed(t.parseLrc('просто текст')), null);

const lineKey = 'pulsesync:addon-storage:"spicy-lyrics":lyrics:77';
localStorage.setItem(lineKey, JSON.stringify({
    v: 5,
    at: Date.now(),
    sig: 'x',
    lyrics: {
        Type: 'Line',
        Content: [
            { Text: 'Первая строка', StartTime: 10, EndTime: 15 },
            { Text: 'Вторая строка', StartTime: 15, EndTime: 20 }
        ]
    }
}));
const lineParsed = t.parseLrc('Первая строка\nВторая строка');
const lineWins = t.spLineWindows('77', lineParsed);
assert.strictEqual(lineWins.length, 2);
assert.strictEqual(lineWins[1].start, 15);
assert.strictEqual(t.spLineWindows('77', t.parseLrc('Первая строка\nДругая строка')), null, 'другой текст — без якорей');
assert.strictEqual(t.spLineWindows('404', lineParsed), null);
localStorage.removeItem(lineKey);

// ENCRAW: расшифровка AES-CTR (ключ из download-info, нулевой счётчик)
(async () => {
    const keyHex = '00112233445566778899aabbccddeeff';
    const plain = Buffer.from('Проверка AES-CTR расшифровки '.repeat(500), 'utf8');
    const cipher = crypto.createCipheriv('aes-128-ctr', Buffer.from(keyHex, 'hex'), Buffer.alloc(16));
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const decrypted = Buffer.from(await t.decryptAesCtr(
        encrypted.buffer.slice(encrypted.byteOffset, encrypted.byteOffset + encrypted.byteLength),
        keyHex
    ));
    assert(plain.equals(decrypted), 'AES-CTR: расшифровка не совпала');

    assert.strictEqual(t.encrawMime({ codec: 'aac-mp4' }), 'audio/mp4');
    assert.strictEqual(t.encrawMime({ codec: 'mp3' }), 'audio/mpeg');
    assert.strictEqual(
        t.encrawUrlFromData({ urls: ['https://s/a'], codec: 'he-aac-mp4' }, { vsid: 'v1', sourceIndex: 3 }),
        'https://s/a?container=mp4&codec=mp4a.40.5&vsid=v1&source_index=3'
    );
    assert.strictEqual(t.encrawUrlFromData({ urls: ['https://s/b'], codec: 'mp3' }, {}), 'https://s/b');

    console.log('Все тесты аддона прошли.');
    process.exit(0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
