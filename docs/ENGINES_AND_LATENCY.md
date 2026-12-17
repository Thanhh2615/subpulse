# Engines, Models & Latency Tuning Guide

SubPulse supports six live audio processing engines and three text translation backends so you can optimize for minimal latency, zero marginal cost, custom self-hosted LLMs, or fully offline GPU execution.

---

## Audio Engines Comparison

| Engine ID | Mode | Expected Latency | Requires Whisper? | Text Translation Step | Best Use Case |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `gemini-live` | Bidirectional WebSocket 1-Hop | ~350–650 ms | No | Direct audio-to-target speech-to-text in 1 hop | Fastest end-to-end movie & livestream translation without subtitle tracks |
| `deepgram-live` | Streaming WebSocket ASR | ~400–750 ms | No | Paired with configured Text Translator | Rapid conversational English/multilingual streams with LocalAgreement-2 prefix locking |
| `gemini-audio-vad` | Bounded Micro-VAD -> Gemini Flash | ~650–1200 ms | No | Multimodal Gemini Flash audio prompt in 1 hop | Fallback when an API key lacks Gemini Live BidiGenerateContent access |
| `groq-whisper` | Micro-VAD WAV -> Groq REST | ~700–1300 ms | Cloud Whisper (`whisper-large-v3-turbo`) | Paired with Text Translator | High accuracy on noisy movies, anime, or mixed accents |
| `openai-whisper` | Micro-VAD WAV -> OpenAI REST | ~900–1600 ms | Cloud Whisper (`whisper-1` / `gpt-4o-transcribe`) | Paired with Text Translator | Maximum transcription fidelity across 50+ languages |
| `local-companion` | Loopback WebSocket -> `faster-whisper` | ~450–900 ms | Local Python + CUDA/CPU | Paired with Text Translator | Privacy-first offline transcription with zero cloud audio upload |

---

## Text Translation Backends (Soft Subtitles + Transcript Translation)

| Backend ID | Endpoint | Context & Glossary Support | Rate-Limit & Cache Handling |
| :--- | :--- | :--- | :--- |
| `google-free` | Public translate endpoint | Plain line batching | Per-cue LRU cache (`TranslationCache`) |
| `gemini-flash` | Gemini `generateContent` (`gemini-2.5-flash` / `gemini-2.5-flash-lite`) | Full `System Prompt`, 6 presets, 40-entry glossary, rolling `0–8` bilingual pairs | Structured index recovery (`translation-response-parser.ts`) + `Retry-After` propagation |
| `openai-compatible` | Custom Base URL (`Groq`, `OpenAI`, `Ollama`, `vLLM`, local gateways) | Full `System Prompt`, presets, glossary, rolling dialogue memory | Automatic fallback when reasoning/thinking flags are unsupported + `429` backoff |

---

## Key Latency & Stability Mechanisms

### 1. Bounded Speech-Turn Flushing (`gemini-live.ts`)
Continuous dialogue without clear pauses can cause upstream WebSocket VAD servers to buffer audio for tens of seconds before emitting text. SubPulse tracks frame RMS energy in parallel:
- Starts the WebSocket with `START_SENSITIVITY_LOW` to avoid noise-triggered fragmentation.
- Sends `audioStreamEnd: true` when a sustained quiet valley occurs after speech, when silence exceeds the configured VAD pause threshold, or when a continuous speech segment reaches `vadMaxSegmentMs * 1.5`.
- Cancels stale pending turns safely with an exponential safety cap when upstream turn completion lags.

### 2. Micro-VAD & Energy-Valley Splitting (`micro-vad.ts`)
- **Pre-roll buffer (`120 ms`):** Captures the onset consonant before RMS crosses the speech threshold.
- **Pause flush (`vadPauseMs`, default `320 ms`, range `180–1200 ms`):** Flushes a phrase quickly once the speaker pauses.
- **Max segment split (`vadMaxSegmentMs`, default `2400 ms`, range `1200–4500 ms`):** Looks for a low-energy dip (valley) rather than mid-word slicing, carrying a `200 ms` overlap to preserve continuous meaning.

### 3. Lookahead Soft-Subtitle Scheduler (`lookahead-scheduler.ts`)
- When `.vtt`, `.srt`, `.ttml`, `json3`, or `<track>` subtitles exist on a page, SubPulse translates cues **30 seconds ahead** (`lookaheadSeconds`, configurable `10–60s`) before they play, giving `0 ms` perceived display latency during playback.
- Seeking/scrubbing the timeline immediately triggers `AbortController` to cancel obsolete in-flight requests and re-center around the new playback timestamp.

### 4. Backpressure Queue (`backpressure-queue.ts`)
If network throughput drops temporarily, queued outgoing audio segments are bounded by `backpressureMax` (default `2`, range `1–4`). Oldest stale chunks are evicted first so subtitles always catch up to the scene on screen instead of lagging minutes behind.

### 5. Silent Monitor Mode
Enable **Tắt tiếng loa khi dịch (Silent Monitor)** in Options -> **Tối ưu tốc độ** or directly from the extension Popup to mute the captured tab's `GainNode` to `0` locally while continuing live PCM streaming to your translation engine.
