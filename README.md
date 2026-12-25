> **📥 工具箱下载地址（Windows / macOS / Android）**：[https://111330.com](https://111330.com)  
> **🌐 官方网站 / 官网地址**：[https://111330.com](https://111330.com)

# PDF与电子书保留排版AI双语翻译 (`com.111330.booktrans`)

受 `PDFMathTranslate` 与 `bilingual_book_maker` 启发打造的独立桌面插件，可与「电子书下载器 (`ebookdl`)」「文库下载器 (`wenkudl`)」无缝衔接，一键将下载的英文/外文论文 PDF、EPUB 电子书、TXT/Markdown 书籍翻译为**保留原始排版、数学公式、插图与目录**的双语版本。

## 核心特性

1. **全面支持 5 大 AI 协议 + 18 个国内外预设 + 免费内置兜底**
   - 协议覆盖：`openai-chat`、`openai-responses`、`anthropic`、`gemini`、`ollama`、`free`。
   - 国内外预设：DeepSeek、硅基流动、通义千问、智谱 GLM、Kimi、豆包 Ark、腾讯混元、零一万物、阶跃星辰、OpenAI Chat / Responses、Claude、Gemini、Ollama 本地大模型、OpenRouter、Groq、xAI Grok、免费内置翻译。
   - 并发池与 RPM 限流控制、HTTP 429/5xx 指数退避重试。
   - **持久化翻译记忆缓存（TM Cache）**：中断/暂停后再次翻译自动跳过已翻段落，绝不重复消耗 Token。
2. **保留排版的 EPUB3 纯 Node 引擎**
   - 原生纯 Node 解包与重打包合法 EPUB3（`mimetype` 首位未压缩）。
   - 完整保留原书 CSS、插图、字体、目录 TOC、Spine 与元数据。
   - 精准保护 `<math>`、`<code>`、LaTeX `$...$`/`$$...$$` 与行内标签，支持双语对照 / 纯译文 / 左右分栏三种排版模式。
3. **保留排版的 PDF / TXT / Markdown 引擎**
   - 内置纯 Node PDF 结构化文本与标题/公式/段落提取器，也支持可选调用本机 `pdf2zh`。
   - 保护数学公式、代码块与学术引用 `[1, 2]`，生成带目录与中文字体优化的**双语对照 / 纯译文 / 左右分栏 HTML**、**Markdown**，并支持通过 Electron `webContents.printToPDF` 导出高清双语 PDF。
   - TXT / Markdown 自动智能分章，长文本自动均衡切章。
4. **专业术语锁定与实时双栏对照预览**
   - 内置术语表编辑器（学术论文/AI 技术/小说模板），强制锁定专有名词译法。
   - 翻译过程中实时展示章节进度与左右双栏对照译文，随时暂停与续翻。

---

> **运行时说明**：源码中引用的共享 `kit/` 目录由 111330.com 工具箱客户端运行时统一提供，不包含在本插件独立仓库内。
