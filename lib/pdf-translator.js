/**
 * 保留排版双语 PDF / TXT / Markdown 翻译与导出引擎。
 *
 * 特性：
 * - 纯 Node.js 结构化 PDF 文本与段落/标题/公式块提取（支持 FlateDecode 流、ToUnicode CMap、
 *   UTF-16BE / PDFDocEncoding、字体字号标题判定与行距段落聚合）。
 * - 支持可选委托本机 `pdf2zh` (PDFMathTranslate) 可执行程序。
 * - 支持 TXT / Markdown 电子书自动分章与结构保留（代码块、公式、标题、引用、列表）。
 * - 支持双语对照 (bilingual)、纯译文 (mono)、左右分栏 (side_by_side) HTML 排版导出
 *   （支持 Electron 内置 webContents.printToPDF 导出高清多栏/中文字体/公式 PDF）与纯 Node Markdown 导出。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');
const { isLikelyFormulaLine, isNonTranslatable } = require('./protector');
const { translateBlocks, TranslationCache } = require('./ai-protocols');

// ---------------- 辅助：可选 pdf2zh 探测与委托 ----------------

function detectPdf2zh(customPath) {
  const candidates = [];
  if (customPath && fs.existsSync(customPath)) {
    return { available: true, path: path.resolve(customPath) };
  }
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(cmd, ['pdf2zh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const first = String(out || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return { available: true, path: first };
  } catch (e) { /* 未安装 pdf2zh */ }
  for (const p of candidates) {
    if (fs.existsSync(p)) return { available: true, path: p };
  }
  return { available: false, path: '' };
}

function translateWithPdf2zh(pdfPath, outDir, options) {
  const opts = options || {};
  const exe = opts.pdf2zhPath || detectPdf2zh().path;
  if (!exe) {
    return Promise.reject(new Error('未检测到 pdf2zh 可执行程序，已自动切换为内置 PDF 排版翻译引擎'));
  }
  fs.mkdirSync(outDir, { recursive: true });
  const args = [pdfPath, '-o', outDir];
  if (opts.targetLangCode) args.push('-lo', String(opts.targetLangCode));
  if (opts.service) args.push('-s', String(opts.service));
  if (opts.threads) args.push('-t', String(opts.threads));

  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const onAbort = () => {
      try { child.kill(); } catch (e) { /* ignore */ }
      reject(Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' }));
    };
    if (opts.signal) {
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (chunk) => {
      if (typeof opts.onLog === 'function') opts.onLog(chunk.toString('utf8'));
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (typeof opts.onLog === 'function') opts.onLog(chunk.toString('utf8'));
    });
    child.on('error', (err) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (code !== 0) {
        return reject(new Error(`pdf2zh 退出码 ${code}: ${stderr.slice(0, 260)}`));
      }
      const stem = path.basename(pdfPath, path.extname(pdfPath));
      const dualPath = path.join(outDir, `${stem}-dual.pdf`);
      const monoPath = path.join(outDir, `${stem}-mono.pdf`);
      resolve({
        dualPath: fs.existsSync(dualPath) ? dualPath : '',
        monoPath: fs.existsSync(monoPath) ? monoPath : ''
      });
    });
  });
}

// ---------------- 纯 Node.js PDF 结构化解析器 ----------------

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[++i];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === 'f') out += '\f';
      else if (next === '(' || next === ')' || next === '\\') out += next;
      else if (next === '\r' || next === '\n') {
        if (next === '\r' && raw[i + 1] === '\n') i++;
      } else if (/[0-7]/.test(next)) {
        let oct = next;
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
        out += String.fromCharCode(parseInt(oct, 8));
      } else {
        out += next;
      }
    } else {
      out += ch;
    }
  }
  // Detect UTF-16BE BOM (\xFE\xFF)
  if (out.length >= 2 && out.charCodeAt(0) === 0xfe && out.charCodeAt(1) === 0xff) {
    let u = '';
    for (let i = 2; i + 1 < out.length; i += 2) {
      u += String.fromCharCode((out.charCodeAt(i) << 8) | out.charCodeAt(i + 1));
    }
    return u;
  }
  return out;
}

function decodePdfHexString(hex, cmap) {
  const clean = String(hex || '').replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const upper = padded.toUpperCase();

  // UTF-16BE BOM
  if (upper.startsWith('FEFF') && upper.length >= 8) {
    let out = '';
    for (let i = 4; i + 3 < upper.length; i += 4) {
      out += String.fromCharCode(parseInt(upper.slice(i, i + 4), 16));
    }
    return out;
  }

  // Try ToUnicode CMap lookup (4-hex / 2-hex)
  if (cmap && cmap.size > 0) {
    let out = '';
    let i = 0;
    let matchedAny = false;
    while (i < upper.length) {
      if (i + 4 <= upper.length && cmap.has(upper.slice(i, i + 4))) {
        out += cmap.get(upper.slice(i, i + 4));
        i += 4;
        matchedAny = true;
      } else if (i + 2 <= upper.length && cmap.has(upper.slice(i, i + 2))) {
        out += cmap.get(upper.slice(i, i + 2));
        i += 2;
        matchedAny = true;
      } else {
        const code = parseInt(upper.slice(i, i + 2), 16);
        if (code >= 32 && code <= 126) out += String.fromCharCode(code);
        i += 2;
      }
    }
    if (matchedAny) return out;
  }

  // ASCII/Latin fallback
  let ascii = '';
  for (let i = 0; i < upper.length; i += 2) {
    const code = parseInt(upper.slice(i, i + 2), 16);
    if (code === 0) continue;
    ascii += String.fromCharCode(code);
  }
  return ascii;
}

