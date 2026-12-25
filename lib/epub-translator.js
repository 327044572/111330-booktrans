/**
 * 保留排版的纯 Node.js EPUB3 双语翻译引擎。
 *
 * 特性：
 * - 零外部依赖：基于 lib/zip.js 直接解包与重打包合法 EPUB3（mimetype 首位未压缩）。
 * - 完整保留原书 CSS、图片、字体、SVG、TOC、Spine 与元数据。
 * - 自动识别 spine 章节中的 <p>/<h1>-<h6>/<li>/<blockquote>/<figcaption>/<dt>/<dd> 叶子文本块，
 *   跳过 <head>/<script>/<style>/<pre>/<math>/<svg>，不重复翻译嵌套块。
 * - 保护行内 <math>、<code>、LaTeX ($...$/$$...$$)、注脚上标与内联标签。
 * - 支持三种排版模式：bilingual（双语对照）、mono（纯译文）、side_by_side（左右分栏）。
 * - 并发限流 + 术语锁定 + 翻译记忆缓存断点续翻。
 */

'use strict';

const path = require('path');
const { openZip, buildEpubZip } = require('./zip');
const { isNonTranslatable } = require('./protector');
const { translateBlocks, TranslationCache } = require('./ai-protocols');

const TARGET_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'figcaption', 'dt', 'dd']);
const SKIP_SUBTREE_TAGS = new Set(['head', 'script', 'style', 'pre', 'math', 'svg', 'noscript', 'template']);
const CONTAINER_TAGS_WITH_CHILD_BLOCKS = new Set(['li', 'blockquote', 'dd']);

const BILINGUAL_CSS = `
.bt-trans {
  display: block;
  margin-top: 0.35em;
  margin-bottom: 0.9em;
  padding-left: 0.65em;
  border-left: 2.5px solid #4f46e5;
  color: #1e293b;
  font-family: "Noto Serif SC", "Source Han Serif SC", "PingFang SC", "Microsoft YaHei", serif;
  line-height: 1.72;
}
h1.bt-trans, h2.bt-trans, h3.bt-trans, h4.bt-trans, h5.bt-trans, h6.bt-trans {
  border-left-width: 3px;
  color: #312e81;
}
.bt-li-trans {
  margin-top: 0.25em;
  margin-bottom: 0.45em;
}
.bt-sbs {
  display: flex;
  flex-direction: row;
  gap: 1.2em;
  margin: 0.65em 0;
  align-items: flex-start;
  page-break-inside: avoid;
  break-inside: avoid;
}
.bt-sbs-orig, .bt-sbs-trans {
  flex: 1 1 48%;
  min-width: 0;
}
.bt-sbs-orig > *, .bt-sbs-trans > * {
  margin-top: 0;
  margin-bottom: 0;
}
.bt-sbs-trans {
  padding-left: 0.85em;
  border-left: 2px solid #e2e8f0;
  color: #1e293b;
  font-family: "Noto Serif SC", "Source Han Serif SC", "PingFang SC", "Microsoft YaHei", serif;
}
@media (max-width: 520px) {
  .bt-sbs { flex-direction: column; gap: 0.35em; }
  .bt-sbs-trans { border-left: 2.5px solid #4f46e5; padding-left: 0.65em; }
}
`.trim();

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function escapeXmlText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function stripTagsToPlain(html) {
  return decodeXmlEntities(
    String(html || '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

function parseXmlAttrs(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(String(attrStr || '')))) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function resolvePosixPath(baseDir, relHref) {
  const cleanHref = decodeURIComponent(String(relHref || '').split('#')[0].split('?')[0]);
  if (!baseDir) return cleanHref.replace(/^\/+/, '');
  return path.posix.normalize(path.posix.join(baseDir, cleanHref)).replace(/^\/+/, '');
}

/**
 * 解析 EPUB 容器与 OPF 结构（不修改文件）。
 */
function parseEpubStructure(zip) {
  const containerXml = zip.readText('META-INF/container.xml');
  if (!containerXml) {
    throw new Error('无效的 EPUB 文件：缺少 META-INF/container.xml');
  }
  const rootMatch = /full-path\s*=\s*["']([^"']+)["']/i.exec(containerXml);
  if (!rootMatch) {
    throw new Error('无效的 EPUB 文件：container.xml 缺少 rootfile full-path');
  }
  const opfPath = rootMatch[1].replace(/^\/+/, '');
  const opfDir = path.posix.dirname(opfPath) === '.' ? '' : path.posix.dirname(opfPath);
  const opfXml = zip.readText(opfPath);
  if (!opfXml) {
    throw new Error(`无效的 EPUB 文件：找不到 OPF 文件 (${opfPath})`);
  }

  const titleMatch = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opfXml);
  const authorMatch = /<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opfXml);
  const langMatch = /<dc:language\b[^>]*>([\s\S]*?)<\/dc:language>/i.exec(opfXml);

  const title = titleMatch ? decodeXmlEntities(titleMatch[1]).trim() : '未命名电子书';
  const author = authorMatch ? decodeXmlEntities(authorMatch[1]).trim() : '';
  const language = langMatch ? decodeXmlEntities(langMatch[1]).trim() : 'en';

  // Manifest items
  const manifestMap = new Map();
  const itemRe = /<item\b([^>]*?)\/?>/gi;
  let im;
  while ((im = itemRe.exec(opfXml))) {
    const a = parseXmlAttrs(im[1]);
    if (a.id && a.href) {
      manifestMap.set(a.id, {
        id: a.id,
        href: a.href,
        mediaType: a['media-type'] || '',
        properties: a.properties || '',
        zipPath: resolvePosixPath(opfDir, a.href)
      });
    }
  }

  // Spine reading order
  const spineItems = [];
  const spineMatch = /<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opfXml);
  if (spineMatch) {
    const refRe = /<itemref\b([^>]*?)\/?>/gi;
    let rm;
    while ((rm = refRe.exec(spineMatch[1]))) {
      const a = parseXmlAttrs(rm[1]);
      if (a.idref && manifestMap.has(a.idref)) {
        const item = manifestMap.get(a.idref);
        if (/xhtml|html/i.test(item.mediaType) || /\.x?html?$/i.test(item.href)) {
          spineItems.push(item);
        }
      }
    }
  }

  // Fallback: if spine was empty, collect all XHTML items in manifest
  if (!spineItems.length) {
    for (const item of manifestMap.values()) {
      if (/xhtml|html/i.test(item.mediaType) || /\.x?html?$/i.test(item.href)) {
        spineItems.push(item);
      }
    }
  }

  return {
    title,
    author,
    language,
    opfPath,
    opfDir,
    opfXml,
    manifestMap,
    spineItems
  };
}

