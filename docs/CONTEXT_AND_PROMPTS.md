# Context, System Prompts & Glossary Guide

When using **Gemini Flash**, **OpenAI-Compatible**, or **Gemini Live**, SubPulse builds a structured translation context designed to keep tone, pronouns, and terminology consistent across scenes while maximizing LLM **KV-cache reuse**.

---

## Prompt Presets (`prompt-builder.ts`)

| Preset ID | Label | Intended Content |
| :--- | :--- | :--- |
| `cinema` | Phim điện ảnh / Truyền hình | Natural spoken movie dialogue, emotional pacing, concise 1–2 line subtitle length |
| `anime` | Anime / Hoạt hình Nhật | Character voice fidelity, smooth handling of Japanese honorifics, consistent skill/attack names |
| `historical` | Cổ trang / Tiên hiệp / Kiếm hiệp | Classical Vietnamese forms of address (`huynh–đệ`, `tại hạ–cô nương`) and Sino-Vietnamese cultivation/martial vocabulary |
| `tech` | Bài giảng / Công nghệ / Tài liệu | Technical clarity; preserves standard English engineering terms (`API`, `cache`, `kernel`, `Docker`, `token`) when appropriate |
| `literal` | Dịch sát nghĩa / Học ngoại ngữ | Clause-faithful phrasing for language learners comparing source and target sentences |
| `custom` | Chỉ dùng System Prompt tùy chỉnh | Omits built-in style directives and applies only your own custom instructions |

> Note: The **Google Translate (Miễn phí)** backend translates lines directly without LLM system prompts or glossary injection. Choose **Gemini Flash** or **OpenAI-Compatible** in **Engine & Model** to activate full context features.

---

## Bilingual Glossary Format

Define up to **40 glossary mappings** (max `2000` characters) using `=`, `=>`, or `:`:

```text
Arcane = Ma Pháp
Piltover = Thành Phố Ánh Sáng
Zaun = Đô Thị Ngầm
Council => Hội Đồng
Stark: Nhà Stark
```

Duplicate source entries are deduplicated case-insensitively and control characters are stripped automatically before injection into the fixed `systemPrompt`.

---

## KV-Cache-Friendly Layout

SubPulse separates static instructions from sliding dialogue history:

1. **Fixed `systemPrompt`:** Combines target language, active preset instruction, sanitized custom instructions (`<= 1200` chars), glossary rules, optional page title/site context (`autoPageContext`), and strict JSON alignment instructions. Keeping this block stable lets providers reuse prompt prefix caches across consecutive subtitle batches.
2. **Sliding `userPrompt`:** Carries the configurable `contextWindowSize` (`0–8`, default `4`) prior `(source, translated)` sentence pairs followed by the indexed JSON items to translate.