function parseToUnicodeCMap(text) {
  const cmap = new Map();
  const s = String(text || '');
  // beginbfchar ... endbfchar
  const charRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = charRe.exec(s))) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm;
    while ((pm = pairRe.exec(m[1]))) {
      const src = pm[1].toUpperCase();
      const dstHex = pm[2].toUpperCase();
      let ch = '';
      for (let i = 0; i + 3 < dstHex.length; i += 4) {
        ch += String.fromCharCode(parseInt(dstHex.slice(i, i + 4), 16));
      }
      if (!ch && dstHex.length === 2) ch = String.fromCharCode(parseInt(dstHex, 16));
      if (ch) cmap.set(src, ch);
    }
  }
  // beginbfrange ... endbfrange
  const rangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = rangeRe.exec(s))) {
    const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let lm;
    while ((lm = lineRe.exec(m[1]))) {
      const start = parseInt(lm[1], 16);
      const end = parseInt(lm[2], 16);
      const dstStart = parseInt(lm[3], 16);
      const width = lm[1].length;
      if (end - start > 2048) continue;
      for (let code = start; code <= end; code++) {
        const key = code.toString(16).toUpperCase().padStart(width, '0');
        cmap.set(key, String.fromCodePoint(dstStart + (code - start)));
      }
    }
  }
  return cmap;
}

function inflatePdfStream(rawBuf, dictStr) {
  const isFlate = /\/FlateDecode\b/.test(dictStr);
  if (!isFlate) return rawBuf;
  try {
    return zlib.inflateSync(rawBuf);
  } catch (e) {
    try {
      return zlib.inflateRawSync(rawBuf);
    } catch (e2) {
      return rawBuf;
    }
  }
}

/**
 * 解析 PDF 二进制缓冲区中的所有间接对象与解码流。
 */
function parsePdfObjects(buf) {
  const latin = buf.toString('latin1');
  if (!latin.includes('%PDF-')) {
    throw new Error('无效的 PDF 文件（缺少 %PDF- 文件头）');
  }

  const objects = new Map();
  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = objRe.exec(latin))) {
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endIdx = latin.indexOf('endobj', bodyStart);
    if (endIdx < 0) break;
    const rawSection = latin.slice(bodyStart, endIdx);

    let dict = rawSection;
    let streamBuf = null;
    const streamKeyword = rawSection.indexOf('stream');
    if (streamKeyword >= 0) {
      dict = rawSection.slice(0, streamKeyword);
      let dataOffset = bodyStart + streamKeyword + 6;
      if (buf[dataOffset] === 0x0d && buf[dataOffset + 1] === 0x0a) dataOffset += 2;
      else if (buf[dataOffset] === 0x0a || buf[dataOffset] === 0x0d) dataOffset += 1;

      const endStreamRel = rawSection.lastIndexOf('endstream');
      if (endStreamRel > streamKeyword) {
        let dataEnd = bodyStart + endStreamRel;
        while (dataEnd > dataOffset && (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d)) {
          dataEnd--;
        }
        const rawSlice = buf.subarray(dataOffset, dataEnd);
        streamBuf = inflatePdfStream(rawSlice, dict);
      }
    }

    objects.set(num, { num, dict, streamBuf });
    objRe.lastIndex = endIdx + 6;
  }

  return objects;
}

/**
 * 解析 PDF 内容流中的文本操作指令，返回带字号和纵坐标的文本行。
 */
