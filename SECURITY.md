# Security Policy

## Credential & Key Isolation

- **API keys live only in local extension storage** (`chrome.storage.local`) and are accessed only by the privileged Extension Service Worker, Options Workbench, and Popup. Web page scripts (`world: "MAIN"`) and injected content scripts never read API keys or receive raw authorization headers.
- **No built-in keys or remote telemetry:** SubPulse ships with zero embedded API keys and never sends usage analytics, browsing history, or audio transcripts to any server other than the AI/STT endpoints explicitly configured by the user.

## Local Whisper Companion Loopback Guard

- The optional Python WebSocket Companion binds strictly to loopback (`127.0.0.1` / `localhost`).
- Connections require a generated cryptographic token (`?token=<companion_token>`) stored outside the repository at `%LOCALAPPDATA%\SubPulse\companion_token.txt`.
- Non-browser or arbitrary untrusted web `Origin` headers are rejected unless explicitly matching Chromium extension or loopback dev origins.

## Reporting a Vulnerability

Please open a private security advisory on GitHub or report reproduction details without sharing real API keys or private credentials.
