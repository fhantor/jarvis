# UPGRADE_PLAN.md — Jarvis Always-On Windows Agent & Decision Engine

**Branch:** `feat/always-on-voice-agent`
**Base Commit:** `f8334fe` (`Separate Windows highlight from talk, fix stuck ink, and allow custom shortcuts`)
**Orchestrator:** Gemini 4 Hydrogen (`high`)
**Executor:** Hy4 flash (`OpenCode Go` via `DSH`, effort `max`) — single dedicated thread/session
**Validator:** DeepSeek V4.1 Flash (`OpenCode Go` via `DSH`, effort `max`) — single dedicated thread/session

---

## Baseline Audit (Verified at Start)
- Sidecar Node runtime: `v24.14.1`
- `@google/genai`: `v3.6.1` (verified `Decisions` API in `showcase/tauri/sidecar/node_modules/@google/genai/dist/genai.d.ts`: `ai.decisions.create({ model, input, questions })` supporting `type: "noul" | "choice" | "score"`, returning `answers[id]` with calibrated `confidence`, `noul` / `choice` + `probabilities` / `score` + `probabilities`).
- Sidecar tests (`node test/run.mjs`): running with isolated temp `HOME` per file.
- Rust helpers on Windows MSVC:
  - `showcase/tauri/src-tauri/hands-win`: `cargo test --locked` — 1/1 passed.
  - `showcase/tauri/src-tauri/voice-win`: `cargo test --locked` — 30/30 passed.

---

## Non-Negotiable Preservation Invariants
Must not regress commits `4a86131`, `52bb7a0`, `497dce9`, `f8334fe`:
1. Gemini 4 Live (`gemini-4-live`, `gemini-3.8-live`) & custom Live Model ID support.
2. Windows `voice-win` live capture/streaming & `cloudstt.mjs` Bengali (`bn-BD`, `bn-IN`) Classic STT.
3. Bengali text shaping (`Intl.Segmenter`, `Nirmala UI` / `Noto Sans Bengali`) & Bengali TTS/Live prompts (`।` sentence handling, Banglish technical terms).
4. Command Code, OpenCode Zen, OpenCode Go presets (`images: true` multimodal default, free tool-supported models).
5. WebView2 autoplay policy (`--autoplay-policy=no-user-gesture-required`).
6. Talk vs. Highlight separation (`live_look` during Live calls) & stuck-ink cleanup.

---

## Phase Roadmap & Status

### Phase 0: Baseline Audit, Core Decision Engine (`decision.mjs`), Bug Fixes & Safety Hardening
- **Status:** `completed`
- **Validator Verdict:** `PASS`
- **Commit:** `c907700`
- **Checklist:**
  - [x] Build `showcase/tauri/sidecar/decision.mjs` wrapping `@google/genai` `ai.decisions.create` (`models/gemini-decision-1` or `gemini-decision-1` normalized) for batched `noul`, `choice`, and `score` questions, strict compact payload discipline, timeout budget (`500ms`–`800ms` configurable), structured confidence extraction, and deterministic local fallback when disabled/offline/timed out/errored.
  - [x] Add Decision Layer settings (`decisionLayer`, `decisionModel`, `clickConfidenceThreshold`, `safetyBlockThreshold`, `ambientSpeechThreshold`, etc.) in `sidekick.mjs` (`DEFAULTS` + `panel()` + `onMenu()` / `onGuide()`), and expose controls in `showcase/panel/panel.js` + sync to `showcase/tauri/dist/panel/` when bundled.
  - [x] Add `showcase/tauri/sidecar/test/decision-calibration.test.mjs` with mocked unit tests + optional live calibration harness for Bengali/Banglish commands.
  - [x] Harden `safety.mjs` & `tools.mjs` (`run_command`, `write_file`, `act_in_app`): audit `allowActions` enforcement; add batched `decision.mjs` (`noul`) prompt-injection / destructive / exfiltration risk gate (with conservative rule-based fallback when Decision API is unavailable) forcing explicit confirmation above `safetyBlockThreshold`.
  - [x] Audit `local.mjs` + `sidekick.mjs` / `agentrun.mjs` for custom OpenAI-compatible gateway thinking parameter handling (`reasoning_effort` vs `thinking` / 400 fallback so Command Code, OpenCode Go/Zen, custom gateways never hard-fail on `400 Bad Request`).
  - [x] Harden `speech.mjs` Banglish TTS chunking around Bengali `।` and English `.` so versions (`v0.2.12`), filenames (`sidekick.mjs`), decimals (`$4.99`), and abbreviations (`e.g.`, `Dr.`, `v1.0`) never cause premature splits.
  - [x] Pass all targeted sidecar tests (`decision-calibration`, `decision-safety`, `safety`, `speech`, `toolschema`, `agents`, `agentrun`, `hands`, `e2e-classic`, `e2e-live`), bundle (`bundle.sh`), and Rust checks (`hands-win` 1/1, `voice-win` 30/30, `src-tauri` 24/24).