function parseContentStreamLines(streamText, cmap) {
  const lines = [];
  const s = String(streamText || '');
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let bm;

  while ((bm = btRe.exec(s))) {
    const block = bm[1];
    let fontSize = 11;
    let curY = null;
    let curLine = '';

    const flushLine = () => {
      const cleaned = curLine.replace(/\s+/g, ' ').trim();
      if (cleaned) {
        lines.push({ text: cleaned, fontSize, y: curY });
      }
      curLine = '';
    };

    // Tokenize PDF text block: strings (...), hex <...>, arrays [...], operators/numbers
    let i = 0;
    const tokens = [];
    while (i < block.length) {
      const ch = block[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '%') {
        while (i < block.length && block[i] !== '\n' && block[i] !== '\r') i++;
        continue;
      }
      if (ch === '(') {
        let depth = 1;
        let start = i + 1;
        i++;
        while (i < block.length && depth > 0) {
          if (block[i] === '\\') { i += 2; continue; }
          if (block[i] === '(') depth++;
          else if (block[i] === ')') depth--;
          i++;
        }
        tokens.push({ type: 'str', value: decodePdfLiteralString(block.slice(start, i - 1)) });
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end < 0) break;
        tokens.push({ type: 'hex', value: decodePdfHexString(block.slice(i + 1, end), cmap) });
        i = end + 1;
        continue;
      }
      if (ch === '[') {
        const arr = [];
        i++;
        while (i < block.length && block[i] !== ']') {
          if (/\s/.test(block[i])) { i++; continue; }
          if (block[i] === '(') {
            let depth = 1;
            const start = i + 1;
            i++;
            while (i < block.length && depth > 0) {
              if (block[i] === '\\') { i += 2; continue; }
              if (block[i] === '(') depth++;
              else if (block[i] === ')') depth--;
              i++;
            }
            arr.push({ type: 'str', value: decodePdfLiteralString(block.slice(start, i - 1)) });
          } else if (block[i] === '<') {
            const end = block.indexOf('>', i + 1);
            if (end < 0) break;
            arr.push({ type: 'hex', value: decodePdfHexString(block.slice(i + 1, end), cmap) });
            i = end + 1;
          } else {
            let start = i;
            while (i < block.length && !/[\s\[\]()<>]/.test(block[i])) i++;
            arr.push({ type: 'num', value: Number(block.slice(start, i)) });
          }
        }
        if (block[i] === ']') i++;
        tokens.push({ type: 'arr', value: arr });
        continue;
      }
      let start = i;
      while (i < block.length && !/[\s\[\]()<>]/.test(block[i])) i++;
      tokens.push({ type: 'word', value: block.slice(start, i) });
    }

    const operands = [];
    for (const tok of tokens) {
      if (tok.type === 'word' && /^(Tf|Td|TD|Tm|T\*|Tj|TJ|'|")$/.test(tok.value)) {
        const op = tok.value;
        if (op === 'Tf' && operands.length >= 2) {
          const sz = Number(operands[operands.length - 1].value);
          if (Number.isFinite(sz) && sz > 0) {
            if (curLine.trim() && Math.abs(sz - fontSize) > 0.5) flushLine();
            fontSize = sz;
          }
        } else if ((op === 'Td' || op === 'TD') && operands.length >= 2) {
          const dy = Number(operands[operands.length - 1].value);
          if (Number.isFinite(dy) && Math.abs(dy) > 0.5) {
            flushLine();
            curY = curY === null ? dy : curY + dy;
          }
        } else if (op === 'Tm' && operands.length >= 6) {
          const newY = Number(operands[operands.length - 1].value);
          const scaleY = Math.abs(Number(operands[operands.length - 3].value));
          if (Number.isFinite(scaleY) && scaleY > 3 && fontSize <= 1.5) fontSize = scaleY;
          if (curY !== null && Number.isFinite(newY) && Math.abs(newY - curY) > 1.5) {
            flushLine();
          }
          if (Number.isFinite(newY)) curY = newY;
        } else if (op === 'T*') {
          flushLine();
          if (curY !== null) curY -= fontSize * 1.2;
        } else if ((op === 'Tj' || op === "'" || op === '"') && operands.length >= 1) {
          if (op === "'" || op === '"') flushLine();
          const last = operands[operands.length - 1];
          if (last && (last.type === 'str' || last.type === 'hex')) {
            curLine += last.value;
          }
        } else if (op === 'TJ' && operands.length >= 1) {
          const last = operands[operands.length - 1];
          if (last && last.type === 'arr') {
            for (const item of last.value) {
              if (item.type === 'str' || item.type === 'hex') curLine += item.value;
              else if (item.type === 'num' && item.value < -180) curLine += ' ';
            }
          }
        }
        operands.length = 0;
      } else {
        operands.push(tok);
      }
    }
    flushLine();
  }

  return lines;
}

/**
 * 将单页的 PDF 文本行合并为语义块（标题 / 公式 / 列表 / 段落）。
 */
function groupLinesIntoBlocks(lines, pageNum) {
  if (!lines.length) return [];
  const sizes = lines.map((l) => l.fontSize).filter((n) => n > 0).sort((a, b) => a - b);
  const medianSize = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 11;

  const blocks = [];
  let cur = null;

  const flush = () => {
    if (!cur) return;
    const text = cur.parts.join(' ').replace(/\s+/g, ' ').replace(/-\s+/g, '').trim();
    if (text) {
      let kind = cur.kind;
      if (kind === 'paragraph' && isLikelyFormulaLine(text)) kind = 'formula';
      blocks.push({ page: pageNum, kind, fontSize: cur.fontSize, text });
    }
    cur = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isHeading = line.fontSize >= medianSize * 1.18 && line.text.length <= 140;
    const isFormula = isLikelyFormulaLine(line.text);
    const isList = /^(?:[-•*·]|\d+[.)])\s+/.test(line.text);
    const kind = isHeading ? 'heading' : (isFormula ? 'formula' : (isList ? 'list' : 'paragraph'));

    if (!cur) {
      cur = { kind, fontSize: line.fontSize, lastY: line.y, parts: [line.text] };
      continue;
    }

    const yGap = (cur.lastY !== null && line.y !== null) ? Math.abs(cur.lastY - line.y) : 0;
    const largeGap = yGap > Math.max(cur.fontSize * 1.65, 18);
    const sameKindMergeable = kind === 'paragraph' && cur.kind === 'paragraph' && !largeGap;

    if (sameKindMergeable) {
      cur.parts.push(line.text);
      cur.lastY = line.y;
    } else {
      flush();
      cur = { kind, fontSize: line.fontSize, lastY: line.y, parts: [line.text] };
    }
  }
  flush();

  return blocks;
}

