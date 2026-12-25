/**
 * 全协议 AI 翻译引擎（5 大协议 + 17 个国内外预设 + 免费内置兜底 + 并发限流 + 断点缓存）。
 *
 * 支持协议：
 *   1. openai-chat       (POST /chat/completions)
 *   2. openai-responses  (POST /responses)
 *   3. anthropic         (POST /v1/messages)
 *   4. gemini            (POST /v1beta/models/{model}:generateContent)
 *   5. ollama            (POST /api/chat)
 *   + free               (免费内置翻译兜底：Google gtx / MyMemory / 离线词典兜底)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  protectSegments,
  restoreSegments,
  verifyPlaceholders,
  isNonTranslatable,
  parseGlossary,
  formatGlossaryForPrompt
} = require('./protector');

const PROTOCOLS = [
  { id: 'openai-chat', name: 'OpenAI Chat Completions (/chat/completions)' },
  { id: 'openai-responses', name: 'OpenAI Responses API (/responses)' },
  { id: 'anthropic', name: 'Anthropic Messages API (/v1/messages)' },
  { id: 'gemini', name: 'Google Gemini API (:generateContent)' },
  { id: 'ollama', name: 'Ollama Local API (/api/chat)' },
  { id: 'free', name: '免费内置翻译（无需 API Key）' }
];

const AI_PRESETS = [
  {
    id: 'deepseek',
    name: 'DeepSeek 深度求索',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    requiresKey: true,
    note: '性价比极高，学术与长文双语翻译首选'
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    requiresKey: true,
    note: '国内高速聚合，支持 Qwen / DeepSeek 免费与低价模型'
  },
  {
    id: 'qwen',
    name: '阿里通义千问 DashScope',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    requiresKey: true,
    note: '阿里云百炼兼容接口，中英互译稳定'
  },
  {
    id: 'zhipu',
    name: '智谱 AI (GLM)',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    requiresKey: true,
    note: 'GLM-4-Flash 免费高速，适合整本书批量翻译'
  },
  {
    id: 'moonshot',
    name: '月之暗面 Kimi',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    requiresKey: true,
    note: '长上下文理解力强，文学与技术书表现优秀'
  },
  {
    id: 'doubao',
    name: '火山引擎 豆包 Ark',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-1-5-pro-32k-250115',
    requiresKey: true,
    note: '字节跳动火山方舟接口，高并发低延迟'
  },
  {
    id: 'hunyuan',
    name: '腾讯混元 Hunyuan',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://api.hunyuan.cloud.tencent.com/v1',
    model: 'hunyuan-lite',
    requiresKey: true,
    note: '腾讯云 OpenAI 兼容接口，hunyuan-lite 免费额度充足'
  },
  {
    id: 'yi',
    name: '零一万物 Yi',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://api.lingyiwanwu.com/v1',
    model: 'yi-lightning',
    requiresKey: true,
    note: '速度极快，适合大部头小说与教材'
  },
  {
    id: 'stepfun',
    name: '阶跃星辰 StepFun',
    region: 'cn',
    protocol: 'openai-chat',
    endpoint: 'https://api.stepfun.com/v1',
    model: 'step-2-mini',
    requiresKey: true,
    note: '中文润色自然流畅'
  },
  {
    id: 'openai',
    name: 'OpenAI (Chat API)',
    region: 'global',
    protocol: 'openai-chat',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    requiresKey: true,
    note: '标准 OpenAI Chat Completions 协议'
  },
  {
    id: 'openai-responses',
    name: 'OpenAI (Responses API)',
    region: 'global',
    protocol: 'openai-responses',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4.1-mini',
    requiresKey: true,
    note: '新一代 OpenAI Responses 协议 (/v1/responses)'
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    region: 'global',
    protocol: 'anthropic',
    endpoint: 'https://api.anthropic.com',
    model: 'claude-3-5-sonnet-latest',
    requiresKey: true,
    note: '原生 Anthropic Messages 协议，学术与文学翻译天花板'
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    region: 'global',
    protocol: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com',
    model: 'gemini-2.5-flash',
    requiresKey: true,
    note: '原生 Gemini generateContent 协议，速度与质量兼备'
  },
  {
    id: 'ollama',
    name: 'Ollama 本地大模型',
    region: 'local',
    protocol: 'ollama',
    endpoint: 'http://127.0.0.1:11434',
    model: 'qwen2.5:7b',
    requiresKey: false,
    note: '完全离线本地运行，零费用隐私安全'
  },
  {
    id: 'openrouter',
    name: 'OpenRouter 全球聚合',
    region: 'global',
    protocol: 'openai-chat',
    endpoint: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.0-flash-001',
    requiresKey: true,
    note: '一个 Key 调用全球百余款大模型'
  },
  {
    id: 'groq',
    name: 'Groq 极速推理',
    region: 'global',
    protocol: 'openai-chat',
    endpoint: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    requiresKey: true,
    note: 'LPU 硬件极速响应'
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    region: 'global',
    protocol: 'openai-chat',
    endpoint: 'https://api.x.ai/v1',
    model: 'grok-2-latest',
    requiresKey: true,
    note: 'xAI 官方兼容接口'
  },
  {
    id: 'free',
    name: '免费内置翻译（免 Key 兜底）',
    region: 'free',
    protocol: 'free',
    endpoint: 'https://translate.googleapis.com/translate_a/single',
    model: 'free-builtin',
    requiresKey: false,
    note: '无需 API Key，内置多源免费翻译与离线兜底'
  }
];

function getPreset(id) {
  return AI_PRESETS.find((p) => p.id === id) || null;
}

const TARGET_LANG_CODES = {
  '简体中文': 'zh-CN',
  '繁體中文': 'zh-TW',
  '中文': 'zh-CN',
  'English': 'en',
  '英语': 'en',
  '日本語': 'ja',
  '日语': 'ja',
  '한국어': 'ko',
  '韩语': 'ko',
  'Français': 'fr',
  '法语': 'fr',
  'Deutsch': 'de',
  '德语': 'de',
  'Español': 'es',
  '西班牙语': 'es',
  'Русский': 'ru',
  '俄语': 'ru'
};

function langCodeOf(lang) {
  const s = String(lang || '简体中文').trim();
  return TARGET_LANG_CODES[s] || (s.length <= 5 ? s : 'zh-CN');
}

function buildTranslationSystemPrompt(options) {
  const o = options || {};
  const targetLang = String(o.targetLang || '简体中文');
  const glossaryBlock = formatGlossaryForPrompt(o.glossary);
  const custom = String(o.customSystemPrompt || '').trim();

  const lines = [
    `You are an expert academic and literary book translator. Translate the user's text faithfully and fluently into ${targetLang}.`,
    'STRICT RULES:',
    '1. Output ONLY the translated text. No explanations, no notes, no quotes wrapping the output.',
    '2. Preserve ALL placeholder tokens EXACTLY as they appear (e.g., ⟦PH0⟧, ⟦PH1⟧). Never alter, translate, reorder, or drop any ⟦PH...⟧ token.',
    '3. Keep paragraph meaning, tone, technical accuracy, and formatting intact.'
  ];
  if (glossaryBlock) {
    lines.push('4. Mandatory Terminology / Glossary (MUST follow strictly):');
    lines.push(glossaryBlock);
  }
  if (custom) {
    lines.push(`Additional style instruction: ${custom}`);
  }
  return lines.join('\n');
}

/**
 * 统一 5 协议底层调用（单条或自定义 messages）。
 * 返回纯文本字符串。
 */