/**
 * 扫描单个 XHTML 文本，找出所有需要翻译的顶层/叶子语义块。
 * 精确记录每个块在源字符串中的 [start, innerStart, innerEnd, end] 字节/字符偏移。
 */
function extractXhtmlBlocks(xhtml) {
  const src = String(xhtml || '');
  const blocks = [];
  const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+(?:[^"'<>]|"[^"]*"|'[^']*')*)?)\s*(\/?)>/g;

  const stack = [];
  let skipDepth = 0;
  let m;

  while ((m = tokenRe.exec(src))) {
    const full = m[0];
    if (full.startsWith('<!--') || full.startsWith('<![') || full.startsWith('<?') || full.startsWith('<!')) {
      continue;
    }
    const isClosing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] || '';
    const isSelfClosing = m[4] === '/';

    if (!isClosing) {
      if (isSelfClosing) continue;
      if (SKIP_SUBTREE_TAGS.has(tag)) {
        skipDepth++;
        stack.push({ tag, isSkip: true });
        continue;
      }
      if (skipDepth > 0) {
        stack.push({ tag, isSkip: false });
        continue;
      }
      stack.push({
        tag,
        isSkip: false,
        isTarget: TARGET_TAGS.has(tag),
        start: m.index,
        innerStart: m.index + full.length,
        attrs,
        hasChildBlock: false
      });
    } else {
      // Find matching tag on stack
      let foundIdx = -1;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) {
          foundIdx = i;
          break;
        }
      }
      if (foundIdx < 0) continue;

      // Pop any unclosed inner elements up to foundIdx
      for (let i = stack.length - 1; i >= foundIdx; i--) {
        const node = stack.pop();
        if (node.isSkip) {
          skipDepth = Math.max(0, skipDepth - 1);
          continue;
        }
        if (i === foundIdx && skipDepth === 0 && node.isTarget) {
          const innerHtml = src.slice(node.innerStart, m.index);
          const end = m.index + full.length;
          const plainText = stripTagsToPlain(innerHtml);

          // If this is a container like <li> or <blockquote> that already had child <p> blocks collected, skip duplicating it
          const skipBecauseContainer = CONTAINER_TAGS_WITH_CHILD_BLOCKS.has(node.tag) && node.hasChildBlock;
          // Also skip if already translated by booktrans
          const alreadyTranslated = /\bbt-trans\b|\bbt-sbs\b/i.test(node.attrs);

          if (!skipBecauseContainer && !alreadyTranslated && plainText && !isNonTranslatable(innerHtml)) {
            blocks.push({
              tag: node.tag,
              attrs: node.attrs,
              start: node.start,
              innerStart: node.innerStart,
              innerEnd: m.index,
              end,
              innerHtml,
              plainText
            });
            // Mark any ancestor container on stack as having child blocks
            for (let k = stack.length - 1; k >= 0; k--) {
              if (stack[k].isTarget) stack[k].hasChildBlock = true;
            }
          }
        }
      }
    }
  }

  return blocks.sort((a, b) => a.start - b.start);
}

