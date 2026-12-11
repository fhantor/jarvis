// Voice mode: how Jarvis talks. 'classic' is on-device speech-to-text, the text brain, then text-to-speech; 'live' is a
// Gemini Live call (speech to speech). Stored in config as voiceMode; read at startup, flipped from Settings.
export const VOICE_MODES = ['classic', 'live'];
export const DEFAULT_VOICE_MODE = 'classic';
export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';
export const LIVE_MODELS = [
  { id: 'gemini-4-live', name: 'Gemini 4 Live' },
  { id: 'gemini-3.8-live', name: 'Gemini 3.8 Live' },
];
// In Live, dual_brain delegates reasoning to the selected GG-Agent model after
// deterministic perception and intent gates. direct_live keeps the original
// Gemini-native tool loop for quick users who prefer its lowest latency.
export const CORTEX_MODES = ['dual_brain', 'direct_live'];
export const DEFAULT_CORTEX_MODE = 'dual_brain';

// The active mode: anything but 'live' (a missing field, a hand-edit gone wrong) is Classic.
export const voiceModeOf = (config) => (config?.voiceMode === 'live' ? 'live' : DEFAULT_VOICE_MODE);

// Sets the mode; false (nothing changed) for a value that is not a mode.
export function setVoiceMode(config, mode) {
  if (!VOICE_MODES.includes(mode)) return false;
  config.voiceMode = mode;
  return true;
}

// The Gemini Live model: the one in config, else DEFAULT_LIVE_MODEL.
export const liveModelOf = (config) => (typeof config?.liveModel === 'string' && config.liveModel.trim()) || DEFAULT_LIVE_MODEL;

// Sets the Gemini Live model (preset or custom ID); false for invalid IDs.
export function setLiveModel(config, model) {
  const id = String(model ?? '').trim();
  if (!id || id.length > 120 || !/^[a-zA-Z0-9._:/-]+$/.test(id)) return false;
  config.liveModel = id;
  return true;
}

// Missing or invalid saved values fall back to the dual-brain path.
export const cortexModeOf = (config) => CORTEX_MODES.includes(config?.cortexMode) ? config.cortexMode : DEFAULT_CORTEX_MODE;

export function setCortexMode(config, mode) {
  if (!CORTEX_MODES.includes(mode)) return false;
  config.cortexMode = mode;
  return true;
}

// The Gemini Live voice: the one in config, else the Gemini voice the current look speaks in (closest to Jarvis today).
export const liveVoiceOf = (config, lookVoice) => config?.liveVoice || lookVoice;

// Picks the Live voice (setup's reply step in Live); false (nothing changed) for a name not in the prebuilt list.
export function setLiveVoice(config, voice, voices) {
  if (!voices.some((v) => v.id === voice)) return false;
  config.liveVoice = voice;
  return true;
}