async function callAiProtocol(config, promptSpec, signal) {
  const cfg = Object.assign({}, config || {});
  const protocol = String(cfg.protocol || 'openai-chat').trim().toLowerCase();
  const systemPrompt = String((promptSpec && promptSpec.system) || '');
  const userPrompt = String((promptSpec && promptSpec.user) || '');
  const temperature = cfg.temperature !== undefined ? Number(cfg.temperature) : 0.2;
  const maxTokens = Number(cfg.maxTokens) || 4096;
  const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 60000);
  const fetchImpl = cfg.fetchImpl || globalThis.fetch;

  if (protocol === 'free') {
    return callFreeTranslator(userPrompt, cfg, signal);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    let url = '';
    const headers = { 'Content-Type': 'application/json' };
    let bodyObj = null;
    const base = String(cfg.endpoint || '').trim().replace(/\/+$/, '');
    const apiKey = String(cfg.apiKey || '').trim();
    const model = String(cfg.model || '').trim();

    if (protocol === 'openai-chat') {
      const root = base || 'https://api.openai.com/v1';
      url = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      messages.push({ role: 'user', content: userPrompt });
      bodyObj = {
        model: model || 'gpt-4o-mini',
        messages,
        temperature
      };
    } else if (protocol === 'openai-responses') {
      const root = base || 'https://api.openai.com/v1';
      url = root.endsWith('/responses') ? root : `${root}/responses`;
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      bodyObj = {
        model: model || 'gpt-4.1-mini',
        instructions: systemPrompt || undefined,
        input: userPrompt,
        temperature
      };
    } else if (protocol === 'anthropic') {
      const root = base || 'https://api.anthropic.com';
      if (root.endsWith('/messages')) url = root;
      else if (root.endsWith('/v1')) url = `${root}/messages`;
      else url = `${root}/v1/messages`;
      if (apiKey) headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = String(cfg.anthropicVersion || '2023-06-01');
      bodyObj = {
        model: model || 'claude-3-5-sonnet-latest',
        max_tokens: maxTokens,
        temperature,
        system: systemPrompt || undefined,
        messages: [{ role: 'user', content: userPrompt }]
      };
    } else if (protocol === 'gemini') {
      const root = base || 'https://generativelanguage.googleapis.com';
      const mdl = encodeURIComponent(model || 'gemini-2.5-flash');
      if (root.includes(':generateContent')) {
        url = root;
      } else if (/\/v1(?:beta)?$/i.test(root)) {
        url = `${root}/models/${mdl}:generateContent`;
      } else {
        url = `${root}/v1beta/models/${mdl}:generateContent`;
      }
      if (apiKey) {
        headers['x-goog-api-key'] = apiKey;
      }
      bodyObj = {
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature }
      };
      if (systemPrompt) {
        bodyObj.systemInstruction = { parts: [{ text: systemPrompt }] };
      }
    } else if (protocol === 'ollama') {
      const root = base || 'http://127.0.0.1:11434';
      url = root.endsWith('/api/chat') ? root : `${root}/api/chat`;
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      messages.push({ role: 'user', content: userPrompt });
      bodyObj = {
        model: model || 'qwen2.5:7b',
        messages,
        stream: false,
        options: { temperature }
      };
    } else {
      throw new Error(`不支持的 AI 协议：${protocol}`);
    }

    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
      signal: controller.signal
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const err = new Error(`AI 接口错误 [${protocol}] HTTP ${res.status}: ${errBody.slice(0, 240)}`);
      err.status = res.status;
      err.retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
      throw err;
    }

    const data = await res.json();
    return extractProtocolText(protocol, data);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (timedOut) {
        const te = new Error(`AI 请求超时（>${Math.round(timeoutMs / 1000)}秒）`);
        te.retryable = true;
        throw te;
      }
      throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

