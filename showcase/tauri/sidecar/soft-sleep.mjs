// Soft Sleep: a call that is open but silent spends 0 audio tokens. ACTIVE -> SOFT_SLEEP -> WAKING -> ACTIVE, with a
// re-arming idle timer (no drift: the due time is checked against now(), so a timer that fires a little early or after
// a touch() simply re-arms). Small and dependency-free, so it can be tested without a Live socket or a microphone.
//
// Extra options beyond the work order's drop-in:
// - canSleep(): when the idle timer fires and this returns false (a tool runs, Jarvis is acting in an app, ...), the
//   timer re-arms instead of sleeping. It is checked *before* sleeping, so a busy call never goes quiet by accident.
// - sleep(): go to Soft Sleep now (the app's explicit enterSoftSleep path), still guarded by canSleep().
const ACTIVE = 'ACTIVE';
const SOFT_SLEEP = 'SOFT_SLEEP';
const WAKING = 'WAKING';

/** A timer that never keeps the process alive: a sleeping call must not hold a Node test or the sidecar open. */
const unrefTimer = (timer) => { try { timer.unref?.(); } catch {} return timer; };

export function createSoftSleep({
  idleMs = 45_000,
  onSleep = () => {},
  onWake = async () => {},
  canSleep = () => true,
  now = () => Date.now(),
} = {}) {
  const idle = Math.max(0, Number(idleMs) || 0);
  let state = ACTIVE; // 'ACTIVE' | 'SOFT_SLEEP' | 'WAKING'
  let lastActivityAt = now();
  let timer = null;
  let wakePromise = null;
  let enabled = true;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  // `blockedMs` is a bounded retry delay for the case where sleeping is not allowed yet: re-arming with the normal
  // remaining-idle delay would be 0 ms once the call is older than idleMs and would spin the event loop.
  function arm(blockedMs = null) {
    clearTimer();
    if (!enabled || state !== ACTIVE || idle <= 0) return;
    const delay = blockedMs == null ? Math.max(0, idle - (now() - lastActivityAt)) : blockedMs;
    timer = unrefTimer(setTimeout(() => {
      timer = null;
      if (!enabled || state !== ACTIVE) return;
      const elapsed = now() - lastActivityAt;
      if (elapsed < idle) {
        arm();
        return;
      }
      let maySleep = true;
      try { maySleep = !!canSleep(); } catch { maySleep = false; } // a broken guard keeps the call awake, never sleepy
      if (!maySleep) {
        arm(Math.max(1, Math.min(idle, 250))); // sleep blocked: retry on a bounded, unref'd timer, never a 0 ms spin
        return;
      }
      state = SOFT_SLEEP;
      try { onSleep({ idleMs: elapsed }); } catch {} // a timer callback must never throw
    }, delay));
  }

  function touch(reason = 'activity') {
    lastActivityAt = now();
    if (state === ACTIVE) arm();
    return { state, woke: false, reason };
  }

  async function wake(reason = 'speech') {
    lastActivityAt = now();
    if (state === ACTIVE) {
      arm();
      return { state: ACTIVE, woke: false };
    }
    // A wake already in flight is shared: two voiced frames in the same tick must not run onWake twice.
    if (state === WAKING && wakePromise) {
      await wakePromise;
      return { state, woke: true };
    }
    state = WAKING;
    clearTimer();
    wakePromise = (async () => {
      try {
        await onWake({ reason });
        state = ACTIVE;
        lastActivityAt = now();
        arm();
      } catch (err) {
        state = SOFT_SLEEP;
        throw err;
      } finally {
        wakePromise = null;
      }
    })();
    await wakePromise;
    return { state, woke: true };
  }

  /** Go to Soft Sleep now (an explicit request); false when busy, disabled, or already asleep. */
  function sleep(reason = 'manual') {
    if (!enabled || state !== ACTIVE) return false;
    let maySleep = true;
    try { maySleep = !!canSleep(); } catch { maySleep = false; }
    if (!maySleep) {
      // Sleep blocked: retry on a bounded, unref'd timer; the normal remaining-idle delay would be 0 ms once the call
      // is older than idleMs and would spin the event loop.
      arm(Math.max(1, Math.min(idle, 250)));
      return false;
    }
    clearTimer();
    state = SOFT_SLEEP;
    lastActivityAt = now();
    try { onSleep({ idleMs: 0, reason }); } catch {}
    return true;
  }

  function setEnabled(value) {
    enabled = Boolean(value);
    if (!enabled) clearTimer();
    else if (state === ACTIVE) arm();
  }

  function stop() {
    clearTimer();
    state = ACTIVE;
    lastActivityAt = now();
  }

  arm(); // the clock starts at creation, so an idle machine sleeps without needing a first touch()

  return {
    get state() { return state; },
    get isSleeping() { return state === SOFT_SLEEP; },
    shouldStreamAudio: () => state === ACTIVE,
    touch,
    wake,
    sleep,
    arm,
    setEnabled,
    stop,
  };
}

export default createSoftSleep;
