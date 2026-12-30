# SubPulse Architecture

> Bilingual Extension & Local Whisper Companion Architecture (`v1.0.0`)

## System Overview

SubPulse splits responsibilities cleanly across four isolated Chrome Extension Manifest V3 execution contexts plus an optional loopback Python WebSocket server (`127.0.0.1:8765`).

```mermaid
flowchart LR
    subgraph Page["Web Page & Cross-Origin Frames (all_frames: true)"]
        PH["page-hook.js (MAIN world)<br/>fetch / XHR / MediaSource sniff"]
        MO["MediaObserver (ISOLATED world)<br/>HTMLVideoElement + TextTracks + Ad State"]
        HUD["Shadow DOM Cinema HUD<br/>Subtitles · Capsule · 100-Line Transcript"]
    end

    subgraph SW["Extension Service Worker (MV3)"]
        FA["FrameArbiter<br/>Single-winner HUD arbitration"]
        RPC["BackgroundController<br/>Translate RPC + Cache + Offscreen lifecycle"]
    end

    subgraph OFF["Offscreen Document"]
        AW["AudioWorklet (pcm-vad-worklet.js)<br/>16 kHz Int16 PCM + GainNode Monitor"]
        VAD["MicroVadSegmenter<br/>Valley-split + Overlap"]
    end

    subgraph PROV["Audio & Translation Providers"]
        GL["Gemini Live (WebSocket 1-Hop)"]
        DG["Deepgram Live (Nova-2 + PrefixStabilizer)"]
        WH["Groq / OpenAI Whisper / Gemini Flash VAD"]
        LC["Local Whisper Companion (ws://127.0.0.1:8765)"]
        TT["Text Translators<br/>Google Free · Gemini Flash · OpenAI-Compat"]
    end

    PH -- "window.postMessage (nonces)" --> MO
    MO -- "Soft cues / Frame status" --> RPC
    RPC --> FA
    FA -- "HUD_SET_ACTIVE + Subtitles" --> HUD
    RPC -- "chrome.tabCapture" --> AW
    AW --> GL
    AW --> DG
    AW --> VAD
    VAD --> WH
    AW --> LC
    WH --> TT
    DG --> TT
    LC --> TT
    TT --> RPC
```

## Security & Trust Boundaries

1. **Key Isolation:** API keys (`geminiApiKey`, `deepgramApiKey`, `groqApiKey`, `openaiApiKey`, `openaiCompatibleApiKey`, `localToken`) are stored only in `chrome.storage.local` and read inside Extension pages (`options.html`, `popup.html`) and the Service Worker. Neither `page-hook.js` (`world: "MAIN"`) nor `content.js` (`world: "ISOLATED"`) receives raw secrets via `ContentSettingsSnapshot` (`Omit<SubPulseSettings, 'keys'>`).
2. **Scoped `MAIN` -> `ISOLATED` Messaging:** `page-hook.js` intercepts passive subtitle payloads (`.vtt`, `.srt`, `.ttml`, `json3`, `timedtext`, `.m3u8`) via `fetch`, `XMLHttpRequest`, and `HTMLMediaElement.prototype.addTextTrack`, forwarding structured subtitle events tagged with per-page message signatures without altering video DRM decryption.
3. **Closed/Isolated UI Surface:** `Cinema HUD` renders inside an `attachShadow({ mode: 'open' })` container (`#subpulse-hud-root`) with `all: initial` CSS reset, adopted stylesheet isolation, and fullscreen portal re-mounting onto `document.fullscreenElement`.

## Frame & Fullscreen Arbitration (`FrameArbiter`)

When a movie site embeds a player inside a cross-origin `<iframe>` (for example HLS/DASH players or nested theater containers), multiple frames run `content.js` simultaneously. Without arbitration, subtitles render twice or disappear when the user fullscreens the iframe.