function extractProtocolText(protocol, data) {
  if (!data || typeof data !== 'object') {
    throw new Error(`AI [${protocol}] 返回内容无效`);
  }
  if (protocol === 'openai-chat') {
    const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      return content.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('').trim();
    }
    throw new Error('openai-chat 响应缺少 choices[0].message.content');
  }
  if (protocol === 'openai-responses') {
    if (typeof data.output_text === 'string' && data.output_text.trim()) {
      return data.output_text.trim();
    }
    if (Array.isArray(data.output)) {
      const chunks = [];
      for (const item of data.output) {
        if (typeof item.text === 'string') chunks.push(item.text);
        if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part && typeof part.text === 'string') chunks.push(part.text);
          }
        }
      }
      const joined = chunks.join('').trim();
      if (joined) return joined;
    }
    throw new Error('openai-responses 响应缺少 output_text / output[].content[].text');
  }
  if (protocol === 'anthropic') {
    if (Array.isArray(data.content)) {
      const joined = data.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('')
        .trim();
      if (joined) return joined;
    }
    throw new Error('anthropic 响应缺少 content[].text');
  }
  if (protocol === 'gemini') {
    const cand = data.candidates && data.candidates[0];
    const parts = cand && cand.content && cand.content.parts;
    if (Array.isArray(parts)) {
      const joined = parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('').trim();
      if (joined) return joined;
    }
    throw new Error('gemini 响应缺少 candidates[0].content.parts[].text');
  }
  if (protocol === 'ollama') {
    if (data.message && typeof data.message.content === 'string') {
      return data.message.content.trim();
    }
    if (typeof data.response === 'string') {
      return data.response.trim();
    }
    throw new Error('ollama 响应缺少 message.content');
  }
  throw new Error(`无法解析协议 ${protocol} 的响应`);
}

