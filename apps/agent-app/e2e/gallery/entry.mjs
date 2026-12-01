// The gallery page (bundled for the browser by e2e/gallery.mjs): the real screens of src/ui.js, fed one
// example state from fixtures.mjs. Clicks run the real state machine (transition) with the gallery's
// fixed clock, and its effects are dropped, so nothing ever reaches a network, a chain or storage.
import { mount } from '../../src/ui.js';
import { transition } from '../../src/machine.js';
import { ready } from '../../src/wallet.js';
import { FIXTURES, NOW } from './fixtures.mjs';

const root = /** @type {HTMLElement} */ (document.getElementById('app'));
const name = new URLSearchParams(location.search).get('f');
const fixture = FIXTURES.find((f) => f.name === name);
const done = (status = '1') => { document.documentElement.dataset.galleryReady = status; };

/** A paragraph as src/main.js writes it (same class, id and text). */
function paragraph(className, id, text) {
  const p = document.createElement('p');
  p.className = className;
  if (id) p.id = id;
  p.textContent = text;
  root.replaceChildren(p);
}

/** The screens main.js and app.html draw without ui.js, word for word. */
const STATIC_DOM = {
  'other-tab': () => paragraph('notice', 'other-tab', 'This app is already open in another tab. Close that tab, then reload this one.'),
  insecure: () => paragraph('notice', 'insecure', 'This app only runs on a secure page (https:// or localhost) in a current browser, so it can stop two tabs from acting at once.'),
  'boot-failed': () => paragraph('error fatal', null, 'The app failed to start: crypto set-up failed in this browser.'),
  loading: () => {}, // app.html's own first paint, as served
};

async function start() {
  if (!fixture) throw new Error(`no gallery fixture named ${JSON.stringify(name)}`);
  if (fixture.staticDom) {
    STATIC_DOM[fixture.staticDom]();
    done();
    return;
  }
  await ready();
  let ctx = fixture.ctx();
  /** @type {ReturnType<typeof mount>} */
  let ui;
  ui = mount(root, {
    dispatch: async (event) => {
      const prev = ctx.state;
      const result = transition(ctx, event, NOW);
      if (result.ctx === ctx) return;
      ctx = result.ctx;
      ui.onStateChange(prev, ctx.state);
      ui.render(ctx);
    },
    unlockFor: () => {},
    now: () => NOW,
    journalSummary: async () => /** @type {any} */ (fixture.journal ?? null),
  });
  ui.render(ctx);
  if (fixture.busy) ui.setBusy(fixture.busy);
  if (fixture.warn) ui.warn(fixture.warn);
  if (fixture.fatal) ui.fatal(fixture.fatal);
  if (fixture.stopped) ui.setStopped(true);
  // For the runner's checks: a redraw with nothing changed, and a state change from outside (as a
  // timer or a chain read would cause), both while someone may be typing.
  /** @type {any} */ (window).__gallery = {
    rerender: () => ui.render(ctx),
    setState: (state) => {
      const prev = ctx.state;
      ctx = { ...structuredClone(ctx), state };
      ui.onStateChange(prev, state);
      ui.render(ctx);
    },
  };
  done();
}

start().catch((error) => {
  root.textContent = `Gallery error: ${error instanceof Error ? error.message : String(error)}`;
  done('error');
});
