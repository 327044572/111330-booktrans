'use strict';

const fs = require('fs');
const path = require('path');
const electron = require('electron');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');

const ai = require('./lib/ai-protocols');
const epubEngine = require('./lib/epub-translator');
const pdfEngine = require('./lib/pdf-translator');

const OUTPUT_SUBDIR = 'AI双语翻译';
const SUPPORTED_EXTS = new Set(['.epub', '.pdf', '.txt', '.md', '.markdown']);

let app = null;
let tmCache = null;
let activeTask = null;
let lastTranslatedBook = null;
let tempDropFiles = [];

function getCache() {
  if (!tmCache && app && app.dataDir) {
    tmCache = new ai.TranslationCache(path.join(app.dataDir, 'tm-cache.json'));
  }
  return tmCache;
}

function effectiveOutputDir() {
  const custom = String(app.settings.get('outputDir') || '').trim();
  if (custom && path.isAbsolute(custom)) return path.resolve(custom);
  return path.join(app.downloadDir(), OUTPUT_SUBDIR);
}

function assertBookFile(filePath) {
  const p = String(filePath || '').trim();
  if (!p || !path.isAbsolute(p)) throw util.userError('文件路径无效，请选择本地 EPUB / PDF / TXT / MD 文件');
  if (!fs.existsSync(p)) throw util.userError(`文件不存在：${p}`);
  const ext = path.extname(p).toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) {
    throw util.userError(`暂不支持 ${ext || '该'} 格式，请导入 .epub / .pdf / .txt / .md 文件`);
  }
  return p;
}

function buildAiConfig(overrides) {
  const s = app.settings.all();
  const o = Object.assign({}, s, overrides || {});
  const preset = ai.getPreset(o.preset);
  const protocol = String(o.protocol || (preset && preset.protocol) || 'openai-chat').trim();
  const endpoint = String(o.endpoint || (preset && preset.endpoint) || '').trim();
  const model = String(o.model || (preset && preset.model) || '').trim();
  const targetLang = String(o.targetLang || '简体中文');
  return {
    preset: o.preset || 'deepseek',
    protocol,
    endpoint,
    apiKey: String(o.apiKey || '').trim(),
    model,
    targetLang,
    targetLangCode: ai.langCodeOf(targetLang),
    sourceLang: String(o.sourceLang || 'auto'),
    bilingualMode: String(o.bilingualMode || 'bilingual'),
    concurrency: Math.max(1, Math.min(12, Number(o.concurrency) || 3)),
    rpm: Math.max(0, Number(o.rpm) || 0),
    glossary: String(o.glossary || ''),
    customSystemPrompt: String(o.customSystemPrompt || ''),
    protectFormulas: o.protectFormulas !== false,
    protectCode: o.protectCode !== false,
    protectCitations: o.protectCitations !== false,
    useCache: o.useCache !== false,
    fallbackToFree: !!o.fallbackToFree,
    usePdf2zh: !!o.usePdf2zh,
    pdf2zhPath: String(o.pdf2zhPath || '').trim(),
    selectedChapters: Array.isArray(o.selectedChapters) ? o.selectedChapters : null
  };
}

function writeOutputFile(stem, ext, data, label) {
  const outDir = effectiveOutputDir();
  fs.mkdirSync(outDir, { recursive: true });
  const safeStem = util.sanitizeFilename(stem, 'bilingual_book', 84);
  const outPath = util.uniquePath(outDir, `${safeStem}${ext}`);
  if (Buffer.isBuffer(data)) fs.writeFileSync(outPath, data);
  else fs.writeFileSync(outPath, String(data || ''), 'utf8');
  const size = fs.statSync(outPath).size;
  const entry = app.history.add({
    title: `${label} · ${path.basename(outPath)}`,
    kind: 'text',
    path: outPath,
    size
  });
  app.emit('history', entry);
  return { path: outPath, dir: outDir, size, name: path.basename(outPath) };
}

function inspectBookPath(filePath) {
  const p = assertBookFile(filePath);
  const ext = path.extname(p).toLowerCase();
  const stat = fs.statSync(p);
  const cfg = buildAiConfig();
  const cache = getCache();

  let info;
  if (ext === '.epub') {
    info = epubEngine.inspectEpub(p, { cache, cacheConfig: cfg });
  } else {
    info = pdfEngine.inspectDocument(p, path.basename(p), { cache, cacheConfig: cfg });
  }
  return {
    ...info,
    path: p,
    fileName: path.basename(p),
    fileSize: stat.size
  };
}

