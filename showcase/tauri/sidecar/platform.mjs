// What the model is told about the computer it's on, and which of the hands helper's features this one has.
// Pure, so the wording for each system is tested without running on it (test/platform.test.mjs).

/** The prompt's platform line. "darwin" alone left the model using PC habits on a Mac (Cmd+End, cat -A), and the
 *  same goes the other way on Windows (Cmd, ls, grep). */
export function platformLine(platform, { macVersion = '', arch = '', release = '', session = '', desktop = '', distro = '' } = {}) {
  if (platform === 'darwin') {
    return `Platform: macOS${macVersion ? ` ${macVersion}` : ''} on ${arch === 'arm64' ? 'Apple silicon' : 'Intel'}. Use Mac keys: Cmd, not Ctrl; the end and start of a document are Cmd+Down and Cmd+Up, of a line Cmd+Right and Cmd+Left (Home and End don't move the cursor in most Mac apps). Shell commands are the macOS (BSD) versions, not GNU: no cat -A, grep -P, date -d or sed -i without ''.`;
  }
  if (platform === 'win32') {
    const build = +String(release).split('.')[2] || 0;
    const name = build ? `Windows ${build >= 22000 ? '11' : '10'}` : 'Windows';
    return `Platform: ${name} on ${arch === 'arm64' ? 'Arm' : 'x64'}. Use Windows keys: Ctrl, not Cmd (in act_in_app steps cmd means Ctrl); the end and start of a document are Ctrl+End and Ctrl+Home, of a line End and Home. run_command runs in cmd.exe: use Windows commands (dir, type, where, findstr) or powershell -NoProfile -Command "…", not Unix ones like ls -la, cat, grep or sed. Paths look like C:\\Users\\name, and ~ is the user's folder.`;
  }
  if (platform === 'linux') {
    const wayland = session !== 'x11';
    // XDG_CURRENT_DESKTOP reads "ubuntu:GNOME": the last part is the desktop itself.
    const de = String(desktop).split(':').filter(Boolean).pop() ?? '';
    return `Platform: Linux${distro ? ` (${distro})` : ''} on ${arch === 'arm64' ? 'Arm' : 'x64'}, ${de ? `the ${de} desktop` : 'a desktop'} on ${wayland ? 'Wayland' : 'X11'}. Use PC keys: Ctrl, not Cmd; the end and start of a document are Ctrl+End and Ctrl+Home, of a line End and Home. run_command runs in bash with the GNU tools (grep -P, sed -i with no '', date -d all work), not the macOS ones. Software comes from the distro's own package manager (apt, dnf, pacman, zypper) or Flatpak or Snap: check which is there before naming one, and installing needs the user's password, so give them the command instead of running sudo. Paths look like /home/name, and ~ is the user's folder.${wayland ? " Wayland keeps apps from seeing the pointer, clicks and keys in other apps: you can't tell where the user's cursor is or what they clicked, so a draw beat never waits for a click or hover (beats play one after another), and nothing follows their cursor." : ''}`;
  }
  return `Platform: ${platform}.`;
}

/** Linux: "x11" or "wayland". The app says which (JARVIS_SESSION); run without it, the same signs the app reads. */
export function linuxSession(env = process.env) {
  if (env.JARVIS_SESSION === 'x11' || env.JARVIS_SESSION === 'wayland') return env.JARVIS_SESSION;
  return String(env.XDG_SESSION_TYPE ?? '').toLowerCase() === 'wayland' || env.WAYLAND_DISPLAY ? 'wayland' : 'x11';
}

/** Whether the app can see the pointer and clicks over other apps: draw beats that wait for a click or hover,
 *  the Cursor size and following the cursor all need it. Everywhere but a Wayland session. */
export const seesPointer = (platform, session) => platform !== 'linux' || session === 'x11';

/** Whether the app can hold global shortcuts and watch the talk keys itself. On Wayland no app can: there the
 *  user binds keys to `jarvis --summon`, `--talk` and the rest in the desktop's keyboard settings. */
export const hasHotkeys = (platform, session) => platform !== 'linux' || session === 'x11';

