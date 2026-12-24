// Hang reload sequencing (permanent fix, 2026-12-24): after the user picks
// "Reload window" for a hung renderer we forcefully crash it. Reloading in the
// same tick races the crash — the reload lands on the dying renderer and is
// lost, leaving a dead window. The reload must wait for render-process-gone.
// A fallback timer covers the case where that event never arrives.
function createHangReloader({ crash, reload, fallbackMs = 2000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let pending = false;
  let timer = null;
  const fire = () => {
    if (!pending) return false;
    pending = false;
    if (timer !== null) { clearTimer(timer); timer = null; }
    reload();
    return true;
  };
  return {
    // User chose reload: crash the hung renderer, reload only once it is gone.
    request() {
      if (pending) return false;
      pending = true;
      timer = setTimer(fire, fallbackMs);
      try { crash(); } catch { /* gone event or fallback timer still reloads */ }
      return true;
    },
    // Returns true when this gone event was our hang kill (reload fired here,
    // caller must not also run crash accounting for it).
    onRenderProcessGone() { return fire(); },
    get pending() { return pending; },
  };
}
module.exports = { createHangReloader };