/**
 * 纯 Node.js 提取 PDF 文档的结构化章节与语义块。
 */
function extractPdfBook(filePathOrBuffer, filenameHint) {
  const buf = Buffer.isBuffer(filePathOrBuffer) ? filePathOrBuffer : fs.readFileSync(filePathOrBuffer);
  const objects = parsePdfObjects(buf);

  // Merge all ToUnicode CMaps present in document
  const mergedCmap = new Map();
  for (const obj of objects.values()) {
    if (obj.streamBuf) {
      const txt = obj.streamBuf.toString('latin1');
      if (txt.includes('beginbfchar') || txt.includes('beginbfrange')) {
        const cm = parseToUnicodeCMap(txt);
        for (const [k, v] of cm.entries()) mergedCmap.set(k, v);
      }
    }
  }

  // Extract metadata title if present
  let docTitle = filenameHint ? path.basename(filenameHint, path.extname(filenameHint)) : 'PDF 文档';
  for (const obj of objects.values()) {
    const tm = /\/Title\s*\(([^)]{1,200})\)/.exec(obj.dict);
    if (tm) {
      const decoded = decodePdfLiteralString(tm[1]).trim();
      if (decoded) { docTitle = decoded; break; }
    }
  }

  // Find /Type /Page objects (not /Pages)
  const pageObjs = [];
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
      pageObjs.push(obj);
    }
  }

  const pages = [];
  for (let pIdx = 0; pIdx < pageObjs.length; pIdx++) {
    const pObj = pageObjs[pIdx];
    const contentRefs = [];
    const arrMatch = /\/Contents\s*\[([\s\S]*?)\]/.exec(pObj.dict);
    if (arrMatch) {
      const refRe = /(\d+)\s+\d+\s+R/g;
      let rm;
      while ((rm = refRe.exec(arrMatch[1]))) contentRefs.push(Number(rm[1]));
    } else {
      const singleMatch = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pObj.dict);
      if (singleMatch) contentRefs.push(Number(singleMatch[1]));
    }

    let combinedStream = '';
    for (const refNum of contentRefs) {
      const target = objects.get(refNum);
      if (target && target.streamBuf) {
        combinedStream += `\n${target.streamBuf.toString('latin1')}`;
      }
    }

    const lines = parseContentStreamLines(combinedStream, mergedCmap);
    const blocks = groupLinesIntoBlocks(lines, pIdx + 1);
    pages.push({ page: pIdx + 1, blocks });
  }

  // Fallback if PDF had stream text without standard /Type /Page structure
  if (pages.length === 0) {
    const allLines = [];
    for (const obj of objects.values()) {
      if (!obj.streamBuf) continue;
      const txt = obj.streamBuf.toString('latin1');
      if (txt.includes('BT') && txt.includes('ET')) {
        allLines.push(...parseContentStreamLines(txt, mergedCmap));
      }
    }
    if (allLines.length) {
      pages.push({ page: 1, blocks: groupLinesIntoBlocks(allLines, 1) });
    }
  }

  // Group pages into chapters (1 chapter per detected major heading or every 5 pages)
  const chapters = [];
  let currentChapter = null;

  for (const pg of pages) {
    for (const blk of pg.blocks) {
      if (blk.kind === 'heading' && (!currentChapter || currentChapter.blocks.length >= 2)) {
        currentChapter = {
          index: chapters.length,
          title: blk.text.slice(0, 80),
          pageStart: pg.page,
          blocks: [blk]
        };
        chapters.push(currentChapter);
      } else {
        if (!currentChapter) {
          currentChapter = {
            index: chapters.length,
            title: `第 ${pg.page} 页`,
            pageStart: pg.page,
            blocks: []
          };
          chapters.push(currentChapter);
        }
        currentChapter.blocks.push(blk);
      }
    }
  }

  const totalBlocks = chapters.reduce((s, c) => s + c.blocks.length, 0);
  const totalChars = chapters.reduce((s, c) => s + c.blocks.reduce((a, b) => a + b.text.length, 0), 0);

  return {
    format: 'pdf',
    title: docTitle,
    author: '',
    pageCount: pages.length,
    chapters,
    totalBlocks,
    totalChars
  };
}

// ---------------- TXT / Markdown 电子书分章解析 ----------------