/** The pairs offered for the talk keys (held to talk), the default first. Users can also pick Off and use a custom key. */
export const talkChords = (platform) => (platform === 'darwin'
  ? [['control', 'option'], ['option', 'command'], ['control', 'command'], ['control', 'shift'], ['option', 'shift']]
  : [['control', 'option'], ['control', 'shift'], ['option', 'shift'], ['control', 'command'], ['option', 'command']]);

/** The pairs offered for the type-to-ask shortcut (a quick tap of two modifier keys), the default first. */
export const writeChords = (platform) => (platform === 'darwin'
  ? [['option', 'command'], ['control', 'command'], ['control', 'option'], ['control', 'shift'], ['option', 'shift']]
  : [['control', 'shift'], ['control', 'option'], ['option', 'shift'], ['control', 'command'], ['option', 'command']]);

/** The pairs offered for the highlight keys (held to circle part of the screen), the default first. */
export const highlightChords = (platform) => (platform === 'darwin'
  ? [['control', 'command'], ['option', 'shift'], ['control', 'option'], ['option', 'command'], ['control', 'shift']]
  : [['control', 'command'], ['option', 'shift'], ['control', 'option'], ['control', 'shift'], ['option', 'command']]);

/** Two modifier pairs are the same keys, whichever order they're written in. */
export const samePair = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === 2 && b.length === 2 && a.every((m) => b.includes(m)) && b.every((m) => a.includes(m));

// Always-on voice's five slots. Unlike the modifier pairs above these are single accelerators the voice helper
// watches, so they must never collide with each other or with the existing shortcuts (sidekick passes those in
// `reserved`). F1–F12, or at least one of Control/Alt/Shift/Command/Win/Super plus a key, like the panel recorder.
export const VOICE_HOTKEY_SLOTS = ['ptt', 'liveToggle', 'quickMute', 'highlight', 'emergencyAbort'];
export const voiceHotkeyDefaults = (platform) => {
  const mod = platform === 'win32' ? 'Control+Shift+' : 'Control+Alt+';
  return { ptt: `${mod}KeyV`, liveToggle: `${mod}KeyB`, quickMute: `${mod}KeyM`, highlight: `${mod}KeyH`, emergencyAbort: `${mod}KeyX` };
};
const HOTKEY_ACCEL = /^(?:F([1-9]|1[0-2])|(?:Control|Alt|Shift|Command|Win|Super)\+(?:(?:Control|Alt|Shift|Command|Win|Super)\+)*[A-Za-z0-9]{1,16})$/;
/** Validated bindings for all five slots: a missing, malformed, reserved or duplicate saved value falls back to the
 *  platform default (or '' when that is taken too). 'off' saves a slot as '' with no binding. */
export function voiceHotkeys(platform, saved = {}, reserved = []) {
  const defaults = voiceHotkeyDefaults(platform);
  const used = new Set((Array.isArray(reserved) ? reserved : []).filter((x) => typeof x === 'string'));
  const valid = (v) => typeof v === 'string' && v.length <= 60 && HOTKEY_ACCEL.test(v);
  const explicit = VOICE_HOTKEY_SLOTS.filter((s) => valid(saved?.[s]));
  // An explicit save wins over another slot's default; a default that collides steps aside rather than double-bind.
  const order = [...explicit, ...VOICE_HOTKEY_SLOTS.filter((s) => !explicit.includes(s))];
  const out = {};
  for (const slot of order) {
    const v = saved?.[slot];
    if (v === 'off') { out[slot] = ''; continue; }
    const want = valid(v) ? v : defaults[slot];
    const pick = !used.has(want) ? want : want !== defaults[slot] && !used.has(defaults[slot]) ? defaults[slot] : '';
    out[slot] = pick;
    if (pick) used.add(pick);
  }
  return Object.fromEntries(VOICE_HOTKEY_SLOTS.map((s) => [s, out[s]]));
}

/** The type-to-ask pair in use: the saved one when it's on offer and isn't the talk pair, else the first on offer that
 *  isn't. So a config from before this shortcut, or a talk pair already set to its default, still gets one.
 *  Saved as 'off': the tap is off, so null (it can clash with another app's shortcut, like Wispr Flow's). */
