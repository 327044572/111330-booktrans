/**
 * 数学公式 / 代码块 / 行内标签 / 学术引用占位符保护与无损还原引擎 + 术语表解析。
 *
 * 在送入 AI 翻译前，把 <math>、<code>、<pre>、LaTeX ($...$ / $$...$$ / \[...\] / \(...\))、
 * Markdown 代码块、URL、学术引用 ([1, 2]) 及行内非文本标签替换为稳定占位符 ⟦PH0⟧，
 * 翻译完成后再精准还原（兼容 LLM 偶尔插入的空格或全角括号变体）。
 */

'use strict';

function protectSegments(text, options) {
  const opts = Object.assign({
    protectFormulas: true,
    protectCode: true,
    protectCitations: true,
    protectHtmlTags: false,
    protectUrls: true
  }, options || {});

  const placeholders = [];
  let out = String(text || '');

  const hold = (match, kind) => {
    const idx = placeholders.length;
    const token = `⟦PH${idx}⟧`;
    placeholders.push({ idx, token, original: match, kind });
    return token;
  };

  // 1. Protect MathML & HTML <pre>/<code>/<svg> blocks first (highest priority)
  if (opts.protectFormulas) {
    out = out.replace(/<math\b[^>]*>[\s\S]*?<\/math>/gi, (m) => hold(m, 'mathml'));
  }
  if (opts.protectCode) {
    out = out.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, (m) => hold(m, 'pre'));
    out = out.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, (m) => hold(m, 'code'));
    // Fenced Markdown code blocks
    out = out.replace(/```[\s\S]*?```/g, (m) => hold(m, 'md-code-block'));
    // Inline Markdown code spans
    out = out.replace(/`[^`\r\n]+`/g, (m) => hold(m, 'md-code-inline'));
  }

  // 2. Protect LaTeX math equations
  if (opts.protectFormulas) {
    // Display math $$...$$
    out = out.replace(/\$\$[\s\S]+?\$\$/g, (m) => hold(m, 'latex-display'));
    // Display math \[...\]
    out = out.replace(/\\\[[\s\S]+?\\\]/g, (m) => hold(m, 'latex-bracket'));
    // Inline math \(...\)
    out = out.replace(/\\\([\s\S]+?\\\)/g, (m) => hold(m, 'latex-paren'));
    // Inline math $...$ (avoid currency like "$10 and $20" by requiring no leading/trailing space and non-digit-only or LaTeX symbols)
    out = out.replace(/(?<!\\)\$(?!\s)([^$\r\n]+?)(?<!\s)\$/g, (m, inner) => {
      // Heuristic: skip plain currency like $100 or $19.99 unless it has math operators/letters
      if (/^\d+(?:[.,]\d+)?$/.test(inner.trim())) return m;
      return hold(m, 'latex-inline');
    });
    // LaTeX environments \begin{equation}...\end{equation} etc.
    out = out.replace(/\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?|matrix|pmatrix|bmatrix|cases)\}[\s\S]*?\\end\{\1\}/g,
      (m) => hold(m, 'latex-env'));
  }

  // 3. Protect inline HTML/XHTML tags (for EPUB XHTML paragraphs) while keeping inner translatable text intact
  if (opts.protectHtmlTags) {
    // Keep self-closing tags like <img .../>, <br/>, <hr/>, <svg>...</svg> whole
    out = out.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, (m) => hold(m, 'svg'));
    out = out.replace(/<img\b[^>]*\/?>/gi, (m) => hold(m, 'img'));
    out = out.replace(/<br\s*\/?>/gi, (m) => hold(m, 'br'));
    // Protect footnote/superscript links like <a ...><sup>1</sup></a>
    out = out.replace(/<a\b[^>]*>\s*<sup\b[^>]*>[\s\S]*?<\/sup>\s*<\/a>/gi, (m) => hold(m, 'footnote'));
    out = out.replace(/<sup\b[^>]*>\s*[\[\(]?\d+[\]\)]?\s*<\/sup>/gi, (m) => hold(m, 'sup-ref'));
    // Protect remaining opening/closing inline tags so XML well-formedness is preserved
    out = out.replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*)?\/?>/g, (m) => hold(m, 'tag'));
  }

  // 4. Protect URLs
  if (opts.protectUrls) {
    out = out.replace(/https?:\/\/[^\s<>"')\]}]+/g, (m) => hold(m, 'url'));
  }

  // 5. Protect academic citations like [1], [1, 2], [3-7], [12, 14–16]
  if (opts.protectCitations) {
    out = out.replace(/\[\s*\d+(?:\s*[-–,]\s*\d+)*\s*\]/g, (m) => hold(m, 'citation'));
  }

  return {
    text: out,
    placeholders,
    hasProtected: placeholders.length > 0
  };
}

/**
 * 将译文中的占位符无损还原。
 * 兼容 LLM 可能输出的变体：⟦PH0⟧ / ⟦ PH 0 ⟧ / [PH0] / [[PH0]] / 【PH0】
 */
function restoreSegments(translatedText, placeholders) {
  let out = String(translatedText || '');
  if (!Array.isArray(placeholders) || placeholders.length === 0) return out;

  // Restore in reverse order so nested/adjacent indices never collide
  for (let i = placeholders.length - 1; i >= 0; i--) {
    const p = placeholders[i];
    const re = new RegExp(`(?:⟦|\\[\\[?|【)\\s*PH\\s*_?\\s*${p.idx}\\s*(?:⟧|\\]\\]?|】)`, 'gi');
    if (re.test(out)) {
      out = out.replace(re, () => p.original);
    }
  }
  return out;
}

/**
 * 检查占位符保留完整度（用于质量诊断或触发重译）
 */
function verifyPlaceholders(translatedText, placeholders) {
  if (!Array.isArray(placeholders) || !placeholders.length) {
    return { ok: true, missing: [] };
  }
  const s = String(translatedText || '');
  const missing = [];
  for (const p of placeholders) {
    const re = new RegExp(`(?:⟦|\\[\\[?|【)\\s*PH\\s*_?\\s*${p.idx}\\s*(?:⟧|\\]\\]?|】)`, 'i');
    if (!re.test(s)) missing.push(p.token);
  }
  return { ok: missing.length === 0, missing };
}

/**
 * 检测文本是否几乎完全是公式/代码/数字/符号（不需要送去翻译，直接原样保留）
 */
function isNonTranslatable(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  // Strip already-placed placeholders and whitespace
  const stripped = s
    .replace(/⟦PH\d+⟧/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/[\d\s.,;:!?()[\]{}<>+\-*/=^_|\\~@#$%&"'`·•—–…]+/g, '');
  return stripped.length === 0;
}