/**
 * 免费内置翻译器（免 API Key）：
 * 1) 尝试 Google Translate 免费接口 (可自定义 freeEndpoint 用于代理或单测)
 * 2) 失败时尝试 MyMemory 免费接口
 * 3) 若均离线且启用 allowOfflineFallback，走本地术语表 + 词典替换兜底
 */
const BUILTIN_MINI_DICT = {
  'chapter': '章',
  'introduction': '引言',
  'abstract': '摘要',
  'conclusion': '结论',
  'references': '参考文献',
  'summary': '总结',
  'table of contents': '目录',
  'preface': '前言',
  'appendix': '附录',
  'figure': '图',
  'theorem': '定理',
  'proof': '证明',
  'example': '示例',
  'hello': '你好',
  'world': '世界'
};

function offlineDictionaryFallback(text, glossary) {
  let out = String(text || '');
  const terms = parseGlossary(glossary);
  for (const g of terms) {
    const escaped = g.source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(escaped, 'gi'), g.target);
  }
  for (const [k, v] of Object.entries(BUILTIN_MINI_DICT)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), v);
  }
  return out;
}

async function callFreeTranslator(text, config, signal) {
  const cfg = config || {};
  const fetchImpl = cfg.fetchImpl || globalThis.fetch;
  const tl = langCodeOf(cfg.targetLang || '简体中文');
  const sl = cfg.sourceLang && cfg.sourceLang !== 'auto' ? langCodeOf(cfg.sourceLang) : 'auto';
  const input = String(text || '');
  if (!input.trim()) return '';

  // 1) Google gtx endpoint (or custom mock endpoint)
  const gtxBase = String(cfg.freeEndpoint || cfg.endpoint || 'https://translate.googleapis.com/translate_a/single');
  if (!cfg.offlineOnly && typeof fetchImpl === 'function') {
    try {
      const u = new URL(gtxBase);
      u.searchParams.set('client', 'gtx');
      u.searchParams.set('sl', sl);
      u.searchParams.set('tl', tl);
      u.searchParams.set('dt', 't');
      u.searchParams.set('q', input);
      const res = await fetchImpl(u.toString(), { method: 'GET', signal });
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json) && Array.isArray(json[0])) {
          const joined = json[0].map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : '')).join('').trim();
          if (joined) return joined;
        }
        if (json && typeof json.translatedText === 'string' && json.translatedText.trim()) {
          return json.translatedText.trim();
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
    }

    // 2) MyMemory free fallback
    try {
      const mmUrl = String(cfg.myMemoryEndpoint || 'https://api.mymemory.translated.net/get');
      const pair = `${sl === 'auto' ? 'en' : sl}|${tl}`;
      const u2 = new URL(mmUrl);
      u2.searchParams.set('q', input.slice(0, 500));
      u2.searchParams.set('langpair', pair);
      const res2 = await fetchImpl(u2.toString(), { method: 'GET', signal });
      if (res2.ok) {
        const j2 = await res2.json();
        const t2 = j2 && j2.responseData && j2.responseData.translatedText;
        if (typeof t2 === 'string' && t2.trim()) return t2.trim();
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
    }
  }

  if (cfg.allowOfflineFallback !== false) {
    return offlineDictionaryFallback(input, cfg.glossary);
  }
  throw new Error('免费翻译服务暂时不可用，请检查网络或切换至 AI 模型');
}

/**
 * 翻译记忆缓存（支持持久化到磁盘，断点续翻不重复消耗 Token）。
 */
class TranslationCache {
  constructor(filePath) {
    this.filePath = filePath || '';
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
    this.savedChars = 0;
    this.dirty = false;
    this._load();
  }