export function writeChord(platform, talk, saved) {
  if (saved === 'off') return null;
  const offered = writeChords(platform);
  return offered.find((c) => samePair(c, saved) && !samePair(c, talk)) ?? offered.find((c) => !samePair(c, talk)) ?? offered[0];
}

/** The highlight keys (held to circle part of the screen, macOS and Windows): the saved pair, else Control+Command,
 *  else Option+Shift, else another offered pair, whichever is first that isn't the talk or type-to-ask pair.
 *  null: off (saved as 'off', unsupported platform, or every pair taken). */
export function highlightChord(platform, talk, write, saved) {
  if ((platform !== 'darwin' && platform !== 'win32') || saved === 'off') return null;
  const offered = highlightChords(platform);
  const valid = offered.filter((c) => samePair(c, saved));
  return [...valid, ...offered].find((c) => !samePair(c, talk) && !samePair(c, write)) ?? null;
}

/** The voice helper's mic list ({"type":"mics"}), checked: up to 40 mics with a string id, names and ids cut short, and
 *  the one automatic uses now (macOS: the built-in mic while the default is a Bluetooth headset). */
export function cleanMics(m) {
  const list = (Array.isArray(m?.list) ? m.list : []).filter((x) => typeof x?.id === 'string' && x.id)
    .map((x) => ({ id: x.id.slice(0, 300), name: String(x.name || x.id).slice(0, 120) })).slice(0, 40);
  return { list, auto: String(m?.auto || m?.default || '').slice(0, 300) };
}

/** Voice in: Apple's speech on macOS, Parakeet on the PC on Windows and Linux. */
export const hasVoice = (platform) => platform === 'darwin' || platform === 'win32' || platform === 'linux';

/** The speech model has to be downloaded first (Parakeet): Windows and Linux. */
export const needsVoiceModel = (platform) => platform === 'win32' || platform === 'linux';

/** The wake word ("Hey Jarvis"): Apple's speech on macOS, the Parakeet helper on Windows and Linux. */
export const hasWakeWord = (platform) => platform === 'darwin' || needsVoiceModel(platform);

/** Whether the hands helper's tools are on: always on macOS (they explain what's missing), elsewhere when the
 *  helper is there (Jarvis sets JARVIS_HANDS to it). */
export const hasHands = (platform, hands) => platform === 'darwin' || !!hands;

/** Ask About an Area (the snap shortcut and menu item): the helper's area selection, on macOS and Windows.
 *  Linux has no hands helper yet, so none of the three below. */
export const canSnap = (platform, hands) => platform === 'darwin' || (platform === 'win32' && !!hands);

/** Circling something while holding the talk keys: the voice helper draws it, on macOS and Windows. */
export const canCircle = (platform) => platform === 'darwin' || platform === 'win32';

/** What to say when the voice helper can't use the microphone, from its no_input reason (the Mac helper sends
 *  failed when a mic is there but won't open, and none for a missing mic). */
export function micTrouble(platform, reason, detail = '') {
  const win = platform === 'win32';
  const sound = win ? 'Settings > System > Sound > Input' : 'your sound settings';
  switch (reason) {
    case 'busy':
      return `Another app has the microphone to itself. Close anything that might be recording (calls, streaming, recorders) and try again.${win ? ' Or untick "Allow applications to take exclusive control" in the mic\'s properties.' : ''}`;
    case 'blocked':
      return win
        ? 'Windows won\'t let me use the microphone. In the Privacy settings I just opened, turn on microphone access and "Let desktop apps access your microphone". If they\'re on already, antivirus or work settings may be blocking it.'
        : 'The system won\'t let me use the microphone. Check your privacy and sound settings, then try again.';
    case 'lost':
      return 'The microphone cut out: it was unplugged, the input changed, or a Bluetooth headset switched modes. Try again.';
    case 'failed':
      return `I couldn't open the microphone${detail ? ` (${String(detail).slice(0, 120)})` : ''}. Check it is the input picked in ${sound}, then try again.`;
    default:
      return `I can't find a microphone. Plug one in and try again.${platform === 'darwin' ? '' : ` If one is plugged in, check it is the input picked in ${sound}.`}`;
  }
}