- Every frame periodically reports `{ frameId, hasVideo, playing, muted, paused, isFullscreen, viewportArea, hasSubtitles }` to the Service Worker.
- `FrameArbiter` computes a deterministic winner prioritizing:
  1. The frame actively owning fullscreen (`isFullscreen === true`)
  2. Active playing frame (`playing === true`)
  3. Non-muted video (`!muted`)
  4. Larger rendered video/viewport area (`viewportArea`)
- Only the winning frame receives `HUD_SET_ACTIVE: true`; losing frames immediately hide their Shadow DOM overlay.

## Low-Latency Subtitle & Audio Pipeline

```mermaid
sequenceDiagram
    participant Video as Web Video / Frame
    participant MainHook as page-hook.js (MAIN)
    participant Content as content.js + Lookahead
    participant SW as Service Worker + Cache
    participant Offscreen as Offscreen + AudioWorklet
    participant AI as Live / Whisper / LLM

    alt Soft Subtitles Present (Tier 0: ~0ms)
        Video->>MainHook: VTT / SRT / timedtext / TextTrack
        MainHook->>Content: Parsed Cues
        Content->>SW: Lookahead batch (next 30s)
        SW->>AI: Batch translate (cached / AbortController on seek)
        AI-->>SW: Translated lines
        SW-->>Content: HUD cue update synced to video.currentTime
    else Audio-Only Stream (Tiers 1–3: 350–1300ms)
        Content->>SW: User clicks "Bật dịch âm thanh tab này"
        SW->>Offscreen: chrome.tabCapture streamId
        Offscreen->>Offscreen: AudioContext -> GainNode (0 or 1) + 16kHz Int16 Worklet
        Offscreen->>AI: Stream PCM / Valley-split WAV
        AI-->>SW: Partial / Final transcript or 1-Hop translation
        SW-->>Content: Sliding HUD window + Telemetry ms badge
    end
```

## Key Source Modules

| Module Path | Responsibility |
| :--- | :--- |
| `extension/src/shared/` | Typed settings sanitization (`sanitizeSettings`), theme mode switcher (`applyUiThemeMode`), design tokens (`tokens.css`). |
| `extension/src/core/subtitle-parser.ts` | WebVTT, SRT, YouTube `json3`, and TTML parser + short-cue coalescing & CJK segmentation. |
| `extension/src/core/lookahead-scheduler.ts` | Translates upcoming 30-second cue windows ahead of `video.currentTime` with seek abort handling & rate-limit backoff. |
| `extension/src/core/prefix-stabilizer.ts` | LocalAgreement-2 word prefix commit engine preventing flickering on interim ASR hypotheses. |
| `extension/src/core/micro-vad.ts` | Energy-valley speech segmenter with configurable pause (`320ms`), max segment (`2400ms`), `200ms` overlap, and pre-roll. |
| `extension/src/core/hud-text-window.ts` | Adaptive character-budget sliding window keeping `stable` + `unstable` tokens cleanly readable without overflow. |
| `extension/src/core/prompt-builder.ts` | Prompt presets, glossary enforcement (`source = target`), KV-cache-friendly static `systemPrompt`, and rolling bilingual dialogue pairs. |
| `extension/src/providers/` | Streaming adapters (`gemini-live`, `deepgram-live`), shared Gemini thinking fallback (`gemini-thinking`), segmented STT (`groq`/`openai`/`gemini-audio-vad`/`whisper-vad`), `local-companion`, `model-fetcher`, and `translation-response-parser`. |
| `extension/src/background/` | Service Worker lifecycle controller, LRU `TranslationCache`, and `FrameArbiter`. |
| `extension/src/offscreen/` | Offscreen audio capture page, `AudioWorklet` (`pcm-vad-worklet.js`), and in-memory WAV encoder (`wav-encoder.ts`). |
| `companion/subpulse_companion/` | Async loopback WebSocket server wrapping `faster-whisper` + Silero VAD + hallucination guard. |