  _load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') {
        for (const [k, v] of Object.entries(raw.entries)) {
          if (typeof v === 'string') this.map.set(k, v);
        }
      }
    } catch (e) {
      // 损坏缓存文件忽略，不阻塞使用
    }
  }

  static makeKey(sourceText, options) {
    const o = options || {};
    const payload = [
      String(o.targetLang || '简体中文'),
      String(o.glossary || '').trim(),
      String(o.customSystemPrompt || '').trim(),
      String(sourceText || '').trim()
    ].join('\u0000');
    return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 32);
  }

  get(key) {
    if (this.map.has(key)) {
      this.hits++;
      const val = this.map.get(key);
      this.savedChars += val.length;
      return val;
    }
    this.misses++;
    return null;
  }

  has(key) {
    return this.map.has(key);
  }

  set(key, value) {
    this.map.set(key, String(value || ''));
    this.dirty = true;
  }

  flush() {
    if (!this.filePath || !this.dirty) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const entries = {};
    for (const [k, v] of this.map.entries()) entries[k] = v;
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), entries }, null, 0), 'utf8');
    fs.renameSync(tmp, this.filePath);
    this.dirty = false;
  }

  clear() {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
    this.savedChars = 0;
    this.dirty = false;
    if (this.filePath && fs.existsSync(this.filePath)) {
      try { fs.unlinkSync(this.filePath); } catch (e) { /* ignore */ }
    }
  }

  stats() {
    let bytes = 0;
    if (this.filePath && fs.existsSync(this.filePath)) {
      try { bytes = fs.statSync(this.filePath).size; } catch (e) { /* ignore */ }
    }
    return {
      entries: this.map.size,
      hits: this.hits,
      misses: this.misses,
      savedChars: this.savedChars,
      bytes
    };
  }
}

/**
 * 并发与速率限制执行池（支持并发数上限、RPM 限流、AbortSignal 暂停）。
 */
class RateLimitedPool {
  constructor(options) {
    const o = options || {};
    this.concurrency = Math.max(1, Math.min(16, Number(o.concurrency) || 3));
    this.rpm = Math.max(0, Number(o.rpm) || 0);
    this.minIntervalMs = this.rpm > 0 ? Math.ceil(60000 / this.rpm) : 0;
    this._lastStart = 0;
    this._gate = Promise.resolve();
  }

  async _waitRateSlot(signal) {
    if (this.minIntervalMs <= 0) return;
    const prev = this._gate;
    let release;
    this._gate = new Promise((r) => { release = r; });
    await prev;
    try {
      const now = Date.now();
      const wait = Math.max(0, this._lastStart + this.minIntervalMs - now);
      if (wait > 0) {
        await sleepAbortable(wait, signal);
      }
      this._lastStart = Date.now();
    } finally {
      release();
    }
  }