async function runTranslationTask(taskId, filePath, cfg, outputFormats, signal) {
  const ext = path.extname(filePath).toLowerCase();
  const stemBase = path.basename(filePath, ext);
  const modeSuffix = cfg.bilingualMode === 'mono' ? '_译文' : (cfg.bilingualMode === 'side_by_side' ? '_分栏双语' : '_双语');
  const stem = `${stemBase}${modeSuffix}`;
  const cache = getCache();
  const outputs = [];
  let translatedBook = null;
  let epubBuffer = null;

  const hooks = {
    cache,
    signal,
    onProgress: (prog) => {
      app.emit('book:progress', { taskId, ...prog });
    },
    onPreview: (prev) => {
      app.emit('book:preview', { taskId, ...prev });
    }
  };

  if (ext === '.epub') {
    const res = await epubEngine.translateEpub(filePath, cfg, hooks);
    epubBuffer = res.buffer;
    translatedBook = {
      title: res.title,
      author: res.author,
      format: 'epub',
      chapters: res.chapters,
      stats: res.stats
    };
    const epubOut = writeOutputFile(stem, '.epub', epubBuffer, '双语 EPUB');
    outputs.push({ kind: 'epub', label: '双语 EPUB3', ...epubOut });
  } else if (ext === '.pdf' && cfg.usePdf2zh) {
    const det = pdfEngine.detectPdf2zh(cfg.pdf2zhPath);
    if (det.available) {
      const outDir = effectiveOutputDir();
      const res2 = await pdfEngine.translateWithPdf2zh(filePath, outDir, {
        pdf2zhPath: det.path,
        targetLangCode: cfg.targetLangCode,
        signal
      });
      if (res2.dualPath) {
        const size = fs.statSync(res2.dualPath).size;
        outputs.push({ kind: 'pdf', label: 'pdf2zh 双语 PDF', path: res2.dualPath, dir: outDir, size, name: path.basename(res2.dualPath) });
      }
      if (res2.monoPath) {
        const size = fs.statSync(res2.monoPath).size;
        outputs.push({ kind: 'pdf', label: 'pdf2zh 纯译文 PDF', path: res2.monoPath, dir: outDir, size, name: path.basename(res2.monoPath) });
      }
      translatedBook = { title: stemBase, author: '', format: 'pdf', chapters: [], stats: { totalChapters: 1, totalBlocks: 1, cacheHits: 0 } };
    }
  }

  if (!translatedBook) {
    const parsed = ext === '.pdf'
      ? pdfEngine.extractPdfBook(filePath, path.basename(filePath))
      : pdfEngine.parseTextBook(fs.readFileSync(filePath, 'utf8'), path.basename(filePath));
    translatedBook = await pdfEngine.translateDocument(parsed, cfg, hooks);
  }

  lastTranslatedBook = {
    book: translatedBook,
    stem,
    bilingualMode: cfg.bilingualMode,
    targetLang: cfg.targetLang
  };

  const wantSet = new Set(Array.isArray(outputFormats) && outputFormats.length
    ? outputFormats
    : (ext === '.epub' ? ['epub', 'html'] : ['pdf', 'html', 'md']));

  let htmlContent = '';
  if (wantSet.has('html') || wantSet.has('pdf')) {
    htmlContent = pdfEngine.generateBilingualHtml(translatedBook, {
      bilingualMode: cfg.bilingualMode,
      targetLang: cfg.targetLang,
      enableKatexCdn: false
    });
  }

  if (wantSet.has('html') && htmlContent) {
    const out = writeOutputFile(stem, '.html', htmlContent, '双语 HTML');
    outputs.push({ kind: 'html', label: '双语排版 HTML', ...out });
  }

  if (wantSet.has('md')) {
    const mdContent = pdfEngine.generateBilingualMarkdown(translatedBook, {
      bilingualMode: cfg.bilingualMode
    });
    const out = writeOutputFile(stem, '.md', mdContent, '双语 Markdown');
    outputs.push({ kind: 'md', label: '双语 Markdown', ...out });
  }

  if (wantSet.has('pdf') && htmlContent && !outputs.some((o) => o.kind === 'pdf')) {
    try {
      const pdfBuf = await pdfEngine.renderHtmlToPdf(htmlContent, {
        electron,
        tmpDir: app.tmpDir(),
        pageSize: 'A4'
      });
      const out = writeOutputFile(stem, '.pdf', pdfBuf, '双语 PDF');
      outputs.push({ kind: 'pdf', label: '双语排版 PDF', ...out });
    } catch (pdfErr) {
      app.log('printToPDF 回退为双语 HTML 导出:', pdfErr && pdfErr.message);
      if (!outputs.some((o) => o.kind === 'html')) {
        const out = writeOutputFile(stem, '.html', htmlContent, '可打印双语 HTML');
        outputs.push({ kind: 'html', label: '可打印双语 HTML', ...out });
      }
    }
  }

  if (cache) cache.flush();
  return {
    taskId,
    title: translatedBook.title,
    format: translatedBook.format,
    outputs,
    stats: translatedBook.stats,
    cacheStats: cache ? cache.stats() : null
  };
}