function guessChapterTitle(xhtml, blocks, fallbackName) {
  const h = blocks.find((b) => /^h[1-3]$/.test(b.tag) && b.plainText);
  if (h) return h.plainText.slice(0, 80);
  const tm = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(String(xhtml || ''));
  if (tm) {
    const t = decodeXmlEntities(tm[1]).trim();
    if (t) return t.slice(0, 80);
  }
  return fallbackName;
}

/**
 * 探测 EPUB 文件信息、章节列表、可翻译块数和缓存命中数。
 */
function inspectEpub(filePathOrBuffer, options) {
  const opts = options || {};
  const zip = openZip(filePathOrBuffer);
  const struct = parseEpubStructure(zip);
  const cache = opts.cache || null;
  const cacheCfg = opts.cacheConfig || {};

  const chapters = [];
  let totalBlocks = 0;
  let totalChars = 0;
  let cachedBlocks = 0;

  for (let i = 0; i < struct.spineItems.length; i++) {
    const item = struct.spineItems[i];
    const xhtml = zip.readText(item.zipPath);
    if (!xhtml) continue;
    const blocks = extractXhtmlBlocks(xhtml);
    const charCount = blocks.reduce((s, b) => s + b.plainText.length, 0);
    let chapterCached = 0;
    if (cache) {
      for (const blk of blocks) {
        const key = TranslationCache.makeKey(blk.innerHtml, cacheCfg);
        if (cache.has(key)) chapterCached++;
      }
    }
    totalBlocks += blocks.length;
    totalChars += charCount;
    cachedBlocks += chapterCached;

    chapters.push({
      index: chapters.length,
      idref: item.id,
      href: item.href,
      zipPath: item.zipPath,
      title: guessChapterTitle(xhtml, blocks, path.posix.basename(item.href)),
      blockCount: blocks.length,
      charCount,
      cachedCount: chapterCached,
      sample: blocks.slice(0, 2).map((b) => b.plainText)
    });
  }

  return {
    format: 'epub',
    title: struct.title,
    author: struct.author,
    language: struct.language,
    opfPath: struct.opfPath,
    chapters,
    totalBlocks,
    totalChars,
    cachedBlocks,
    entryCount: zip.list().length
  };
}

/**
 * 往 XHTML 注入双语排版样式表（幂等，不重复注入）。
 */
function injectBilingualCss(xhtml) {
  const s = String(xhtml || '');
  if (s.includes('booktrans-style')) return s;
  const styleTag = `\n<style type="text/css" class="booktrans-style">\n${BILINGUAL_CSS}\n</style>\n`;
  if (/<\/head>/i.test(s)) {
    return s.replace(/<\/head>/i, `${styleTag}</head>`);
  }
  if (/<body\b[^>]*>/i.test(s)) {
    return s.replace(/<body\b[^>]*>/i, (m) => `<head>${styleTag}</head>\n${m}`);
  }
  return styleTag + s;
}

/**
 * 确保译文片段作为 XHTML 安全嵌入（如果含未闭合标签则转义，避免破坏 EPUB3 XML 解析）。
 */
