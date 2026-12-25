'use strict';

(async () => {
  await Kit.init();

  const $ = Kit.$;
  const h = Kit.h;

  let presetsData = [];
  let currentBook = null;
  let selectedChapters = new Set();
  let bilingualMode = 'bilingual';
  let previewCount = 0;
  let running = false;

  // Tabs
  Kit.tabs($('#main-tabs'));

  // Settings binding
  const settingsApi = await Kit.bindSettings(document, (s) => {
    updateModelPill(s);
  });

  // Load presets & protocols
  const meta = await Kit.invoke('book.presets');
  presetsData = meta.presets || [];
  const presetSel = $('#sel-preset');
  const protoSel = $('#sel-protocol');

  for (const p of meta.protocols || []) {
    protoSel.append(h('option', { value: p.id }, p.name));
  }
  const regionLabels = { cn: '国内模型', global: '国际模型', local: '本地部署', free: '免 Key 免费' };
  for (const p of presetsData) {
    presetSel.append(h('option', { value: p.id }, `[${regionLabels[p.region] || p.region}] ${p.name} (${p.model})`));
  }

  const initSettings = settingsApi.get();
  bilingualMode = initSettings.bilingualMode || 'bilingual';
  applyModeUi(bilingualMode);
  presetSel.value = initSettings.preset || 'deepseek';
  protoSel.value = initSettings.protocol || 'openai-chat';
  $('#glossary-text').value = initSettings.glossary || '';
  updatePresetNote(presetSel.value);
  updateModelPill(initSettings);
  renderCacheStats(meta.cacheStats);

  const pdf2zhBadge = $('#pdf2zh-badge');
  if (meta.pdf2zh && meta.pdf2zh.available) {
    pdf2zhBadge.textContent = 'pdf2zh: 已检测到';
    pdf2zhBadge.classList.add('ok');
  } else {
    pdf2zhBadge.textContent = 'pdf2zh: 未安装（使用内置排版引擎）';
  }

  function updatePresetNote(id) {
    const p = presetsData.find((x) => x.id === id);
    $('#preset-note').textContent = p ? p.note : '';
  }

  function updateModelPill(s) {
    const p = presetsData.find((x) => x.id === (s && s.preset));
    const label = p ? `${p.name.split(' ')[0]} · ${s.model || p.model}` : `${s.protocol || 'AI'} · ${s.model || ''}`;
    $('#model-pill').textContent = label;
  }

  function applyModeUi(mode) {
    bilingualMode = mode;
    for (const btn of Kit.$$('.bt-seg-btn', $('#mode-seg'))) {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    }
  }

  // Preset selection updates protocol/endpoint/model automatically
  presetSel.addEventListener('change', async () => {
    const p = presetsData.find((x) => x.id === presetSel.value);
    updatePresetNote(presetSel.value);
    if (!p) return;
    await settingsApi.save({
      preset: p.id,
      protocol: p.protocol,
      endpoint: p.endpoint,
      model: p.model
    });
  });

  // Bilingual mode segmented control
  for (const btn of Kit.$$('.bt-seg-btn', $('#mode-seg'))) {
    btn.addEventListener('click', () => {
      applyModeUi(btn.dataset.mode);
      settingsApi.save({ bilingualMode: btn.dataset.mode }).catch(Kit.handleError);
    });
  }

  // Account interop
  const meEl = $('#me-status');
  async function showMe() {
    const s = await Kit.invoke('me');
    if (!s || !s.loggedIn) {
      meEl.textContent = '当前未登录客户端账号（独立使用不受影响）';
      return;
    }
    const plan = s.membership && s.membership.active ? `会员：${s.membership.planName}` : '普通用户';
    meEl.textContent = `已登录：${(s.user && s.user.displayName) || '用户'}（${plan}${s.offline ? '，离线' : ''}）`;
  }
  Kit.on('license', () => showMe().catch(() => {}));
  await showMe().catch(() => {});

  // History mount
  await Kit.mountHistory($('#history-box'), {
    emptyText: '翻译完成的 EPUB / PDF / HTML / Markdown 译本会记录在这里。'
  });

  // Render chapter list
  function renderChapters(book) {
    const list = $('#chapter-list');
    Kit.clear(list);
    if (!book || !book.chapters || !book.chapters.length) {
      list.append(h('div', { class: 'kit-empty' },
        h('div', { class: 'kit-empty-title' }, '未解析到可翻译章节'),
        h('div', { class: 'kit-muted' }, '请确认文件包含可提取文本内容（非纯扫描图片）')));
      return;
    }
    for (const ch of book.chapters) {
      const chk = h('input', { type: 'checkbox' });
      chk.checked = selectedChapters.has(ch.index);
      chk.addEventListener('change', () => {
        if (chk.checked) selectedChapters.add(ch.index);
        else selectedChapters.delete(ch.index);
      });
      const cachedBadge = ch.cachedCount > 0
        ? h('span', { class: 'kit-badge ok' }, `缓存 ${ch.cachedCount}/${ch.blockCount}`)
        : h('span', { class: 'kit-badge', id: `ch-badge-${ch.index}` }, `${ch.blockCount} 段`);

      list.append(h('label', { class: 'bt-ch-item', id: `ch-row-${ch.index}` },
        chk,
        h('div', { class: 'bt-ch-info' },
          h('div', { class: 'bt-ch-title', title: ch.title }, ch.title),
          h('div', { class: 'bt-ch-meta' }, `${ch.blockCount} 段 · ${ch.charCount} 字符`)),
        cachedBadge));
    }
  }

  function applyInspectedBook(book) {
    currentBook = book;
    selectedChapters = new Set((book.chapters || []).map((c) => c.index));
    $('#book-title').textContent = `[${String(book.format || '').toUpperCase()}] ${book.title || book.fileName}`;
    const cacheHint = book.cachedBlocks > 0
      ? ` · 已命中缓存 ${book.cachedBlocks}/${book.totalBlocks} 段（可直接断点续翻）`
      : '';
    $('#book-meta').textContent = `${book.fileName} · ${Kit.formatBytes(book.fileSize)} · 共 ${book.chapters.length} 章 / ${book.totalBlocks} 段 / ${book.totalChars} 字${cacheHint}`;
    $('#btn-start').disabled = false;
    $('#btn-start').textContent = book.cachedBlocks > 0 ? '继续翻译（断点续传）' : '开始翻译';
    renderChapters(book);

    // Show sample blocks in preview area before starting
    const previewList = $('#preview-list');
    Kit.clear(previewList);
    previewCount = 0;
    $('#preview-count').textContent = '已就绪，点击「开始翻译」';
    const firstCh = book.chapters && book.chapters[0];
    if (firstCh && Array.isArray(firstCh.sample) && firstCh.sample.length) {
      for (const s of firstCh.sample) {
        previewList.append(h('div', { class: 'bt-preview-row' },
          h('div', { class: 'bt-preview-orig' }, h('div', { class: 'bt-preview-tag' }, '原文样本'), h('div', null, s)),
          h('div', { class: 'bt-preview-trans kit-muted' }, h('div', { class: 'bt-preview-tag' }, '待翻译'), h('div', null, '开始翻译后此处实时显示译文…'))));
      }
    }
  }

  async function inspectPath(filePath) {
    const book = await Kit.invoke('book.inspect', { path: filePath });
    applyInspectedBook(book);
    Kit.toast(`已加载：${book.title}（${book.chapters.length} 章）`, 'ok');
  }

  // Pick file button
  $('#btn-pick').addEventListener('click', (e) => {
    e.stopPropagation();
    Kit.busy($('#btn-pick'), async () => {
      const files = await Kit.invoke('book.pickFiles');
      if (files && files[0]) await inspectPath(files[0]);
    });
  });

  $('#btn-open-out').addEventListener('click', (e) => {
    e.stopPropagation();
    Kit.invoke('book.openOutputDir').catch(Kit.handleError);
  });

  // Drag & Drop support (handles both File.path and sandboxed ArrayBuffer fallback)
  const dropzone = $('#dropzone');
  dropzone.addEventListener('click', () => $('#btn-pick').click());
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    try {
      if (file.path) {
        await inspectPath(file.path);
      } else {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        const book = await Kit.invoke('book.importDrop', { name: file.name, base64: btoa(bin) });
        applyInspectedBook(book);
        Kit.toast(`已加载：${book.title}`, 'ok');
      }
    } catch (err) {
      Kit.handleError(err);
    }
  });

  // Select all / none chapters
  $('#btn-ch-all').addEventListener('click', () => {
    if (!currentBook) return;
    selectedChapters = new Set(currentBook.chapters.map((c) => c.index));
    renderChapters(currentBook);
  });
  $('#btn-ch-none').addEventListener('click', () => {
    selectedChapters.clear();
    if (currentBook) renderChapters(currentBook);
  });

  // Start / Pause translation
  function setRunningState(isRunning) {
    running = isRunning;
    $('#btn-start').classList.toggle('kit-hidden', isRunning);
    $('#btn-pause').classList.toggle('kit-hidden', !isRunning);
    $('#btn-pick').disabled = isRunning;
  }

  $('#btn-start').addEventListener('click', async () => {
    if (!currentBook) return Kit.toast('请先选择或拖入电子书文件', 'danger');
    if (selectedChapters.size === 0) return Kit.toast('请至少勾选一个要翻译的章节', 'danger');

    const fmts = [];
    if (currentBook.format === 'epub') fmts.push('epub');
    if ($('#fmt-pdf').checked) fmts.push('pdf');
    if ($('#fmt-html').checked) fmts.push('html');
    if ($('#fmt-md').checked) fmts.push('md');
    if (!fmts.length) fmts.push('html');

    try {
      const s = settingsApi.get();
      await Kit.invoke('book.start', {
        path: currentBook.path,
        outputFormats: fmts,
        config: {
          ...s,
          bilingualMode,
          glossary: $('#glossary-text').value,
          selectedChapters: Array.from(selectedChapters)
        }
      });
      setRunningState(true);
      $('#progress-card').classList.remove('kit-hidden');
      $('#output-bar').classList.add('kit-hidden');
      Kit.clear($('#output-bar'));
      Kit.clear($('#preview-list'));
      previewCount = 0;
      $('#progress-label').textContent = '正在翻译中…';
      $('#progress-pct').textContent = '0%';
      $('#progress-bar').firstChild.style.width = '0%';
    } catch (err) {
      Kit.handleError(err);
    }
  });

  $('#btn-pause').addEventListener('click', () => {
    Kit.invoke('book.pause').catch(Kit.handleError);
  });

  // Live progress & preview events
  Kit.on('book:progress', (p) => {
    if (!p) return;
    $('#progress-label').textContent = `正在翻译：${p.chapterTitle || ''}`;
    $('#progress-pct').textContent = `${p.percent || 0}%`;
    $('#progress-detail').textContent = `${p.done || 0} / ${p.total || 0} 段`;
    $('#progress-cache').textContent = `缓存命中 ${p.cacheHits || 0}`;
    $('#progress-bar').firstChild.style.width = `${p.percent || 0}%`;

    for (const el of Kit.$$('.bt-ch-item')) el.classList.remove('active');
    const row = $(`#ch-row-${p.chapterIndex}`);
    if (row) row.classList.add('active');
  });

  Kit.on('book:preview', (ev) => {
    if (!ev) return;
    previewCount++;
    $('#preview-count').textContent = `已实时同步 ${previewCount} 段`;
    const box = $('#preview-list');
    // Cap visible preview DOM rows at 120 to keep UI silky smooth on giant books
    if (box.childElementCount >= 120) box.removeChild(box.firstChild);
    box.append(h('div', { class: 'bt-preview-row' },
      h('div', { class: 'bt-preview-orig' },
        h('div', { class: 'bt-preview-tag' }, `${ev.chapterTitle || '正文'} · #${ev.blockIndex + 1}`),
        h('div', null, ev.original || '')),
      h('div', { class: 'bt-preview-trans' },
        h('div', { class: `bt-preview-tag ${ev.fromCache ? 'cached' : ''}` }, ev.fromCache ? '缓存秒出' : 'AI 译文'),
        h('div', null, ev.translated || ''))));
    box.scrollTop = box.scrollHeight;
  });

  Kit.on('book:done', (res) => {
    setRunningState(false);
    $('#progress-label').textContent = `翻译完成：${res.title || ''}`;
    $('#progress-pct').textContent = '100%';
    $('#progress-bar').firstChild.style.width = '100%';
    if (res.cacheStats) renderCacheStats(res.cacheStats);

    const bar = $('#output-bar');
    Kit.clear(bar);
    bar.classList.remove('kit-hidden');
    for (const out of res.outputs || []) {
      bar.append(
        h('button', {
          class: 'kit-btn sm primary',
          onClick: () => Kit.invoke('kit:open.path', { path: out.path }).catch(Kit.handleError)
        }, `打开 ${out.label}`),
        h('button', {
          class: 'kit-btn sm ghost',
          onClick: () => Kit.invoke('kit:reveal', { path: out.path }).catch(Kit.handleError)
        }, '定位'));
    }
    Kit.toast(`翻译完成，已生成 ${(res.outputs || []).length} 个译本文件`, 'ok', 4000);
    if (currentBook && currentBook.path) {
      Kit.invoke('book.inspect', { path: currentBook.path }).then((b) => {
        currentBook = b;
        $('#btn-start').textContent = '重新导出 / 续翻';
      }).catch(() => {});
    }
  });

  Kit.on('book:paused', (ev) => {
    setRunningState(false);
    $('#progress-label').textContent = '已暂停（已翻译段落已存入本地缓存）';
    if (ev && ev.cacheStats) renderCacheStats(ev.cacheStats);
    $('#btn-start').textContent = '继续翻译（断点续传）';
    Kit.toast((ev && ev.message) || '已暂停并保存缓存', 'ok', 3600);
  });

  Kit.on('book:error', (ev) => {
    setRunningState(false);
    $('#progress-label').textContent = '翻译出错（已完成的段落已缓存）';
    Kit.toast((ev && ev.message) || '翻译失败', 'danger', 5000);
  });

  // Glossary tab
  $('#btn-tpl-ai').addEventListener('click', () => {
    $('#glossary-text').value = [
      'Transformer=变换器',
      'Attention=注意力机制',
      'Self-Attention=自注意力',
      'Large Language Model=大语言模型',
      'Fine-tuning=微调',
      'Prompt=提示词',
      'Token=词元',
      'Embedding=向量嵌入',
      'Gradient Descent=梯度下降',
      'Hallucination=幻觉'
    ].join('\n');
  });
  $('#btn-tpl-cs').addEventListener('click', () => {
    $('#glossary-text').value = [
      'Concurrency=并发',
      'Asynchronous=异步',
      'Middleware=中间件',
      'Container=容器',
      'Microservice=微服务',
      'Idempotent=幂等',
      'Pipeline=流水线',
      'Throughput=吞吐量'
    ].join('\n');
  });
  $('#btn-save-glossary').addEventListener('click', () => {
    settingsApi.save({ glossary: $('#glossary-text').value }).catch(Kit.handleError);
  });

  // Cache panel
  function renderCacheStats(st) {
    if (!st) return;
    $('#cache-summary').textContent = `已缓存 ${st.entries || 0} 条译文 · 磁盘占用 ${Kit.formatBytes(st.bytes || 0)} · 本次会话命中 ${st.hits || 0} 次，节省 ${st.savedChars || 0} 字符`;
  }
  $('#btn-cache-refresh').addEventListener('click', () => {
    Kit.invoke('book.cacheStats').then(renderCacheStats).catch(Kit.handleError);
  });
  $('#btn-cache-clear').addEventListener('click', async () => {
    if (!(await Kit.confirm({ message: '清空所有本地翻译记忆缓存？已导出的译本不受影响。', danger: true, okText: '清空' }))) return;
    const r = await Kit.invoke('book.cacheClear');
    renderCacheStats(r.stats);
    Kit.toast('翻译记忆缓存已清空', 'ok');
  });

  // Test AI connection
  $('#btn-test-ai').addEventListener('click', () => {
    Kit.busy($('#btn-test-ai'), async () => {
      const box = $('#ai-test-result');
      box.classList.remove('kit-hidden', 'err');
      box.textContent = '正在测试接口连通性与公式保护…';
      try {
        const res = await Kit.invoke('book.testConnection', { config: settingsApi.get() });
        box.textContent = `连接成功！协议：${res.protocol} · 模型：${res.model} · 耗时：${res.latencyMs}ms\n示例原文：${res.sample}\n翻译结果：${res.output}`;
      } catch (err) {
        box.classList.add('err');
        box.textContent = `连接失败：${err.message || err}`;
      }
    });
  });

  window.__appReady = true;
})();