module.exports = createApp({
  title: 'PDF与电子书保留排版AI双语翻译',
  page: 'ui/index.html',
  width: 1200,
  height: 800,
  minWidth: 960,
  minHeight: 640,
  tools: [],
  settings: {
    outputDir: '',
    preset: 'deepseek',
    protocol: 'openai-chat',
    endpoint: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    targetLang: '简体中文',
    sourceLang: 'auto',
    bilingualMode: 'bilingual',
    concurrency: 3,
    rpm: 60,
    glossary: 'Transformer=变换器\nAttention=注意力机制\nLarge Language Model=大语言模型',
    customSystemPrompt: '',
    protectFormulas: true,
    protectCode: true,
    protectCitations: true,
    useCache: true,
    fallbackToFree: false,
    usePdf2zh: false,
    pdf2zhPath: ''
  },
  historyMax: 800,
  setup(a) {
    app = a;
    getCache();

    app.handle('book.presets', () => ({
      protocols: ai.PROTOCOLS,
      presets: ai.AI_PRESETS,
      pdf2zh: pdfEngine.detectPdf2zh(app.settings.get('pdf2zhPath')),
      cacheStats: getCache() ? getCache().stats() : { entries: 0, hits: 0, misses: 0, savedChars: 0, bytes: 0 }
    }));

    app.handle('book.outputDir', () => {
      const dir = effectiveOutputDir();
      fs.mkdirSync(dir, { recursive: true });
      return { outputDir: dir };
    });

    app.handle('book.openOutputDir', () => {
      const dir = effectiveOutputDir();
      fs.mkdirSync(dir, { recursive: true });
      return app.openDir(dir);
    });

    app.handle('book.pickFiles', () => app.pickFiles({
      title: '选择 EPUB / PDF / TXT / Markdown 电子书',
      multi: false,
      filters: [
        { name: '电子书与文档', extensions: ['epub', 'pdf', 'txt', 'md', 'markdown'] },
        { name: 'EPUB 电子书', extensions: ['epub'] },
        { name: 'PDF 论文/书籍', extensions: ['pdf'] },
        { name: 'TXT / Markdown', extensions: ['txt', 'md', 'markdown'] }
      ]
    }));

    // Fallback for Electron environments where drag-and-drop File.path is hidden by sandbox
    app.handle('book.importDrop', (p) => {
      const name = util.sanitizeFilename((p && p.name) || 'dropped.txt', 'dropped.txt', 100);
      const ext = path.extname(name).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) {
        throw util.userError(`暂不支持 ${ext || '该'} 格式，请拖入 .epub / .pdf / .txt / .md 文件`);
      }
      const b64 = String((p && p.base64) || '');
      if (!b64) throw util.userError('拖入文件内容为空');
      const dir = path.join(app.tmpDir(), 'drops');
      fs.mkdirSync(dir, { recursive: true });
      const target = util.uniquePath(dir, name);
      fs.writeFileSync(target, Buffer.from(b64, 'base64'));
      tempDropFiles.push(target);
      return inspectBookPath(target);
    });

    app.handle('book.inspect', (p) => inspectBookPath(p && p.path));

    app.handle('book.testConnection', async (p) => {
      const cfg = buildAiConfig(p && p.config);
      const t0 = Date.now();
      const sample = 'Attention is all you need, given $E = mc^2$ [1].';
      const res = await ai.translateBlock(sample, cfg, { cache: null });
      return {
        ok: true,
        protocol: cfg.protocol,
        model: cfg.model,
        latencyMs: Date.now() - t0,
        sample,
        output: res.text
      };
    });

    app.handle('book.start', async (p) => {
      if (activeTask) {
        throw util.userError('已有正在进行的翻译任务，请先暂停或等待完成');
      }
      const filePath = assertBookFile(p && p.path);
      const cfg = buildAiConfig(p && p.config);
      const preset = ai.getPreset(cfg.preset);
      const needsKey = cfg.protocol !== 'free' && cfg.protocol !== 'ollama' && (!preset || preset.requiresKey !== false);
      if (needsKey && !cfg.apiKey) {
        throw util.userError('请先在「AI 模型配置」填写 API Key，或切换为「免费内置翻译」/「Ollama 本地大模型」');
      }

      const taskId = `bt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const controller = new AbortController();
      const outputFormats = Array.isArray(p && p.outputFormats) ? p.outputFormats : null;
      activeTask = { taskId, controller, filePath };

      // Run in background so IPC returns immediately without timeout
      Promise.resolve()
        .then(() => runTranslationTask(taskId, filePath, cfg, outputFormats, controller.signal))
        .then((result) => {
          activeTask = null;
          app.emit('book:done', result);
        })
        .catch((err) => {
          activeTask = null;
          const cache = getCache();
          if (cache) { try { cache.flush(); } catch (e) { /* ignore */ } }
          if (err && err.code === 'ABORTED') {
            app.emit('book:paused', {
              taskId,
              message: '已暂停并保存翻译记忆缓存，下次点击「继续翻译」将直接跳过已翻段落',
              cacheStats: cache ? cache.stats() : null
            });
          } else {
            app.emit('book:error', {
              taskId,
              message: (err && err.message) || '翻译失败'
            });
          }
        });

      return { started: true, taskId };
    });

    app.handle('book.pause', () => {
      if (!activeTask) return { paused: false };
      try { activeTask.controller.abort(); } catch (e) { /* ignore */ }
      const cache = getCache();
      if (cache) { try { cache.flush(); } catch (e) { /* ignore */ } }
      return { paused: true, taskId: activeTask.taskId };
    });

    app.handle('book.exportLast', async (p) => {
      if (!lastTranslatedBook || !lastTranslatedBook.book) {
        throw util.userError('当前没有可导出的已翻译书籍，请先完成一次翻译');
      }
      const fmt = String((p && p.format) || 'html').toLowerCase();
      const mode = String((p && p.bilingualMode) || lastTranslatedBook.bilingualMode || 'bilingual');
      const stem = lastTranslatedBook.stem;
      if (fmt === 'md') {
        const md = pdfEngine.generateBilingualMarkdown(lastTranslatedBook.book, { bilingualMode: mode });
        return writeOutputFile(stem, '.md', md, '双语 Markdown');
      }
      const html = pdfEngine.generateBilingualHtml(lastTranslatedBook.book, {
        bilingualMode: mode,
        targetLang: lastTranslatedBook.targetLang
      });
      if (fmt === 'pdf') {
        const pdfBuf = await pdfEngine.renderHtmlToPdf(html, {
          electron,
          tmpDir: app.tmpDir(),
          pageSize: 'A4'
        });
        return writeOutputFile(stem, '.pdf', pdfBuf, '双语 PDF');
      }
      return writeOutputFile(stem, '.html', html, '双语 HTML');
    });

    app.handle('book.cacheStats', () => {
      const c = getCache();
      return c ? c.stats() : { entries: 0, hits: 0, misses: 0, savedChars: 0, bytes: 0 };
    });

    app.handle('book.cacheClear', () => {
      const c = getCache();
      if (c) c.clear();
      return { cleared: true, stats: c ? c.stats() : { entries: 0, hits: 0, misses: 0, savedChars: 0, bytes: 0 } };
    });

    // 账号互通
    app.handle('me', async () => {
      if (!app.ctx.host.supports('membership:read')) return { loggedIn: false };
      return app.ctx.host.license.session();
    });
    if (app.ctx.host.supports('membership:read') && app.ctx.host.supports('events:subscribe')) {
      const off = app.ctx.host.on('license:changed', (event) => app.emit('license', event));
      app.onDispose(off);
    }
  },
  teardown() {
    if (activeTask) {
      try { activeTask.controller.abort(); } catch (e) { /* ignore */ }
      activeTask = null;
    }
    if (tmCache) {
      try { tmCache.flush(); } catch (e) { /* ignore */ }
    }
    for (const f of tempDropFiles.splice(0)) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { /* ignore */ }
    }
  }
});