/**
 * 检测纯文本块是否为独立数学公式行（用于 PDF 提取文本）
 */
function isLikelyFormulaLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  if (/^\$\$[\s\S]+\$\$$/.test(s) || /^\\\[[\s\S]+\\\]$/.test(s)) return true;
  const mathSymbols = (s.match(/[∑∏∫∮∂∇∀∃∈∉⊂⊃∪∩≈≠≤≥±×÷√∞λμσθαβγδεπΩΣΔ→←↔⇒⇔]/g) || []).length;
  const eqCount = (s.match(/[=<>≤≥≈≠]/g) || []).length;
  const letters = (s.match(/[A-Za-z\u4e00-\u9fff]/g) || []).length;
  if (mathSymbols >= 2 && letters < 35) return true;
  if (eqCount >= 1 && mathSymbols >= 1 && s.length < 120) return true;
  return false;
}

/**
 * 解析术语表文本，支持格式：
 *   Transformer=变换器
 *   Attention => 注意力机制
 *   Backpropagation: 反向传播
 *   Token\t词元
 */
function parseGlossary(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter((it) => it && String(it.source || '').trim() && String(it.target || '').trim())
      .map((it) => ({ source: String(it.source).trim(), target: String(it.target).trim() }));
  }
  const lines = String(raw || '').split(/\r?\n/);
  const map = new Map();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    const m = /^(.+?)(?:\s*(?:=>|->|=|\t|:|：)\s*)(.+)$/.exec(trimmed);
    if (!m) continue;
    const source = m[1].trim();
    const target = m[2].trim();
    if (source && target) map.set(source, target);
  }
  return Array.from(map.entries()).map(([source, target]) => ({ source, target }));
}

function formatGlossaryForPrompt(glossary) {
  const list = parseGlossary(glossary);
  if (!list.length) return '';
  return list.map((g) => `- "${g.source}" => "${g.target}"`).join('\n');
}

module.exports = {
  protectSegments,
  restoreSegments,
  verifyPlaceholders,
  isNonTranslatable,
  isLikelyFormulaLine,
  parseGlossary,
  formatGlossaryForPrompt
};