  async map(items, worker, signal) {
    const list = Array.isArray(items) ? items : [];
    const results = new Array(list.length);
    let nextIdx = 0;

    const runWorker = async () => {
      while (true) {
        if (signal && signal.aborted) {
          throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
        }
        const idx = nextIdx++;
        if (idx >= list.length) break;
        await this._waitRateSlot(signal);
        if (signal && signal.aborted) {
          throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
        }
        results[idx] = await worker(list[idx], idx);
      }
    };

    const workers = [];
    const count = Math.min(this.concurrency, Math.max(1, list.length));
    for (let i = 0; i < count; i++) workers.push(runWorker());
    await Promise.all(workers);
    return results;
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 翻译单个文本块（内置占位符保护 -> 查缓存 -> 重试/429退避 -> 占位符还原 -> 写缓存）。
 */
async function translateBlock(rawText, config, options) {
  const cfg = config || {};
  const opts = options || {};
  const cache = opts.cache || null;
  const signal = opts.signal || null;

  const protectedObj = protectSegments(rawText, {
    protectFormulas: cfg.protectFormulas !== false,
    protectCode: cfg.protectCode !== false,
    protectCitations: cfg.protectCitations !== false,
    protectHtmlTags: !!opts.protectHtmlTags,
    protectUrls: true
  });

  if (isNonTranslatable(protectedObj.text)) {
    return { text: String(rawText || ''), fromCache: true, skipped: true };
  }

  const cacheKey = TranslationCache.makeKey(protectedObj.text, cfg);
  if (cache && cfg.useCache !== false) {
    const cached = cache.get(cacheKey);
    if (cached !== null) {
      return {
        text: restoreSegments(cached, protectedObj.placeholders),
        fromCache: true,
        skipped: false
      };
    }
  }

  const systemPrompt = buildTranslationSystemPrompt(cfg);
  const maxRetries = Math.max(1, Math.min(5, Number(cfg.maxRetries) || 3));
  let lastErr = null;
  let translatedProtected = '';

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (signal && signal.aborted) {
      throw Object.assign(new Error('翻译已暂停或取消'), { code: 'ABORTED' });
    }
    try {
      translatedProtected = await callAiProtocol(cfg, {
        system: systemPrompt,
        user: protectedObj.text
      }, signal);

      // Verify placeholder integrity; if dropped on first attempt, retry once with stricter reminder
      const check = verifyPlaceholders(translatedProtected, protectedObj.placeholders);
      if (!check.ok && attempt === 0 && cfg.protocol !== 'free') {
        const retryPrompt = `${protectedObj.text}\n\n[IMPORTANT: Your translation MUST keep these exact tokens untouched: ${check.missing.join(', ')}]`;
        const retryOut = await callAiProtocol(cfg, { system: systemPrompt, user: retryPrompt }, signal);
        if (verifyPlaceholders(retryOut, protectedObj.placeholders).ok) {
          translatedProtected = retryOut;
        }
      }
      lastErr = null;
      break;
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      lastErr = err;
      if (attempt < maxRetries - 1 && (err.retryable || /429|50[0234]|timeout|ECONNRESET|fetch failed/i.test(String(err.message || '')))) {
        const backoff = Math.min(8000, (Number(cfg.retryBaseMs) || 400) * Math.pow(2, attempt));
        await sleepAbortable(backoff, signal);
        continue;
      }
      // Optional free fallback if configured
      if (cfg.fallbackToFree && cfg.protocol !== 'free') {
        translatedProtected = await callFreeTranslator(protectedObj.text, cfg, signal);
        lastErr = null;
        break;
      }
      throw err;
    }
  }

  if (lastErr) throw lastErr;

  if (cache && cfg.useCache !== false && translatedProtected) {
    cache.set(cacheKey, translatedProtected);
  }

  return {
    text: restoreSegments(translatedProtected, protectedObj.placeholders),
    fromCache: false,
    skipped: false
  };
}

/**
 * 批量并发翻译多个块（自动跳过缓存命中，定时落盘，实时回调进度）。
 */
async function translateBlocks(blocks, config, hooks) {
  const cfg = config || {};
  const h = hooks || {};
  const list = Array.isArray(blocks) ? blocks : [];
  const pool = new RateLimitedPool({
    concurrency: cfg.concurrency || 3,
    rpm: cfg.rpm || 0
  });

  let completed = 0;
  let cacheHits = 0;

  const out = await pool.map(list, async (blk, idx) => {
    const text = typeof blk === 'string' ? blk : String(blk.text || '');
    const res = await translateBlock(text, cfg, {
      cache: h.cache || null,
      signal: h.signal || null,
      protectHtmlTags: !!(typeof blk === 'object' && blk.protectHtmlTags)
    });
    completed++;
    if (res.fromCache) cacheHits++;
    if (h.cache && completed % 5 === 0) {
      try { h.cache.flush(); } catch (e) { /* ignore */ }
    }
    if (typeof h.onItem === 'function') {
      h.onItem({
        index: idx,
        block: blk,
        original: text,
        translated: res.text,
        fromCache: res.fromCache,
        skipped: res.skipped,
        done: completed,
        total: list.length,
        cacheHits
      });
    }
    return res;
  }, h.signal || null);

  if (h.cache) {
    try { h.cache.flush(); } catch (e) { /* ignore */ }
  }
  return out;
}

module.exports = {
  PROTOCOLS,
  AI_PRESETS,
  getPreset,
  langCodeOf,
  buildTranslationSystemPrompt,
  callAiProtocol,
  extractProtocolText,
  callFreeTranslator,
  offlineDictionaryFallback,
  TranslationCache,
  RateLimitedPool,
  translateBlock,
  translateBlocks
};