### Phase 1: Precision GUI Grounding & Decision-Verified Clicking
- **Status:** `completed`
- **Validator Verdict:** `PASS`
- **Commit:** `5774561`
- **Checklist:**
  - [x] Per-Monitor DPI Awareness (`PerMonitorV2`) & exact bidirectional coordinate transforms in `hands-win` / `voice-win` / `pointing.mjs`.
  - [x] Layer A: Browser Bridge (`browser-bridge.mjs`, CDP discovery/extraction/actions + URL/WS safety) for DOM interactive element bounds + clicks.
  - [x] Layer B: In-memory Set-of-Mark (SoM) tagging (`som.mjs`) combining DOM + UIA + OCR + `list_marks` / `act_on_mark`.
  - [x] Layer C: `decision.mjs` `choice` pre-click disambiguation, low-confidence highlight-and-confirm guardrail (`< clickConfidenceThreshold`), 200ms target preview ring (`pen.js`), and `decision.mjs` `noul` post-click verification.
  - [x] Cursor-proximity context ("Point & Speak").

### Phase 2: Full-Duplex "In-a-Call" Audio, True Barge-In & System Hotkey Engine
- **Status:** `completed`
- **Validator Verdict:** `PASS`
- **Commit:** `eb268c3`
- **Checklist:**
  - [x] WASAPI Loopback + WebRTC AEC3/NS/AGC in `voice-win`, re-enabling smooth barge-in in `livecall.mjs` (keeping configurable `echoGate` fallback with fade ramps).
  - [x] Local Silero VAD (ONNX) in `voice-win`.
  - [x] Key-swallowing global hotkey engine (`RegisterHotKey` / `WH_KEYBOARD_LL`) + multi-slot keybinding UI (PTT, Toggle Live Call, Quick Mute, Highlight/Ink, Global Emergency Abort `<150ms`).
  - [x] Ambient speech & smart vision gating via `decision.mjs` (`noul`).

### Phase 3: Always-On Live Agent Architecture & Decision-Driven Routing
- **Status:** `completed`
- **Validator Verdict:** `PASS`
- **Commit:** `a082d80`
- **Checklist:**
  - [x] `route.mjs` decision-driven routing (`live_direct`, `gui_executor`, `subagent_*`) + optimal thinking-effort selection (`low`/`medium`/`high`).
  - [x] Mid-task lifecycle control: progress streaming, `tell_agent`, cancellation, abort.
  - [x] 4-state call state machine (`Standby` → `Active Call` → `Soft Sleep` → `Acting`).
  - [x] Silent WebSocket auto-reconnect with `<live-state>` + rolling memory restoration.
  - [x] Event-driven active-window vision context.

### Phase 4: Persistent Hybrid Memory Engine with Decision Re-Ranking & Consolidation Gating
- **Status:** `completed`
- **Validator Verdict:** `PASS`
- **Commit:** `9eaa57a`
- **Checklist:**
  - [x] Local SQLite (`FTS5` + local embeddings) inside `Jarvis/Data` with lossless migration/sync (`_raw/` strictly read-only, backup first).
  - [x] `decision.mjs` `score` memory re-ranking (top 15–20 → top 5–8) with `sigof` diffing.
  - [x] `decision.mjs` `noul` gated background consolidator with deduplication & temporal superseding.
  - [x] Rolling working-memory handoff + episodic project/workspace state + Settings UI visibility (`panel.js`).