function sanitizeTranslatedFragment(translated, originalInnerHtml) {
  const s = String(translated || '').trim();
  if (!s) return '';
  // If original had no HTML tags at all, escape XML special chars in translation directly
  if (!/<[a-zA-Z]/.test(String(originalInnerHtml || ''))) {
    return escapeXmlText(s);
  }
  // Escape bare ampersands that are not valid XML entities
  return s.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
}

/**
 * 把翻译结果写回单个 XHTML 章节。
 * mode: 'bilingual' | 'bilingual_above' | 'mono' | 'side_by_side'
 */
function applyTranslationsToXhtml(xhtml, blocks, translatedList, options) {
  const opts = options || {};
  const mode = String(opts.bilingualMode || 'bilingual');
  const targetLangAttr = String(opts.targetLangCode || 'zh-CN');

  let result = String(xhtml || '');
  // Replace from back to front so string indices remain valid
  for (let i = blocks.length - 1; i >= 0; i--) {
    const blk = blocks[i];
    const tr = translatedList[i];
    if (!tr || !tr.text || tr.skipped) continue;
    const safeTr = sanitizeTranslatedFragment(tr.text, blk.innerHtml);
    if (!safeTr) continue;

    const origFull = result.slice(blk.start, blk.end);
    let replacement = origFull;

    if (mode === 'mono') {
      replacement = `<${blk.tag}${blk.attrs}>${safeTr}</${blk.tag}>`;
    } else if (mode === 'side_by_side') {
      if (blk.tag === 'li') {
        replacement = `<li${blk.attrs}><div class="bt-sbs"><div class="bt-sbs-orig">${blk.innerHtml}</div><div class="bt-sbs-trans" lang="${targetLangAttr}">${safeTr}</div></div></li>`;
      } else {
        const transTag = `<${blk.tag} class="bt-sbs-el" lang="${targetLangAttr}">${safeTr}</${blk.tag}>`;
        replacement = `<div class="bt-sbs"><div class="bt-sbs-orig">${origFull}</div><div class="bt-sbs-trans">${transTag}</div></div>`;
      }
    } else if (mode === 'bilingual_above') {
      if (blk.tag === 'li') {
        replacement = `<li${blk.attrs}><div class="bt-trans bt-li-trans" lang="${targetLangAttr}">${safeTr}</div>${blk.innerHtml}</li>`;
      } else {
        replacement = `<${blk.tag} class="bt-trans" lang="${targetLangAttr}">${safeTr}</${blk.tag}>\n${origFull}`;
      }
    } else {
      // Default: 'bilingual' — original followed by styled translation right underneath
      if (blk.tag === 'li') {
        replacement = `<li${blk.attrs}>${blk.innerHtml}<div class="bt-trans bt-li-trans" lang="${targetLangAttr}">${safeTr}</div></li>`;
      } else {
        replacement = `${origFull}\n<${blk.tag} class="bt-trans" lang="${targetLangAttr}">${safeTr}</${blk.tag}>`;
      }
    }

    result = result.slice(0, blk.start) + replacement + result.slice(blk.end);
  }

  return mode === 'mono' ? result : injectBilingualCss(result);
}

/**
 * 完整翻译整本 EPUB，返回重打包后的 EPUB3 Buffer 及结构化双语章节数据。
 */