const CHAPTER_HEADING_RE = /^(?:#{1,3}\s+.+|第[零一二三四五六七八九十百千万0-9]+[章节回卷部篇集节](?:[\s：:.-].*)?|Chapter\s+[0-9IVXivx]+(?:[\s:.-].*)?|CHAPTER\s+[0-9IVXivx]+(?:[\s:.-].*)?|Part\s+[0-9IVXivx]+(?:[\s:.-].*)?)$/;

function parseTextBook(content, filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const isMd = ext === '.md' || ext === '.markdown';
  const title = filename ? path.basename(filename, ext) : '电子书文档';
  const lines = String(content || '').replace(/\r\n/g, '\n').split('\n');

  const rawChapters = [];
  let curChapter = { title: title || '第 1 部分', blocks: [] };
  let paraBuf = [];
  let inCodeFence = false;
  let codeBuf = [];

  const flushPara = () => {
    if (!paraBuf.length) return;
    const text = paraBuf.join('\n').trim();
    paraBuf = [];
    if (!text) return;
    const kind = isLikelyFormulaLine(text) ? 'formula' : 'paragraph';
    curChapter.blocks.push({ kind, text });
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (/^```/.test(trimmed)) {
      flushPara();
      if (!inCodeFence) {
        inCodeFence = true;
        codeBuf = [rawLine];
      } else {
        codeBuf.push(rawLine);
        curChapter.blocks.push({ kind: 'code', text: codeBuf.join('\n') });
        codeBuf = [];
        inCodeFence = false;
      }
      continue;
    }
    if (inCodeFence) {
      codeBuf.push(rawLine);
      continue;
    }

    if (!trimmed) {
      flushPara();
      continue;
    }

    const mdHeading = isMd ? /^(#{1,6})\s+(.+)$/.exec(trimmed) : null;
    if (mdHeading) {
      flushPara();
      const level = mdHeading[1].length;
      const headingText = mdHeading[2].trim();
      if (level <= 2 && curChapter.blocks.length > 0) {
        rawChapters.push(curChapter);
        curChapter = { title: headingText.slice(0, 80), blocks: [] };
      } else if (curChapter.blocks.length === 0) {
        curChapter.title = headingText.slice(0, 80);
      }
      curChapter.blocks.push({ kind: 'heading', level, text: headingText });
      continue;
    }

    if (!isMd && CHAPTER_HEADING_RE.test(trimmed) && trimmed.length <= 90) {
      flushPara();
      if (curChapter.blocks.length > 0) {
        rawChapters.push(curChapter);
        curChapter = { title: trimmed.slice(0, 80), blocks: [] };
      } else {
        curChapter.title = trimmed.slice(0, 80);
      }
      curChapter.blocks.push({ kind: 'heading', level: 2, text: trimmed });
      continue;
    }

    if (isMd && /^>\s+/.test(trimmed)) {
      flushPara();
      curChapter.blocks.push({ kind: 'blockquote', text: trimmed.replace(/^>\s+/, '') });
      continue;
    }

    if (isMd && /^[-*+]\s+/.test(trimmed)) {
      flushPara();
      curChapter.blocks.push({ kind: 'list', text: trimmed.replace(/^[-*+]\s+/, '') });
      continue;
    }

    if (/^\$\$[\s\S]+\$\$$/.test(trimmed)) {
      flushPara();
      curChapter.blocks.push({ kind: 'formula', text: trimmed });
      continue;
    }

    paraBuf.push(rawLine.trimEnd());
  }

  flushPara();
  if (inCodeFence && codeBuf.length) {
    curChapter.blocks.push({ kind: 'code', text: codeBuf.join('\n') });
  }
  if (curChapter.blocks.length > 0 || rawChapters.length === 0) {
    rawChapters.push(curChapter);
  }

  // If plain TXT had only 1 giant chapter (> 8000 chars), auto-split into balanced chapters
  let finalChapters = rawChapters;
  if (rawChapters.length === 1) {
    const ch = rawChapters[0];
    const totalLen = ch.blocks.reduce((s, b) => s + b.text.length, 0);
    if (totalLen > 8000 && ch.blocks.length > 6) {
      finalChapters = [];
      let chunk = [];
      let chunkChars = 0;
      for (const blk of ch.blocks) {
        if (chunkChars >= 5500 && chunk.length > 0) {
          finalChapters.push({ title: `第 ${finalChapters.length + 1} 部分`, blocks: chunk });
          chunk = [];
          chunkChars = 0;
        }
        chunk.push(blk);
        chunkChars += blk.text.length;
      }
      if (chunk.length) {
        finalChapters.push({ title: `第 ${finalChapters.length + 1} 部分`, blocks: chunk });
      }
    }
  }

  const chapters = finalChapters.map((c, idx) => ({
    index: idx,
    title: c.title,
    blocks: c.blocks,
    blockCount: c.blocks.length,
    charCount: c.blocks.reduce((s, b) => s + b.text.length, 0)
  }));

  return {
    format: isMd ? 'md' : 'txt',
    title,
    author: '',
    chapters,
    totalBlocks: chapters.reduce((s, c) => s + c.blockCount, 0),
    totalChars: chapters.reduce((s, c) => s + c.charCount, 0)
  };
}

/**
 * 统一检查 PDF / TXT / MD 文档结构与缓存命中情况。
 */
function inspectDocument(filePathOrBuffer, filename, options) {
  const opts = options || {};
  const ext = path.extname(String(filename || (typeof filePathOrBuffer === 'string' ? filePathOrBuffer : ''))).toLowerCase();
  let parsed;
  if (ext === '.pdf') {
    parsed = extractPdfBook(filePathOrBuffer, filename);
  } else {
    const content = Buffer.isBuffer(filePathOrBuffer)
      ? filePathOrBuffer.toString('utf8')
      : fs.readFileSync(filePathOrBuffer, 'utf8');
    parsed = parseTextBook(content, filename || (typeof filePathOrBuffer === 'string' ? filePathOrBuffer : 'book.txt'));
  }

  const cache = opts.cache || null;
  const cacheCfg = opts.cacheConfig || {};
  let cachedBlocks = 0;

  const chapters = parsed.chapters.map((ch) => {
    let chCached = 0;
    if (cache) {
      for (const blk of ch.blocks) {
        if (blk.kind === 'code' || blk.kind === 'formula') {
          chCached++;
        } else if (cache.has(TranslationCache.makeKey(blk.text, cacheCfg))) {
          chCached++;
        }
      }
    }
    cachedBlocks += chCached;
    return {
      index: ch.index,
      title: ch.title,
      blockCount: ch.blocks.length,
      charCount: ch.blocks.reduce((s, b) => s + b.text.length, 0),
      cachedCount: chCached,
      sample: ch.blocks.slice(0, 2).map((b) => b.text)
    };
  });

  return {
    ...parsed,
    chapters,
    cachedBlocks
  };
}

/**
 * 翻译结构化文档（PDF / TXT / MD）。
 */
async function translateDocument(parsedBook, config, hooks) {
  const cfg = Object.assign({ bilingualMode: 'bilingual', targetLang: '简体中文' }, config || {});
  const h = hooks || {};
  const selectedSet = Array.isArray(cfg.selectedChapters) && cfg.selectedChapters.length > 0
    ? new Set(cfg.selectedChapters.map(Number))
    : null;

  const activeChapters = parsedBook.chapters.filter((c) => !selectedSet || selectedSet.has(c.index));
  const grandTotal = activeChapters.reduce((s, c) => s + c.blocks.length, 0);

  let globalDone = 0;
  let globalCacheHits = 0;
  const translatedChapters = [];

  for (const ch of parsedBook.chapters) {
    if (h.signal && h.signal.aborted) {
      throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
    }
    const enabled = !selectedSet || selectedSet.has(ch.index);
    if (!enabled || ch.blocks.length === 0) {
      translatedChapters.push({
        index: ch.index,
        title: ch.title,
        pairs: ch.blocks.map((b) => ({
          kind: b.kind,
          level: b.level,
          original: b.text,
          translated: ''
        }))
      });
      continue;
    }

    const workItems = ch.blocks.map((b) => ({
      text: (b.kind === 'code' || b.kind === 'formula') ? '' : b.text,
      rawText: b.text,
      kind: b.kind,
      level: b.level
    }));

    const results = await translateBlocks(workItems, cfg, {
      cache: h.cache || null,
      signal: h.signal || null,
      onItem: (ev) => {
        globalDone++;
        if (ev.fromCache) globalCacheHits++;
        const finalTr = (ev.block.kind === 'code' || ev.block.kind === 'formula')
          ? ev.block.rawText
          : (ev.translated || ev.block.rawText);

        if (typeof h.onProgress === 'function') {
          h.onProgress({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            chapterDone: ev.done,
            chapterTotal: ev.total,
            done: globalDone,
            total: Math.max(1, grandTotal),
            percent: Math.min(100, Math.round((globalDone / Math.max(1, grandTotal)) * 100)),
            cacheHits: globalCacheHits
          });
        }
        if (typeof h.onPreview === 'function') {
          h.onPreview({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            blockIndex: ev.index,
            tag: ev.block.kind,
            original: ev.block.rawText,
            translated: finalTr,
            fromCache: ev.fromCache
          });
        }
      }
    });

    translatedChapters.push({
      index: ch.index,
      title: ch.title,
      pairs: ch.blocks.map((b, idx) => {
        const res = results[idx];
        const tr = (b.kind === 'code' || b.kind === 'formula' || isNonTranslatable(b.text))
          ? b.text
          : ((res && res.text) || b.text);
        return {
          kind: b.kind,
          level: b.level,
          original: b.text,
          translated: tr
        };
      })
    });
  }

  return {
    title: parsedBook.title,
    author: parsedBook.author || '',
    format: parsedBook.format,
    chapters: translatedChapters,
    stats: {
      totalChapters: parsedBook.chapters.length,
      totalBlocks: grandTotal,
      cacheHits: globalCacheHits
    }
  };
}

// ---------------- 双语 HTML / Markdown / Electron PDF 导出 ----------------

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInlineMathAwareHtml(text) {
  const safe = escHtml(text);
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE000MATH${idx}\uE001`;
  };
  const out = safe
    .replace(/`([^`\r\n]+)`/g, (_, code) => stash(`<code>${code}</code>`))
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => stash(`<span class="bt-math-block">$$${expr}$$</span>`))
    .replace(/(?<!\\)\$([^$\r\n]+?)\$/g, (_, expr) => stash(`<span class="bt-math-inline">$${expr}$</span>`));
  return out.replace(/\uE000MATH(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] || '');
}

/**
 * 生成出版级双语对照 / 纯译文 / 左右分栏 HTML（适配打印与 Electron printToPDF）。
 */
function generateBilingualHtml(translatedBook, options) {
  const opts = Object.assign({
    bilingualMode: 'bilingual',
    targetLang: '简体中文',
    enableKatexCdn: false
  }, options || {});
  const mode = opts.bilingualMode;
  const title = translatedBook.title || '双语译本';
  const chapters = translatedBook.chapters || [];

  const tocHtml = chapters.length > 1
    ? `<nav class="bt-toc"><h2>目录 / Contents</h2><ol>${chapters.map((c, i) =>
        `<li><a href="#ch-${i}">${escHtml(c.title || `第 ${i + 1} 章`)}</a></li>`
      ).join('')}</ol></nav>`
    : '';

  const bodySections = chapters.map((ch, chIdx) => {
    const pairsHtml = (ch.pairs || []).map((pair) => {
      if (pair.kind === 'code') {
        const cleanCode = String(pair.original || '').replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '');
        return `<pre class="bt-code"><code>${escHtml(cleanCode)}</code></pre>`;
      }
      if (pair.kind === 'formula') {
        return `<div class="bt-formula">${escHtml(pair.original)}</div>`;
      }

      const tag = pair.kind === 'heading' ? `h${Math.min(4, Math.max(2, Number(pair.level) || 2))}` : 'p';
      const origHtml = renderInlineMathAwareHtml(pair.original);
      const transHtml = renderInlineMathAwareHtml(pair.translated || pair.original);

      if (mode === 'mono') {
        return `<${tag} class="bt-mono-block">${transHtml}</${tag}>`;
      }
      if (mode === 'side_by_side') {
        return `<div class="bt-sbs-row ${pair.kind === 'heading' ? 'bt-sbs-heading' : ''}">`
          + `<div class="bt-col-orig"><${tag}>${origHtml}</${tag}></div>`
          + `<div class="bt-col-trans"><${tag}>${transHtml}</${tag}></div>`
          + `</div>`;
      }
      // Default: interleaved bilingual
      return `<div class="bt-pair">`
        + `<${tag} class="bt-orig">${origHtml}</${tag}>`
        + (pair.translated && pair.translated !== pair.original
          ? `<${tag} class="bt-trans">${transHtml}</${tag}>`
          : '')
        + `</div>`;
    }).join('\n');

    return `<section class="bt-chapter" id="ch-${chIdx}">\n<h2 class="bt-chapter-title">${escHtml(ch.title || `第 ${chIdx + 1} 章`)}</h2>\n${pairsHtml}\n</section>`;
  }).join('\n');

  const katexTags = opts.enableKatexCdn
    ? `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css">\n`
      + `<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>\n`
      + `<script defer src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js" onload="renderMathInElement(document.body,{delimiters:[{left:'$$',right:'$$',display:true},{left:'$',right:'$',display:false}]});"></script>`
    : '';

  const modeLabel = mode === 'side_by_side' ? '左右分栏双语版' : (mode === 'mono' ? '纯译文版' : '双语对照版');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)} · ${modeLabel}</title>
