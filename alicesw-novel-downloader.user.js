// ==UserScript==
// @name         爱丽丝书屋小说下载器
// @name:en      alicesw-novel-downloader
// @namespace    https://github.com/Jenision/alicesw-novel-downloader
// @version      1.1.0
// @description  专为新版爱丽丝书屋（alicesw.com）设计的轻量级纯 TXT 小说下载脚本。
// @author       Jenision
// @homepageURL  https://github.com/Jenision/alicesw-novel-downloader
// @downloadURL  https://raw.githubusercontent.com/Jenision/alicesw-novel-downloader/main/alicesw-novel-downloader.user.js
// @updateURL    https://raw.githubusercontent.com/Jenision/alicesw-novel-downloader/main/alicesw-novel-downloader.user.js
// @match        *://*.alicesw.com/*
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ==========================================================================
   * 1. Constants & Pure Helpers
   * ========================================================================== */

  const API_BASE = '/api/v1';
  const BOOK_ID_ROUTE_RE = /^\/books\/id\/(\d+)\/?$/;
  const BOOK_NO_ROUTE_RE = /^\/books\/([^/?#]+)\/?$/;
  const CHAPTER_ID_RE = /\/read\/(\d+)/;
  const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202F\u2060-\u2064\u206A-\u206F\uFEFF]/g;
  const CHAPTER_HEADING_RE = /^(?:第\s*[0-9零一二三四五六七八九十百千万两]+\s*[章节回卷部篇集]|序章|序言|序|楔子|引子|前言|后记|尾声|终章|番外|外传|特别篇|卷\s*[0-9零一二三四五六七八九十百千万两]+|Chapter\s+\d+|Prologue|Epilogue)/i;
  const INVALID_FILENAME_RE = /[\\/:*?"<>|\u0000-\u001F]/g;

  const DEFAULT_CONCURRENCY = 8;
  const MIN_CONCURRENCY = 1;
  const MAX_CONCURRENCY = 32;
  const DELAY_PRESETS = [
    { id: 'fastest', label: '极快', ms: 0 },
    { id: 'fast', label: '快速', ms: 300 },
    { id: 'normal', label: '标准', ms: 800 },
    { id: 'slow', label: '慢速', ms: 1500 },
    { id: 'slowest', label: '极慢', ms: 3000 },
  ];
  const DEFAULT_DELAY_PRESET = 'normal';
  const DEFAULT_DELAY_MS = 800;
  const MIN_DELAY_MS = 0;
  const MAX_DELAY_MS = 5000;
  const IFRAME_TIMEOUT_MS = 25000;
  const IFRAME_POLL_MS = 250;
  const RETRY_DELAYS_MS = [1000, 2500];

  function getDelayMsByPreset(presetId) {
    const preset = DELAY_PRESETS.find((item) => item.id === presetId);
    return preset ? preset.ms : DEFAULT_DELAY_MS;
  }

  function clamp(num, min, max, fallback) {
    const n = Number(num);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function sanitizeFilename(name) {
    return String(name || '')
      .replace(ZERO_WIDTH_RE, '')
      .replace(INVALID_FILENAME_RE, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\.+$/g, '')
      .slice(0, 120) || 'novel';
  }

  function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    const pad = (v) => String(v).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(createAbortError());
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(createAbortError());
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function createAbortError() {
    const err = new Error('已取消');
    err.name = 'AbortError';
    err.retryable = false;
    return err;
  }

  function stripZeroWidth(str) {
    return String(str || '').replace(ZERO_WIDTH_RE, '');
  }

  function normalizeTextLine(line) {
    return stripZeroWidth(line)
      .replace(/\r/g, '')
      .replace(/[\u00A0\u3000]+/g, ' ')
      .trim();
  }

  function formatChapterTitle(rawTitle, index) {
    const cleaned = normalizeTextLine(rawTitle).replace(/\s+/g, ' ');
    if (!cleaned) return `第${index}章`;
    if (CHAPTER_HEADING_RE.test(cleaned)) return cleaned;
    return `第${index}章 ${cleaned}`;
  }

  function normalizeParagraphs(rawInput, chapterTitle) {
    const lines = Array.isArray(rawInput)
      ? rawInput.flatMap((item) => stripZeroWidth(item).replace(/\r\n?/g, '\n').split('\n'))
      : stripZeroWidth(rawInput).replace(/\r\n?/g, '\n').split('\n');

    const cleaned = [];
    for (const line of lines) {
      const trimmed = line.replace(/\u00A0/g, ' ').trim();
      if (trimmed.length > 0) cleaned.push(trimmed);
    }

    // Remove duplicate leading title line if it matches the chapter title verbatim.
    if (cleaned.length > 1 && chapterTitle) {
      const normFirst = cleaned[0].replace(/\s+/g, '');
      const normTitle = normalizeTextLine(chapterTitle).replace(/\s+/g, '');
      const normFormatted = formatChapterTitle(chapterTitle, 0).replace(/\s+/g, '');
      if (normFirst === normTitle || normFirst === normFormatted) {
        cleaned.shift();
      }
    }

    return cleaned;
  }

  function parseBookRoute(pathname) {
    const path = String(pathname || '');
    const idMatch = path.match(BOOK_ID_ROUTE_RE);
    if (idMatch) {
      return { type: 'id', value: idMatch[1] };
    }
    const noMatch = path.match(BOOK_NO_ROUTE_RE);
    if (noMatch && noMatch[1] !== 'id') {
      return { type: 'no', value: decodeURIComponent(noMatch[1]) };
    }
    return null;
  }

  function buildOutputFilename(book, rangeStart, rangeEnd, totalChapters) {
    const title = sanitizeFilename(book && book.title ? book.title : '未命名小说');
    const author = book && book.author ? sanitizeFilename(book.author) : '';
    const base = author ? `${title} - ${author}` : title;
    const isSubRange = totalChapters > 0 && (rangeStart > 1 || rangeEnd < totalChapters);
    const suffix = isSubRange ? ` (${rangeStart}-${rangeEnd}章)` : '';
    return `${base}${suffix}.txt`;
  }

  function buildTxtContent({ book, chapters, downloadedMap, rangeStart, rangeEnd }) {
    const safeBook = book || {};
    const headerLines = [];
    headerLines.push(`书名：${normalizeTextLine(safeBook.title) || '未命名小说'}`);
    if (safeBook.author) {
      headerLines.push(`作者：${normalizeTextLine(safeBook.author)}`);
    }

    const synopsisLines = normalizeParagraphs(safeBook.synopsis || '', '');
    if (synopsisLines.length > 0) {
      headerLines.push('');
      headerLines.push('简介：');
      for (const line of synopsisLines) {
        headerLines.push(line);
      }
    }

    const sections = [headerLines.join('\n')];
    const selected = chapters.slice(Math.max(0, rangeStart - 1), Math.max(0, rangeEnd));

    const distinctVolumes = new Set(
      selected.map((ch) => normalizeTextLine(ch.volumeName)).filter(Boolean)
    );
    const shouldEmitVolumes = distinctVolumes.size > 1;
    let lastVolume = '';

    for (const ch of selected) {
      const entry = downloadedMap.get(String(ch.id));
      if (!entry || entry.status !== 'ok' || !entry.paragraphs || entry.paragraphs.length === 0) {
        continue;
      }

      const volName = normalizeTextLine(ch.volumeName);
      if (shouldEmitVolumes && volName && volName !== lastVolume) {
        lastVolume = volName;
        sections.push(volName);
      }

      const heading = formatChapterTitle(ch.title, ch.index);
      sections.push(`${heading}\n\n${entry.paragraphs.join('\n\n')}`);
    }

    return `${sections.join('\n\n\n')}\n`;
  }

  function triggerTxtDownload(content, filename) {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 1000);
  }

  /* ==========================================================================
   * 2. Book & Catalog Loader (Public APIs + DOM Fallback)
   * ========================================================================== */

  function unwrapData(body) {
    return body && typeof body === 'object' && 'data' in body ? body.data : body;
  }

  function toArray(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && typeof payload === 'object') {
      for (const key of ['items', 'data', 'chapters', 'results']) {
        if (Array.isArray(payload[key])) return payload[key];
      }
    }
    return [];
  }

  async function apiGet(path) {
    const resp = await fetch(`${API_BASE}${path}`, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
    });
    if (!resp.ok) {
      throw new Error(`API ${path} 返回 HTTP ${resp.status}`);
    }
    const json = await resp.json();
    return unwrapData(json);
  }

  function getCreditFromDom(label) {
    const credits = Array.from(document.querySelectorAll('[class*="page_credit"]'));
    const target = credits.find((el) => {
      const first = el.firstElementChild;
      return first && first.textContent && first.textContent.trim().startsWith(label);
    });
    if (!target) return '';
    const link = target.querySelector('a');
    return normalizeTextLine(link ? (link.innerText || link.textContent) : '');
  }

  function extractBookMetaFromDom() {
    const h1 = document.querySelector('h1[class*="page_title"]') || document.querySelector('h1');
    const ogTitle = document.querySelector('meta[property="og:title"]');
    const title = normalizeTextLine(
      (h1 && (h1.innerText || h1.textContent)) ||
        (ogTitle && ogTitle.getAttribute('content')) ||
        document.title.replace(/\s*[-–|]\s*爱丽丝书屋.*$/, '')
    );

    const author = getCreditFromDom('作者');
    const category = getCreditFromDom('分类');

    const summaryEl = document.querySelector('p[class*="page_summary"]');
    const descMeta = document.querySelector('meta[name="description"]');
    const synopsis = stripZeroWidth(
      (summaryEl && (summaryEl.innerText || summaryEl.textContent)) ||
        (descMeta && descMeta.getAttribute('content')) ||
        ''
    ).trim();

    return {
      title: title || '未命名小说',
      author,
      category,
      synopsis,
      url: location.href.split('#')[0],
    };
  }

  function extractChaptersFromDom() {
    const rows = Array.from(document.querySelectorAll('a[class*="ChapterList_row"]'));
    const list = [];
    rows.forEach((row, idx) => {
      const href = row.getAttribute('href') || '';
      const match = href.match(CHAPTER_ID_RE);
      if (!match) return;
      const chapterNo = match[1];
      const titleEl = row.querySelector('[class*="ChapterList_title"]');
      const rawTitle = normalizeTextLine(
        titleEl ? (titleEl.innerText || titleEl.textContent) : (row.innerText || row.textContent)
      );
      list.push({
        index: idx + 1,
        id: String(chapterNo),
        title: rawTitle || `第${idx + 1}章`,
        volumeName: '',
        isFree: true,
        isUnlocked: true,
        wordCount: 0,
        url: `${location.origin}/read/${chapterNo}`,
      });
    });
    return list;
  }

  function normalizeApiChapters(rawList) {
    const list = [];
    let index = 0;
    for (const ch of rawList) {
      if (!ch || typeof ch !== 'object') continue;
      const rawId = ch.chapter_no ?? ch.id;
      if (rawId === undefined || rawId === null || rawId === '') continue;
      index += 1;

      const volume = ch.volume;
      const volumeName =
        volume && typeof volume === 'object' && !volume.is_default
          ? normalizeTextLine(volume.title || '')
          : '';

      const num = ch.display_number ?? ch.chapter_number ?? ch.chapter_index ?? index;
      const rawTitle = normalizeTextLine(ch.display_title || ch.title || `第${num}章`);
      const isFree = ch.is_free !== false;
      const isUnlocked = ch.is_unlocked !== false && ch.is_purchased !== false;

      list.push({
        index,
        id: String(rawId),
        title: rawTitle || `第${num}章`,
        volumeName,
        isFree,
        isUnlocked,
        wordCount: Number(ch.word_count) || 0,
        url: `${location.origin}/read/${rawId}`,
      });
    }
    return list;
  }

  async function loadBookAndCatalog(route) {
    const domMeta = extractBookMetaFromDom();
    let bookId = null;
    let book = { ...domMeta, id: null, bookNo: route && route.type === 'no' ? route.value : null };
    let chapters = [];
    let source = 'dom';

    try {
      if (route && route.type === 'id') {
        bookId = route.value;
      } else if (route && route.type === 'no') {
        const ref = await apiGet(`/books/by-no/${encodeURIComponent(route.value)}`);
        if (ref && ref.id !== undefined && ref.id !== null) {
          bookId = String(ref.id);
          book.bookNo = ref.book_no ? String(ref.book_no) : route.value;
        }
      }
    } catch (err) {
      console.warn('[alicesw-dl] /books/by-no failed, falling back to DOM:', err);
    }

    if (bookId) {
      book.id = bookId;
      const [detailRes, chaptersRes] = await Promise.allSettled([
        apiGet(`/books/${encodeURIComponent(bookId)}`),
        apiGet(`/books/${encodeURIComponent(bookId)}/chapters`),
      ]);

      if (detailRes.status === 'fulfilled' && detailRes.value && typeof detailRes.value === 'object') {
        const d = detailRes.value;
        book = {
          id: String(d.id ?? bookId),
          bookNo: d.book_no ? String(d.book_no) : book.bookNo,
          title: normalizeTextLine(d.title) || domMeta.title,
          author: normalizeTextLine(d.original_author || d.author_name || '') || domMeta.author,
          category:
            normalizeTextLine((d.category && d.category.name) || '') || domMeta.category,
          synopsis: stripZeroWidth(d.synopsis || '').trim() || domMeta.synopsis,
          url: location.href.split('#')[0],
          chapterCount: Number(d.chapter_count) || 0,
          wordCount: Number(d.word_count) || 0,
        };
      }

      if (chaptersRes.status === 'fulfilled') {
        const arr = toArray(chaptersRes.value);
        if (arr.length > 0) {
          chapters = normalizeApiChapters(arr);
          source = 'api';
        }
      } else {
        console.warn('[alicesw-dl] /chapters API failed, falling back to DOM:', chaptersRes.reason);
      }
    }

    if (chapters.length === 0) {
      chapters = extractChaptersFromDom();
      source = 'dom';
    }

    if (chapters.length === 0) {
      throw new Error('未能获取到章节列表，请确认页面加载完成后重试。');
    }

    return { book, chapters, source };
  }

  /* ==========================================================================
   * 3. Same-Origin Iframe Chapter Fetcher
   *    Lets the site's own official web reader render each chapter naturally.
   * ========================================================================== */

  function extractParagraphsFromContentEl(contentEl) {
    const pNodes = Array.from(contentEl.querySelectorAll('p'));
    if (pNodes.length > 0) {
      const pTexts = pNodes
        .map((p) => stripZeroWidth(p.innerText || p.textContent || ''))
        .filter((t) => t.trim().length > 0);
      if (pTexts.length > 0) return pTexts;
    }
    const raw = stripZeroWidth(contentEl.innerText || contentEl.textContent || '').trim();
    return raw ? raw.split(/\r?\n/) : [];
  }

  function fetchChapterViaIframe(url, { timeoutMs = IFRAME_TIMEOUT_MS, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(createAbortError());
        return;
      }

      const iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('tabindex', '-1');
      iframe.style.cssText =
        'position:fixed;left:-99999px;top:0;width:800px;height:600px;opacity:0;pointer-events:none;border:0;';

      let settled = false;
      let pollTimer = null;
      let timeoutTimer = null;

      const onAbort = () => {
        finishReject(createAbortError());
      };

      const cleanup = () => {
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        iframe.remove();
      };

      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const checkDom = () => {
        if (settled) return;
        let doc;
        try {
          doc = iframe.contentDocument;
        } catch (err) {
          finishReject(Object.assign(new Error('无法访问章节页面内容'), { retryable: false }));
          return;
        }
        if (!doc || !doc.body) return;

        const contentEl = doc.querySelector('[class*="ChapterContent_content"]');
        if (contentEl) {
          const rawParagraphs = extractParagraphsFromContentEl(contentEl);
          const text = rawParagraphs.join('\n').trim();
          if (text.length > 0) {
            finishResolve({ text, paragraphs: rawParagraphs });
            return;
          }
        }

        const loadingEl = doc.querySelector('.reader-loading');
        const stateMsgEl = doc.querySelector('.state-message');
        if (!loadingEl && stateMsgEl) {
          const msg = normalizeTextLine(stateMsgEl.innerText || stateMsgEl.textContent || '');
          finishReject(
            Object.assign(new Error(msg || '章节暂不可用或无权阅读'), { retryable: false })
          );
        }
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      iframe.addEventListener('error', () => {
        finishReject(Object.assign(new Error('章节页面加载失败'), { retryable: true }));
      });

      timeoutTimer = setTimeout(() => {
        finishReject(Object.assign(new Error('加载超时'), { retryable: true }));
      }, timeoutMs);

      pollTimer = setInterval(checkDom, IFRAME_POLL_MS);
      iframe.src = url;
      (document.body || document.documentElement).appendChild(iframe);
    });
  }

  /* ==========================================================================
   * 4. In-Memory Download Controller
   * ========================================================================== */

  function createDownloadController({
    onUpdate,
    fetchChapter = fetchChapterViaIframe,
    autoDownload = true,
  }) {
    let book = null;
    let chapters = [];
    let catalogSource = 'none';
    let results = new Map(); // chapterId -> { status: 'ok'|'error', paragraphs?, error? }
    let status = 'idle'; // 'idle' | 'running' | 'paused' | 'done' | 'cancelled'
    let rangeStart = 1;
    let rangeEnd = 1;
    let targetIds = [];
    let activeCount = 0;
    let startedAt = 0;
    let elapsedMs = 0;
    let runId = 0;
    let activeControllers = new Set();
    let pauseWaiters = [];
    let timerHandle = null;

    function clearElapsedTimer() {
      if (timerHandle !== null) {
        clearInterval(timerHandle);
        timerHandle = null;
      }
    }

    function startElapsedTimer() {
      clearElapsedTimer();
      timerHandle = setInterval(() => {
        if (status === 'running') {
          emit();
        }
      }, 1000);
    }

    function getStats() {
      let ok = 0;
      let failed = 0;
      const failedList = [];
      for (const chId of targetIds) {
        const res = results.get(chId);
        if (!res) continue;
        if (res.status === 'ok') {
          ok += 1;
        } else if (res.status === 'error') {
          failed += 1;
          const ch = chapters.find((c) => String(c.id) === chId);
          failedList.push({
            id: chId,
            index: ch ? ch.index : 0,
            title: ch ? ch.title : chId,
            error: res.error || '未知错误',
          });
        }
      }
      const total = targetIds.length;
      const done = ok + failed;
      const currentElapsed =
        status === 'running' ? elapsedMs + (Date.now() - startedAt) : elapsedMs;

      // Count how many chapters in the current selected range have succeeded
      let rangeOk = 0;
      const selected = chapters.slice(Math.max(0, rangeStart - 1), Math.max(0, rangeEnd));
      for (const ch of selected) {
        const res = results.get(String(ch.id));
        if (res && res.status === 'ok') rangeOk += 1;
      }

      return {
        total,
        done,
        ok,
        failed,
        rangeOk,
        activeCount,
        elapsedMs: currentElapsed,
        failedList,
      };
    }

    function emit() {
      if (typeof onUpdate === 'function') {
        onUpdate(getSnapshot());
      }
    }

    function getSnapshot() {
      return {
        book,
        chapters,
        catalogSource,
        status,
        rangeStart,
        rangeEnd,
        stats: getStats(),
      };
    }

    function reset() {
      cancel();
      book = null;
      chapters = [];
      catalogSource = 'none';
      results = new Map();
      status = 'idle';
      rangeStart = 1;
      rangeEnd = 1;
      targetIds = [];
      activeCount = 0;
      elapsedMs = 0;
      startedAt = 0;
      emit();
    }

    function setCatalog(data) {
      book = data.book;
      chapters = data.chapters;
      catalogSource = data.source || 'api';
      results = new Map();
      status = 'idle';
      rangeStart = 1;
      rangeEnd = chapters.length;
      targetIds = chapters.map((c) => String(c.id));
      elapsedMs = 0;
      emit();
    }

    function setRange(start, end) {
      if (chapters.length === 0) return;
      const s = clamp(start, 1, chapters.length, 1);
      const e = clamp(end, s, chapters.length, chapters.length);
      rangeStart = s;
      rangeEnd = e;
      if (status === 'idle' || status === 'done' || status === 'cancelled') {
        targetIds = chapters.slice(s - 1, e).map((c) => String(c.id));
      }
      emit();
    }

    async function waitWhilePaused(myRunId) {
      while (status === 'paused' && myRunId === runId) {
        await new Promise((resolve) => pauseWaiters.push(resolve));
      }
    }

    function flushPauseWaiters() {
      const waiters = pauseWaiters.splice(0, pauseWaiters.length);
      for (const resolve of waiters) resolve();
    }

    async function downloadSingleChapter(chapter, myRunId) {
      const maxAttempts = 1 + RETRY_DELAYS_MS.length;
      let lastError = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (myRunId !== runId || status === 'cancelled') {
          throw createAbortError();
        }
        await waitWhilePaused(myRunId);
        if (myRunId !== runId || status === 'cancelled') {
          throw createAbortError();
        }

        const ac = new AbortController();
        activeControllers.add(ac);
        try {
          const res = await fetchChapter(chapter.url, { signal: ac.signal });
          const paragraphs = normalizeParagraphs(
            res && res.paragraphs ? res.paragraphs : (res && res.text) || '',
            chapter.title
          );
          if (paragraphs.length === 0) {
            throw Object.assign(new Error('章节内容为空'), { retryable: true });
          }
          return paragraphs;
        } catch (err) {
          lastError = err;
          if (err && err.name === 'AbortError') throw err;
          if (err && err.retryable === false) throw err;
          if (attempt < maxAttempts) {
            const delay = RETRY_DELAYS_MS[attempt - 1];
            try {
              await sleep(delay, ac.signal);
            } catch (sleepErr) {
              throw sleepErr;
            }
          }
        } finally {
          activeControllers.delete(ac);
        }
      }

      throw lastError || new Error('下载失败');
    }

    async function runQueue(chapterList, { concurrency, delayMs }) {
      const myRunId = ++runId;
      const safeConcurrency = clamp(concurrency, MIN_CONCURRENCY, MAX_CONCURRENCY, DEFAULT_CONCURRENCY);
      const safeDelay = clamp(delayMs, MIN_DELAY_MS, MAX_DELAY_MS, DEFAULT_DELAY_MS);

      status = 'running';
      startedAt = Date.now();
      startElapsedTimer();
      emit();

      let nextIndex = 0;
      let nextDispatchAt = 0;

      const worker = async () => {
        while (myRunId === runId && status !== 'cancelled') {
          await waitWhilePaused(myRunId);
          if (myRunId !== runId || status === 'cancelled') break;

          const idx = nextIndex++;
          if (idx >= chapterList.length) break;
          const chapter = chapterList[idx];

          // Reserve a dispatch slot so higher concurrency stays evenly paced
          if (safeDelay > 0) {
            const now = Date.now();
            const scheduledAt = Math.max(now, nextDispatchAt);
            nextDispatchAt = scheduledAt + safeDelay;
            const waitMs = scheduledAt - now;
            if (waitMs > 0) {
              const sleepAc = new AbortController();
              activeControllers.add(sleepAc);
              try {
                await sleep(waitMs, sleepAc.signal);
              } catch {
                break;
              } finally {
                activeControllers.delete(sleepAc);
              }
            }
          }

          await waitWhilePaused(myRunId);
          if (myRunId !== runId || status === 'cancelled') break;

          activeCount += 1;
          emit();

          try {
            const paragraphs = await downloadSingleChapter(chapter, myRunId);
            if (myRunId === runId) {
              results.set(String(chapter.id), { status: 'ok', paragraphs });
            }
          } catch (err) {
            if (myRunId === runId && !(err && err.name === 'AbortError')) {
              results.set(String(chapter.id), {
                status: 'error',
                error: err && err.message ? err.message : '未知错误',
              });
            }
          } finally {
            activeCount = Math.max(0, activeCount - 1);
            if (myRunId === runId) emit();
          }
        }
      };

      const workerCount = Math.min(safeConcurrency, chapterList.length);
      const workers = [];
      for (let i = 0; i < workerCount; i += 1) {
        workers.push(worker());
      }
      await Promise.all(workers);

      if (myRunId !== runId) return;
      const finishedNormally = status === 'running';
      if (finishedNormally) {
        elapsedMs += Date.now() - startedAt;
        status = 'done';
      }
      clearElapsedTimer();
      emit();

      if (finishedNormally && autoDownload && getStats().rangeOk > 0) {
        exportTxt();
      }
    }

    function start(startIdx, endIdx, opts = {}) {
      if (chapters.length === 0 || status === 'running' || status === 'paused') return;
      setRange(startIdx, endIdx);
      elapsedMs = 0;
      const selected = chapters.slice(rangeStart - 1, rangeEnd);
      targetIds = selected.map((c) => String(c.id));
      const pending = selected.filter((ch) => {
        const res = results.get(String(ch.id));
        return !res || res.status !== 'ok';
      });
      if (pending.length === 0) {
        status = 'done';
        emit();
        if (autoDownload && getStats().rangeOk > 0) {
          exportTxt();
        }
        return;
      }
      void runQueue(pending, opts);
    }

    function retryFailed(opts = {}) {
      if (chapters.length === 0 || status === 'running' || status === 'paused') return;
      const failedChapters = targetIds
        .map((id) => ({ id, res: results.get(id) }))
        .filter((x) => x.res && x.res.status === 'error')
        .map((x) => chapters.find((c) => String(c.id) === x.id))
        .filter(Boolean);
      if (failedChapters.length === 0) return;
      for (const ch of failedChapters) {
        results.delete(String(ch.id));
      }
      void runQueue(failedChapters, opts);
    }

    function pause() {
      if (status !== 'running') return;
      elapsedMs += Date.now() - startedAt;
      status = 'paused';
      clearElapsedTimer();
      emit();
    }

    function resume() {
      if (status !== 'paused') return;
      startedAt = Date.now();
      status = 'running';
      startElapsedTimer();
      flushPauseWaiters();
      emit();
    }

    function cancel() {
      if (status !== 'running' && status !== 'paused') return;
      if (status === 'running') {
        elapsedMs += Date.now() - startedAt;
      }
      status = 'cancelled';
      runId += 1;
      clearElapsedTimer();
      flushPauseWaiters();
      for (const ac of Array.from(activeControllers)) {
        ac.abort();
      }
      activeControllers.clear();
      activeCount = 0;
      emit();
    }

    function buildExport() {
      if (!book || chapters.length === 0) return null;
      const filename = buildOutputFilename(book, rangeStart, rangeEnd, chapters.length);
      const content = buildTxtContent({
        book,
        chapters,
        downloadedMap: results,
        rangeStart,
        rangeEnd,
      });
      return { filename, content };
    }

    function exportTxt() {
      const payload = buildExport();
      if (!payload) return false;
      triggerTxtDownload(payload.content, payload.filename);
      return true;
    }

    return {
      reset,
      setCatalog,
      setRange,
      start,
      retryFailed,
      pause,
      resume,
      cancel,
      buildExport,
      exportTxt,
      getSnapshot,
    };
  }

  /* ==========================================================================
   * 5. Shadow DOM UI (Floating Button + Lightweight Progress Panel)
   * ========================================================================== */

  const PANEL_CSS = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 14px;
      line-height: 1.45;
      --bg: #ffffff;
      --bg-subtle: #f5f7fa;
      --bg-hover: #edf1f7;
      --text: #1f2937;
      --text-muted: #6b7280;
      --border: #e5e7eb;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --primary-text: #ffffff;
      --danger: #dc2626;
      --danger-bg: #fef2f2;
      --success: #059669;
      --warning: #d97706;
      --shadow: 0 12px 32px rgba(15, 23, 42, 0.16);
      --backdrop: rgba(15, 23, 42, 0.35);
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --bg: #1e293b;
        --bg-subtle: #0f172a;
        --bg-hover: #334155;
        --text: #f1f5f9;
        --text-muted: #94a3b8;
        --border: #334155;
        --primary: #3b82f6;
        --primary-hover: #2563eb;
        --danger: #f87171;
        --danger-bg: rgba(220, 38, 38, 0.14);
        --success: #34d399;
        --warning: #fbbf24;
        --shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
        --backdrop: rgba(0, 0, 0, 0.55);
      }
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    .fab {
      position: fixed;
      right: 22px;
      bottom: 24px;
      z-index: 2147483000;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 10px 16px;
      border: 1px solid rgba(255, 255, 255, 0.18);
      border-radius: 999px;
      background: var(--primary);
      color: var(--primary-text);
      font: inherit;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
      box-shadow: 0 8px 20px rgba(37, 99, 235, 0.32);
      transition: transform 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;
    }
    .fab:hover {
      background: var(--primary-hover);
      transform: translateY(-1px);
      box-shadow: 0 10px 24px rgba(37, 99, 235, 0.38);
    }
    .fab:active {
      transform: translateY(0);
    }
    .fab svg {
      width: 16px;
      height: 16px;
      flex-shrink: 0;
    }

    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483001;
      background: var(--backdrop);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .backdrop[hidden] {
      display: none;
    }

    .panel {
      width: 100%;
      max-width: 440px;
      max-height: calc(100vh - 32px);
      overflow-y: auto;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: var(--shadow);
    }

    .header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 16px 18px 12px;
      border-bottom: 1px solid var(--border);
    }
    .header-title {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      color: var(--text);
    }
    .close-btn {
      width: 28px;
      height: 28px;
      border: none;
      border-radius: 8px;
      background: transparent;
      color: var(--text-muted);
      font-size: 18px;
      line-height: 1;
      cursor: pointer;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .close-btn:hover {
      background: var(--bg-hover);
      color: var(--text);
    }

    .body {
      padding: 14px 18px 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .book-card {
      padding: 10px 12px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      border-radius: 10px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .book-name {
      font-weight: 600;
      font-size: 14px;
      color: var(--text);
      word-break: break-word;
    }
    .book-meta {
      font-size: 12px;
      color: var(--text-muted);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 10px;
    }
    .badge {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 5px;
      font-size: 11px;
      background: var(--bg-hover);
      color: var(--text-muted);
    }

    .notice {
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 12.5px;
      background: var(--bg-subtle);
      color: var(--text-muted);
      border: 1px solid var(--border);
    }
    .notice.error {
      background: var(--danger-bg);
      color: var(--danger);
      border-color: rgba(220, 38, 38, 0.25);
    }

    .grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .field label {
      font-size: 12px;
      color: var(--text-muted);
    }
    .input-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    input[type="number"],
    select {
      width: 100%;
      min-width: 0;
      padding: 7px 9px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 13px;
      outline: none;
    }
    input[type="number"]:focus,
    select:focus {
      border-color: var(--primary);
    }
    input[type="number"]:disabled,
    select:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }

    .range-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .range-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      color: var(--text-muted);
    }
    .link-btn {
      border: none;
      background: transparent;
      color: var(--primary);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      padding: 0;
    }
    .link-btn:hover {
      text-decoration: underline;
    }
    .link-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
      text-decoration: none;
    }

    .progress-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .progress-track {
      width: 100%;
      height: 8px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      border-radius: 999px;
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      background: var(--primary);
      transition: width 0.2s ease;
    }
    .progress-fill.done {
      background: var(--success);
    }
    .progress-fill.has-error {
      background: var(--warning);
    }
    .progress-meta {
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 4px 10px;
      font-size: 12px;
      color: var(--text-muted);
    }
    .progress-status {
      font-weight: 600;
      color: var(--text);
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .btn {
      flex: 1 1 auto;
      min-width: 90px;
      padding: 8px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .btn:hover:not(:disabled) {
      background: var(--bg-hover);
    }
    .btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .btn.primary {
      background: var(--primary);
      color: var(--primary-text);
      border-color: var(--primary);
    }
    .btn.primary:hover:not(:disabled) {
      background: var(--primary-hover);
      border-color: var(--primary-hover);
    }
    .btn.danger {
      color: var(--danger);
      border-color: rgba(220, 38, 38, 0.35);
    }
    .btn.danger:hover:not(:disabled) {
      background: var(--danger-bg);
    }

    .failed-box {
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg-subtle);
      overflow: hidden;
    }
    .failed-box summary {
      padding: 8px 10px;
      font-size: 12px;
      font-weight: 600;
      color: var(--danger);
      cursor: pointer;
      user-select: none;
    }
    .failed-list {
      margin: 0;
      padding: 0 10px 8px;
      list-style: none;
      max-height: 140px;
      overflow-y: auto;
      font-size: 12px;
    }
    .failed-list li {
      padding: 4px 0;
      border-top: 1px dashed var(--border);
      color: var(--text);
    }
    .failed-reason {
      color: var(--text-muted);
      margin-left: 4px;
    }
  `;

  class DownloaderUI {
    constructor(controller, getCurrentRoute) {
      this.controller = controller;
      this.getCurrentRoute = getCurrentRoute;
      this.host = null;
      this.shadow = null;
      this.mounted = false;
      this.panelOpen = false;
      this.catalogLoading = false;
      this.catalogError = '';
      this.catalogLoadedForKey = '';
      this.concurrency = DEFAULT_CONCURRENCY;
      this.delayPreset = DEFAULT_DELAY_PRESET;
      this.els = {};

      this._onKeyDown = (e) => {
        if (e.key === 'Escape' && this.panelOpen) {
          this.closePanel();
        }
      };
    }

    ensureMounted() {
      if (this.mounted && this.host && this.host.isConnected) return;
      const existing = document.getElementById('alicesw-dl-root');
      if (existing) existing.remove();

      const host = document.createElement('div');
      host.id = 'alicesw-dl-root';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = PANEL_CSS;
      shadow.appendChild(style);

      const fab = document.createElement('button');
      fab.type = 'button';
      fab.className = 'fab';
      fab.setAttribute('aria-label', '打开小说下载面板');
      fab.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>' +
        '<polyline points="7 10 12 15 17 10"></polyline>' +
        '<line x1="12" y1="15" x2="12" y2="3"></line>' +
        '</svg><span>下载 TXT</span>';
      fab.addEventListener('click', () => this.openPanel());

      const backdrop = document.createElement('div');
      backdrop.className = 'backdrop';
      backdrop.hidden = true;
      backdrop.addEventListener('click', (e) => {
        const snap = this.controller.getSnapshot();
        if (e.target === backdrop && snap.status !== 'running' && snap.status !== 'paused') {
          this.closePanel();
        }
      });

      const panel = document.createElement('div');
      panel.className = 'panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-label', '爱丽丝书屋 TXT 下载器');
      const delayOptionsHtml = DELAY_PRESETS.map(
        (preset) => `<option value="${preset.id}">${preset.label}</option>`
      ).join('');
      panel.innerHTML = `
        <div class="header">
          <div>
            <h2 class="header-title">爱丽丝书屋 TXT 下载器</h2>
          </div>
          <button type="button" class="close-btn" data-role="close" aria-label="关闭">&times;</button>
        </div>
        <div class="body">
          <div class="book-card" data-role="book-card">
            <div class="book-name" data-role="book-title">等待加载书籍信息…</div>
            <div class="book-meta">
              <span data-role="book-author"></span>
              <span data-role="book-count"></span>
              <span class="badge" data-role="catalog-source" hidden></span>
              <button type="button" class="link-btn" data-role="refresh">刷新目录</button>
            </div>
          </div>

          <div class="notice error" data-role="error" hidden></div>

          <div class="range-group">
            <div class="range-header">
              <span>下载章节范围（1 起）</span>
              <button type="button" class="link-btn" data-role="select-all">全本</button>
            </div>
            <div class="input-row">
              <input type="number" min="1" step="1" data-role="range-start" aria-label="起始章节" />
              <span>至</span>
              <input type="number" min="1" step="1" data-role="range-end" aria-label="结束章节" />
            </div>
          </div>

          <div class="grid">
            <div class="field">
              <label for="alicesw-concurrency">并发数（1-32）</label>
              <input id="alicesw-concurrency" type="number" min="1" max="32" step="1" data-role="concurrency" />
            </div>
            <div class="field">
              <label for="alicesw-delay">请求间隔</label>
              <select id="alicesw-delay" data-role="delay">${delayOptionsHtml}</select>
            </div>
          </div>

          <div class="progress-box">
            <div class="progress-track">
              <div class="progress-fill" data-role="progress-fill"></div>
            </div>
            <div class="progress-meta">
              <span class="progress-status" data-role="status-text">就绪</span>
              <span data-role="progress-stats">0 / 0</span>
              <span data-role="elapsed">00:00</span>
            </div>
          </div>

          <div class="actions">
            <button type="button" class="btn primary" data-role="start">开始下载</button>
            <button type="button" class="btn" data-role="pause" hidden>暂停</button>
            <button type="button" class="btn danger" data-role="cancel" hidden>取消</button>
            <button type="button" class="btn" data-role="retry" hidden>重试失败</button>
          </div>

          <details class="failed-box" data-role="failed-box" hidden>
            <summary data-role="failed-summary">失败章节（0）</summary>
            <ul class="failed-list" data-role="failed-list"></ul>
          </details>
        </div>
      `;

      backdrop.appendChild(panel);
      shadow.appendChild(fab);
      shadow.appendChild(backdrop);
      (document.body || document.documentElement).appendChild(host);

      this.host = host;
      this.shadow = shadow;
      this.mounted = true;

      const q = (role) => panel.querySelector(`[data-role="${role}"]`);
      this.els = {
        fab,
        backdrop,
        panel,
        close: q('close'),
        bookTitle: q('book-title'),
        bookAuthor: q('book-author'),
        bookCount: q('book-count'),
        catalogSource: q('catalog-source'),
        refresh: q('refresh'),
        error: q('error'),
        selectAll: q('select-all'),
        rangeStart: q('range-start'),
        rangeEnd: q('range-end'),
        concurrency: q('concurrency'),
        delay: q('delay'),
        progressFill: q('progress-fill'),
        statusText: q('status-text'),
        progressStats: q('progress-stats'),
        elapsed: q('elapsed'),
        start: q('start'),
        pause: q('pause'),
        cancel: q('cancel'),
        retry: q('retry'),
        failedBox: q('failed-box'),
        failedSummary: q('failed-summary'),
        failedList: q('failed-list'),
      };

      this.els.concurrency.value = String(this.concurrency);
      this.els.delay.value = this.delayPreset;

      this.els.close.addEventListener('click', () => this.closePanel());
      this.els.refresh.addEventListener('click', () => this.loadCatalog(true));
      this.els.selectAll.addEventListener('click', () => {
        const snap = this.controller.getSnapshot();
        if (snap.chapters.length > 0) {
          this.controller.setRange(1, snap.chapters.length);
        }
      });
      this.els.rangeStart.addEventListener('change', () => {
        this.controller.setRange(this.els.rangeStart.value, this.els.rangeEnd.value);
      });
      this.els.rangeEnd.addEventListener('change', () => {
        this.controller.setRange(this.els.rangeStart.value, this.els.rangeEnd.value);
      });
      this.els.concurrency.addEventListener('change', () => {
        this.concurrency = clamp(
          this.els.concurrency.value,
          MIN_CONCURRENCY,
          MAX_CONCURRENCY,
          DEFAULT_CONCURRENCY
        );
        this.els.concurrency.value = String(this.concurrency);
      });
      this.els.delay.addEventListener('change', () => {
        const nextPreset = this.els.delay.value;
        this.delayPreset = DELAY_PRESETS.some((p) => p.id === nextPreset)
          ? nextPreset
          : DEFAULT_DELAY_PRESET;
        this.els.delay.value = this.delayPreset;
      });

      this.els.start.addEventListener('click', () => {
        this.concurrency = clamp(
          this.els.concurrency.value,
          MIN_CONCURRENCY,
          MAX_CONCURRENCY,
          DEFAULT_CONCURRENCY
        );
        const nextPreset = this.els.delay.value;
        this.delayPreset = DELAY_PRESETS.some((p) => p.id === nextPreset)
          ? nextPreset
          : DEFAULT_DELAY_PRESET;
        this.controller.start(this.els.rangeStart.value, this.els.rangeEnd.value, {
          concurrency: this.concurrency,
          delayMs: getDelayMsByPreset(this.delayPreset),
        });
      });

      this.els.pause.addEventListener('click', () => {
        const snap = this.controller.getSnapshot();
        if (snap.status === 'paused') {
          this.controller.resume();
        } else {
          this.controller.pause();
        }
      });

      this.els.cancel.addEventListener('click', () => this.controller.cancel());

      this.els.retry.addEventListener('click', () => {
        this.controller.retryFailed({
          concurrency: this.concurrency,
          delayMs: getDelayMsByPreset(this.delayPreset),
        });
      });

      document.addEventListener('keydown', this._onKeyDown);
      this.render(this.controller.getSnapshot());
    }

    unmount() {
      this.panelOpen = false;
      this.catalogLoading = false;
      this.catalogError = '';
      this.catalogLoadedForKey = '';
      document.removeEventListener('keydown', this._onKeyDown);
      if (this.host) {
        this.host.remove();
        this.host = null;
      }
      this.shadow = null;
      this.mounted = false;
      this.els = {};
    }

    openPanel() {
      const route = this.getCurrentRoute();
      if (!route) return;
      this.ensureMounted();
      this.panelOpen = true;
      this.els.backdrop.hidden = false;
      const key = `${route.type}:${route.value}`;
      if (this.catalogLoadedForKey !== key && !this.catalogLoading) {
        void this.loadCatalog(false);
      } else {
        this.render(this.controller.getSnapshot());
      }
    }

    closePanel() {
      if (!this.mounted) return;
      this.panelOpen = false;
      this.els.backdrop.hidden = true;
    }

    async loadCatalog(force = false) {
      const route = this.getCurrentRoute();
      if (!route) return;
      const key = `${route.type}:${route.value}`;
      if (this.catalogLoading) return;
      if (!force && this.catalogLoadedForKey === key) return;

      this.catalogLoading = true;
      this.catalogError = '';
      this.render(this.controller.getSnapshot());

      try {
        const data = await loadBookAndCatalog(route);
        // Verify user is still on the same book page
        const latest = this.getCurrentRoute();
        if (!latest || `${latest.type}:${latest.value}` !== key) return;
        this.controller.setCatalog(data);
        this.catalogLoadedForKey = key;
      } catch (err) {
        this.catalogError = err && err.message ? err.message : '目录加载失败';
      } finally {
        this.catalogLoading = false;
        this.render(this.controller.getSnapshot());
      }
    }

    render(snap) {
      if (!this.mounted || !this.els.panel) return;
      const e = this.els;
      const totalChapters = snap.chapters.length;
      const isRunning = snap.status === 'running';
      const isPaused = snap.status === 'paused';
      const isBusy = isRunning || isPaused;

      // Book header info
      if (this.catalogLoading) {
        e.bookTitle.textContent = '正在加载书籍信息与目录…';
        e.bookAuthor.textContent = '';
        e.bookCount.textContent = '';
        e.catalogSource.hidden = true;
      } else if (snap.book) {
        e.bookTitle.textContent = snap.book.title || '未命名小说';
        e.bookAuthor.textContent = snap.book.author ? `作者：${snap.book.author}` : '';
        e.bookCount.textContent = totalChapters > 0 ? `共 ${totalChapters} 章` : '';
        e.catalogSource.hidden = false;
        e.catalogSource.textContent = snap.catalogSource === 'api' ? '接口目录' : '页面目录';
      } else {
        e.bookTitle.textContent = '点击“刷新目录”加载书籍信息';
        e.bookAuthor.textContent = '';
        e.bookCount.textContent = '';
        e.catalogSource.hidden = true;
      }

      if (this.catalogError) {
        e.error.hidden = false;
        e.error.textContent = this.catalogError;
      } else {
        e.error.hidden = true;
        e.error.textContent = '';
      }

      // Range & settings inputs
      e.rangeStart.max = String(Math.max(1, totalChapters));
      e.rangeEnd.max = String(Math.max(1, totalChapters));
      if (totalChapters > 0) {
        e.rangeStart.value = String(snap.rangeStart);
        e.rangeEnd.value = String(snap.rangeEnd);
      } else {
        e.rangeStart.value = '';
        e.rangeEnd.value = '';
      }
      e.rangeStart.disabled = isBusy || totalChapters === 0 || this.catalogLoading;
      e.rangeEnd.disabled = isBusy || totalChapters === 0 || this.catalogLoading;
      e.selectAll.disabled = isBusy || totalChapters === 0 || this.catalogLoading;
      e.refresh.disabled = isBusy || this.catalogLoading;
      e.concurrency.disabled = isBusy;
      e.delay.disabled = isBusy;

      // Progress bar
      const { total, done, ok, failed, rangeOk, elapsedMs, failedList } = snap.stats;
      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
      e.progressFill.style.width = `${pct}%`;
      e.progressFill.classList.toggle('done', snap.status === 'done' && failed === 0);
      e.progressFill.classList.toggle('has-error', failed > 0);

      const statusLabels = {
        idle: '就绪',
        running: '下载中…',
        paused: '已暂停',
        done:
          rangeOk === 0
            ? '下载失败'
            : failed > 0
              ? '完成（含失败章节），已自动保存'
              : '下载完成，已自动保存',
        cancelled: '已取消',
      };
      e.statusText.textContent = statusLabels[snap.status] || '就绪';
      e.progressStats.textContent =
        failed > 0
          ? `${done}/${total}（成功 ${ok} · 失败 ${failed} · ${pct}%）`
          : `${done}/${total}（${pct}%）`;
      e.elapsed.textContent = formatDuration(elapsedMs);

      // Action buttons
      e.start.hidden = isBusy;
      e.start.disabled = this.catalogLoading || totalChapters === 0;
      e.start.textContent =
        snap.status === 'done' || snap.status === 'cancelled'
          ? (failed > 0 ? '补齐未下章节' : '重新下载')
          : '开始下载';

      e.pause.hidden = !isBusy;
      e.pause.textContent = isPaused ? '继续' : '暂停';
      e.cancel.hidden = !isBusy;

      e.retry.hidden = isBusy || failed === 0;
      e.retry.textContent = `重试失败 (${failed})`;

      // Failed chapters list
      if (failedList.length > 0) {
        e.failedBox.hidden = false;
        e.failedSummary.textContent = `失败章节（${failedList.length}）`;
        e.failedList.innerHTML = '';
        for (const item of failedList) {
          const li = document.createElement('li');
          const titleSpan = document.createElement('span');
          titleSpan.textContent = `[#${item.index}] ${item.title}`;
          const reasonSpan = document.createElement('span');
          reasonSpan.className = 'failed-reason';
          reasonSpan.textContent = `— ${item.error}`;
          li.appendChild(titleSpan);
          li.appendChild(reasonSpan);
          e.failedList.appendChild(li);
        }
      } else {
        e.failedBox.hidden = true;
        e.failedList.innerHTML = '';
      }
    }
  }

  /* ==========================================================================
   * 6. Bootstrap & Next.js SPA Route Manager
   * ========================================================================== */

  let currentRouteKey = '';
  let currentRoute = null;

  const controller = createDownloadController({
    onUpdate: (snap) => ui.render(snap),
  });
  const ui = new DownloaderUI(controller, () => currentRoute);

  function syncRoute() {
    const route = parseBookRoute(location.pathname);
    const key = route ? `${route.type}:${route.value}` : '';
    if (key === currentRouteKey) {
      if (route) ui.ensureMounted();
      return;
    }

    currentRouteKey = key;
    currentRoute = route;
    controller.reset();

    if (route) {
      ui.ensureMounted();
    } else {
      ui.unmount();
    }
  }

  function installRouteWatcher() {
    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;

    history.pushState = function (...args) {
      const ret = origPushState.apply(this, args);
      syncRoute();
      return ret;
    };
    history.replaceState = function (...args) {
      const ret = origReplaceState.apply(this, args);
      syncRoute();
      return ret;
    };
    window.addEventListener('popstate', syncRoute);
    setInterval(syncRoute, 1000);
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('打开小说下载面板', () => {
      syncRoute();
      if (!currentRoute) {
        alert('请先打开爱丽丝书屋的书籍详情/目录页（/books/...）再使用下载功能。');
        return;
      }
      ui.openPanel();
    });
  }

  installRouteWatcher();
  syncRoute();
})();