async function translateEpub(filePathOrBuffer, config, hooks) {
  const cfg = Object.assign({ bilingualMode: 'bilingual', targetLang: '简体中文' }, config || {});
  const h = hooks || {};
  const zip = openZip(filePathOrBuffer);
  const struct = parseEpubStructure(zip);

  const selectedSet = Array.isArray(cfg.selectedChapters) && cfg.selectedChapters.length > 0
    ? new Set(cfg.selectedChapters.map(Number))
    : null;

  // Prepare chapters
  const chapterPlans = [];
  let grandTotalBlocks = 0;
  for (let i = 0; i < struct.spineItems.length; i++) {
    const item = struct.spineItems[i];
    const xhtml = zip.readText(item.zipPath);
    if (!xhtml) continue;
    const blocks = extractXhtmlBlocks(xhtml);
    const idx = chapterPlans.length;
    const enabled = !selectedSet || selectedSet.has(idx);
    const title = guessChapterTitle(xhtml, blocks, path.posix.basename(item.href));
    chapterPlans.push({ index: idx, item, xhtml, blocks, title, enabled });
    if (enabled) grandTotalBlocks += blocks.length;
  }

  const updatedFiles = new Map();
  const translatedChapters = [];
  let globalDone = 0;
  let globalCacheHits = 0;

  for (const ch of chapterPlans) {
    if (h.signal && h.signal.aborted) {
      throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
    }
    if (!ch.enabled || ch.blocks.length === 0) {
      translatedChapters.push({
        index: ch.index,
        title: ch.title,
        pairs: ch.blocks.map((b) => ({
          tag: b.tag,
          kind: /^h[1-6]$/.test(b.tag) ? 'heading' : 'paragraph',
          original: b.plainText,
          translated: ''
        }))
      });
      continue;
    }

    const workItems = ch.blocks.map((b) => ({
      text: b.innerHtml,
      plainText: b.plainText,
      tag: b.tag,
      protectHtmlTags: true
    }));

    const translatedList = await translateBlocks(workItems, cfg, {
      cache: h.cache || null,
      signal: h.signal || null,
      onItem: (ev) => {
        globalDone++;
        if (ev.fromCache) globalCacheHits++;
        const trPlain = stripTagsToPlain(ev.translated);
        if (typeof h.onProgress === 'function') {
          h.onProgress({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            chapterDone: ev.done,
            chapterTotal: ev.total,
            done: globalDone,
            total: Math.max(1, grandTotalBlocks),
            percent: Math.min(100, Math.round((globalDone / Math.max(1, grandTotalBlocks)) * 100)),
            cacheHits: globalCacheHits
          });
        }
        if (typeof h.onPreview === 'function') {
          h.onPreview({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            blockIndex: ev.index,
            tag: ev.block.tag,
            original: ev.block.plainText,
            translated: trPlain,
            fromCache: ev.fromCache
          });
        }
      }
    });

    const newXhtml = applyTranslationsToXhtml(ch.xhtml, ch.blocks, translatedList, {
      bilingualMode: cfg.bilingualMode,
      targetLangCode: cfg.targetLangCode || 'zh-CN'
    });
    updatedFiles.set(ch.item.zipPath, Buffer.from(newXhtml, 'utf8'));

    translatedChapters.push({
      index: ch.index,
      title: ch.title,
      pairs: ch.blocks.map((b, idx) => ({
        tag: b.tag,
        kind: /^h[1-6]$/.test(b.tag) ? 'heading' : 'paragraph',
        original: b.plainText,
        translated: stripTagsToPlain((translatedList[idx] && translatedList[idx].text) || '')
      }))
    });
  }

  // Update OPF title suffix cleanly
  const suffix = cfg.bilingualMode === 'mono' ? ' [译文]' : ' [双语]';
  let newOpf = struct.opfXml;
  if (/<dc:title\b[^>]*>[\s\S]*?<\/dc:title>/i.test(newOpf) && !struct.title.endsWith(suffix.trim())) {
    newOpf = newOpf.replace(/(<dc:title\b[^>]*>)([\s\S]*?)(<\/dc:title>)/i, (_, a, t, c) => `${a}${t}${escapeXmlText(suffix)}${c}`);
    updatedFiles.set(struct.opfPath, Buffer.from(newOpf, 'utf8'));
  }

  // Repack all entries preserving non-modified files verbatim
  const outEntries = [];
  for (const entry of zip.list()) {
    if (entry.isDirectory || entry.name === 'mimetype') continue;
    if (updatedFiles.has(entry.name)) {
      outEntries.push({ name: entry.name, data: updatedFiles.get(entry.name) });
    } else {
      outEntries.push({ name: entry.name, data: zip.readEntry(entry) });
    }
  }

  const epubBuffer = buildEpubZip(outEntries);
  return {
    buffer: epubBuffer,
    title: struct.title,
    author: struct.author,
    chapters: translatedChapters,
    stats: {
      totalChapters: chapterPlans.length,
      totalBlocks: grandTotalBlocks,
      cacheHits: globalCacheHits
    }
  };
}

module.exports = {
  BILINGUAL_CSS,
  parseEpubStructure,
  extractXhtmlBlocks,
  inspectEpub,
  injectBilingualCss,
  applyTranslationsToXhtml,
  translateEpub
};
