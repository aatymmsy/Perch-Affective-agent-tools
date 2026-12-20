/* Mobile host for the user's bundled 栖居 0.8.1 scene; see provenance.md. */
(() => {
  'use strict';
  const { places } = window.MeijuQijuPlaces;
  const periods = new Set(['day', 'night']);
  let ready = false, failed = false, closed = false, active = true;
  let selected = null, pending = { place: 'garden', period: 'day' };
  let frame = null, request = 0, remaining = 0, lastDraw = -Infinity;
  const nativeFrame = window.requestAnimationFrame.bind(window);
  const cancelFrame = window.cancelAnimationFrame.bind(window);
  const emit = value => { if (window.parent !== window) window.parent.postMessage(value, '*'); };
  const mobile = new URLSearchParams(location.search).get('mode') === 'mobile';
  const frameInterval = mobile ? 64 : 32;

  function schedule(callback) {
    frame = callback;
    if (closed || failed || !active || document.hidden || !remaining || request) return;
    request = nativeFrame(now => {
      request = 0;
      if (closed || failed || !active || document.hidden) return;
      if (now - lastDraw < frameInterval) { schedule(callback); return; }
      remaining--;
      lastDraw = now;
      callback(now);
    });
  }
  function invalidate(count = mobile ? 12 : 20) {
    remaining = Math.max(remaining, count);
    if (frame) schedule(frame);
  }
  function reportError() {
    if (failed || closed) return;
    failed = true;
    if (request) cancelFrame(request);
    request = 0; remaining = 0;
    document.documentElement.dataset.meijuScene = 'error';
    emit({ type: 'meiju-scene-error' });
  }
  function select(value) {
    pending = value;
    if (!ready || failed || closed) return;
    if (selected?.place === value.place && selected.period === value.period) return;
    try {
      window.MeijuQijuScene.select(value.place, value.period);
      selected = value;
      document.documentElement.dataset.meijuPlace = value.place;
      document.documentElement.dataset.meijuPeriod = value.period;
      invalidate();
    } catch (error) { console.error('Qiju scene selection failed', error); reportError(); }
  }
  function inspect() {
    const failure = document.getElementById('error-state');
    if (failure && !failure.classList.contains('hidden')) { reportError(); return; }
    const loading = document.getElementById('loading');
    if (!ready && !failed && window.MeijuQijuScene && loading?.classList.contains('loaded')) {
      ready = true;
      document.documentElement.dataset.meijuScene = 'ready';
      select(pending);
      if (!failed) emit({ type: 'meiju-scene-ready' });
    }
  }
  window.MeijuQijuEmbed = Object.freeze({ schedule, pixelRatioLimit: mobile ? 0.8 : 1 });
  const observer = new MutationObserver(inspect);
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  window.addEventListener('message', event => {
    if (event.source !== window.parent || window.parent === window) return;
    const value = event.data;
    if (!value || typeof value !== 'object') return;
    if (value.type === 'meiju-scene-select' && typeof value.place === 'string' && Object.hasOwn(places, value.place) && periods.has(value.period)) {
      select({ place: value.place, period: value.period });
    } else if (value.type === 'meiju-scene-active' && typeof value.active === 'boolean') {
      active = value.active;
      if (!active && request) { cancelFrame(request); request = 0; }
      if (active) invalidate();
    }
  });
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'keyup']) {
    window.addEventListener(type, () => invalidate(), { passive: true });
  }
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || window.parent === window) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    emit({ type: 'meiju-scene-close' });
  }, { capture: true });
  window.addEventListener('resize', () => queueMicrotask(() => {
    window.MeijuQijuScene?.resize(); invalidate();
  }));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && request) { cancelFrame(request); request = 0; }
    if (!document.hidden) invalidate();
  });
  window.addEventListener('error', () => queueMicrotask(inspect));
  window.addEventListener('pagehide', () => {
    closed = true; observer.disconnect();
    if (request) cancelFrame(request);
    window.MeijuQijuScene?.dispose();
  });
  window.addEventListener('load', inspect);
})();