${katexTags}
<style>
  @page { size: A4; margin: 16mm 15mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0 auto;
    max-width: ${mode === 'side_by_side' ? '1060px' : '820px'};
    padding: 28px 32px;
    color: #0f172a;
    background: #ffffff;
    font-family: "Noto Serif SC", "Source Han Serif SC", "PingFang SC", "Microsoft YaHei", Georgia, serif;
    font-size: 14px;
    line-height: 1.75;
  }
  .bt-cover {
    border-bottom: 2px solid #4f46e5;
    padding-bottom: 16px;
    margin-bottom: 24px;
  }
  .bt-cover h1 { margin: 0 0 6px; font-size: 24px; color: #0f172a; }
  .bt-cover .bt-meta { color: #64748b; font-size: 12.5px; }
  .bt-toc {
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 14px 20px;
    margin-bottom: 28px;
  }
  .bt-toc h2 { margin: 0 0 8px; font-size: 15px; color: #334155; }
  .bt-toc ol { margin: 0; padding-left: 20px; columns: 2; column-gap: 24px; }
  .bt-toc a { color: #4f46e5; text-decoration: none; }
  .bt-chapter { margin-bottom: 32px; }
  .bt-chapter-title {
    font-size: 18px;
    color: #1e1b4b;
    border-bottom: 1px solid #e2e8f0;
    padding-bottom: 6px;
    margin: 26px 0 14px;
    page-break-after: avoid;
    break-after: avoid;
  }
  .bt-pair { margin-bottom: 14px; page-break-inside: avoid; break-inside: avoid; }
  .bt-orig { margin: 0 0 4px; color: #475569; font-size: 13.5px; }
  .bt-trans {
    margin: 0;
    padding: 4px 0 4px 12px;
    border-left: 3px solid #4f46e5;
    color: #0f172a;
    font-size: 14.5px;
    background: #fafbff;
  }
  .bt-sbs-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 20px;
    padding: 8px 0;
    border-bottom: 1px dashed #e2e8f0;
    page-break-inside: avoid;
    break-inside: avoid;
  }
  .bt-sbs-heading { border-bottom: 1px solid #cbd5e1; font-weight: 700; }
  .bt-col-orig > *, .bt-col-trans > * { margin: 0; }
  .bt-col-orig { color: #475569; font-size: 13.5px; }
  .bt-col-trans { color: #0f172a; padding-left: 14px; border-left: 2px solid #c7d2fe; }
  .bt-formula {
    margin: 12px 0;
    padding: 10px 14px;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    font-family: "Cambria Math", "STIX Two Math", Georgia, serif;
    font-style: italic;
    text-align: center;
    overflow-x: auto;
    page-break-inside: avoid;
  }
  .bt-math-inline {
    font-family: "Cambria Math", "STIX Two Math", Georgia, serif;
    font-style: italic;
    background: #f1f5f9;
    padding: 0 4px;
    border-radius: 3px;
  }
  .bt-code {
    background: #0f172a;
    color: #e2e8f0;
    padding: 12px 14px;
    border-radius: 8px;
    font-family: Consolas, "Cascadia Mono", monospace;
    font-size: 12.5px;
    overflow-x: auto;
    white-space: pre-wrap;
    page-break-inside: avoid;
  }
  code {
    background: #f1f5f9;
    padding: 1px 5px;
    border-radius: 4px;
    font-family: Consolas, monospace;
    font-size: 0.92em;
  }
  @media print {
    body { max-width: none; padding: 0; }
    .bt-toc { page-break-after: always; }
  }
</style>
</head>
<body data-bilingual-mode="${escHtml(mode)}">
  <header class="bt-cover">
    <h1>${escHtml(title)}</h1>
    <div class="bt-meta">${translatedBook.author ? `作者：${escHtml(translatedBook.author)} · ` : ''}${modeLabel} · 目标语言：${escHtml(opts.targetLang)} · 共 ${chapters.length} 章</div>
  </header>
  ${tocHtml}
  <main>${bodySections}</main>
</body>
</html>`;
}

/**
 * 生成纯 Node 双语 / 纯译文 / 左右分栏 Markdown 文档。
 */
function generateBilingualMarkdown(translatedBook, options) {
  const opts = Object.assign({ bilingualMode: 'bilingual' }, options || {});
  const mode = opts.bilingualMode;
  const lines = [`# ${translatedBook.title || '双语译本'}`, ''];

  for (const ch of (translatedBook.chapters || [])) {
    lines.push(`## ${ch.title || '章节'}`, '');
    if (mode === 'side_by_side') {
      lines.push('| 原文 | 译文 |', '| --- | --- |');
      for (const p of (ch.pairs || [])) {
        const o = String(p.original || '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
        const t = String(p.translated || p.original || '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
        lines.push(`| ${o} | ${t} |`);
      }
      lines.push('');
      continue;
    }

    for (const p of (ch.pairs || [])) {
      if (p.kind === 'code') {
        const block = String(p.original || '');
        lines.push(block.startsWith('```') ? block : '```\n' + block + '\n```', '');
        continue;
      }
      if (p.kind === 'formula') {
        lines.push(p.original, '');
        continue;
      }
      if (mode === 'mono') {
        if (p.kind === 'heading') lines.push(`### ${p.translated || p.original}`, '');
        else lines.push(p.translated || p.original, '');
      } else {
        if (p.kind === 'heading') {
          lines.push(`### ${p.original}`, `> ${p.translated || p.original}`, '');
        } else {
          lines.push(p.original);
          if (p.translated && p.translated !== p.original) {
            lines.push(`> ${p.translated}`);
          }
          lines.push('');
        }
      }
    }
  }

  return lines.join('\n').trim() + '\n';
}

/**
 * 利用 Electron 内置 webContents.printToPDF 将双语 HTML 渲染为高清排版 PDF。
 * 大文件写入临时 HTML 后使用 loadFile 避免 data: URL 长度限制。
 */
async function renderHtmlToPdf(htmlString, options) {
  const opts = options || {};
  let electronMod = opts.electron || null;
  if (!electronMod) {
    try { electronMod = require('electron'); } catch (e) { electronMod = null; }
  }
  const BrowserWindow = electronMod && electronMod.BrowserWindow;
  if (!BrowserWindow) {
    throw new Error('当前非 Electron 环境，无法调用 printToPDF');
  }

  const tmpDir = opts.tmpDir || os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpHtml = path.join(tmpDir, `booktrans-print-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`);
  fs.writeFileSync(tmpHtml, String(htmlString || ''), 'utf8');

  const win = new BrowserWindow({
    show: false,
    width: 1120,
    height: 1400,
    webPreferences: { contextIsolation: true, nodeIntegration: false }
  });

  try {
    if (!win.webContents || typeof win.webContents.printToPDF !== 'function') {
      throw new Error('当前插件隔离环境不支持 webContents.printToPDF，已为您保留可打印的双语 HTML 文件');
    }
    await win.loadFile(tmpHtml);
    const pdfBuf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: opts.pageSize || 'A4',
      preferCSSPageSize: true,
      margins: { top: 0, bottom: 0, left: 0, right: 0 }
    });
    return Buffer.isBuffer(pdfBuf) ? pdfBuf : Buffer.from(pdfBuf);
  } finally {
    if (!win.isDestroyed()) {
      try { win.destroy(); } catch (e) { /* ignore */ }
    }
    try { fs.unlinkSync(tmpHtml); } catch (e) { /* ignore */ }
  }
}

module.exports = {
  detectPdf2zh,
  translateWithPdf2zh,
  parsePdfObjects,
  parseContentStreamLines,
  parseToUnicodeCMap,
  extractPdfBook,
  parseTextBook,
  inspectDocument,
  translateDocument,
  renderInlineMathAwareHtml,
  generateBilingualHtml,
  generateBilingualMarkdown,
  renderHtmlToPdf
};
