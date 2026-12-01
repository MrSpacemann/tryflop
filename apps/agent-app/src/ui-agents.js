// "Give an AI agent a limit": the four views of the AGENTS state (SPEC.md, "Giving an AI agent a
// limit"). A module of its own on purpose: it draws with the app's own helpers, passed in by
// src/ui.js, and it owns its own words, so ui.js only carries one line naming the screen.
//
// Why an agent's limit is not the same thing as this app's own: this app holds the seed of its
// spending key, signs with it and can sweep its fee money back. An agent's key lives on someone
// else's computer. The chain enforces the cap, the per-payment limit, the daily cap, the length and
// "compute channels only"; this screen's job is to say that plainly, and to never claim more.
import { DIRECT } from './config.js';
import { AGENT_DEFAULTS } from './agents-core.js';
import { formatFlop } from './units.js';
import { unlockBackup } from './wallet.js';

const flopText = (planck) => `${formatFlop(BigInt(planck ?? '0'))} FLOP`;
/** Every decimal (FLOP has 18): what is about to be signed is shown exactly, never rounded (review, 26 Nov). */
const exactFlop = (planck) => `${formatFlop(BigInt(planck ?? '0'), 18)} FLOP`;
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What every code this screen can produce means, in the app's own voice. */
export function agentErrorText(error) {
  if (!error) return null;
  const m = {
    EMPTY: 'Paste the address the connector printed.',
    BAD_ADDRESS: 'That is not a Flop address. Copy it again from the connector.',
    SAME_AS_OWNER: 'That is this wallet\'s own address. An agent needs its own.',
    SAME_AS_APP_KEY: 'That is this app\'s spending key. It already has its own limit.',
    ALREADY_HAS_LIMIT: 'That address already has a limit from this wallet. Turn that one off first.',
    NOT_A_NUMBER: 'Use a plain number, like 5 or 0.5.',
    PER_TX_OVER_CAP: 'One payment cannot be more than the total.',
    DAILY_UNDER_PER_TX: 'A day\'s limit cannot be less than one payment.',
    CAP_TOO_LOW: `Give it at least ${formatFlop(DIRECT.maxChannelPlanck)} FLOP: less than one batch of AI answers is no use.`,
    CAP_TOO_HIGH: `Not enough FLOP for this limit. It keeps ${formatFlop(1n * 10n ** 18n)} FLOP back for your own fees and sends ${formatFlop(DIRECT.feeFloatPlanck)} FLOP as fee money.`,
    DAYS_OUT_OF_RANGE: 'Pick a whole number of days inside the range shown.',
    TOO_MANY_SESSIONS: 'This wallet already has 10 limits on Flop\'s chain, which is the most it allows. Turn one off first.',
    BALANCE_UNKNOWN: 'Your balance is not read yet. Wait a moment and try again.',
    AGENT_LIMIT_FAILED: 'Flop\'s chain refused the limit, so nothing was sent.',
    AGENT_LIMIT_UNCONFIRMED: 'We sent the limit but Flop\'s chain has not confirmed it yet. Nothing is sent twice: this screen checks first.',
    AGENT_SESSION_ENDED: 'That limit is already over on Flop\'s chain. Set it again, or try a little later.',
    AGENT_NOT_FOUND: 'Flop\'s chain does not have the limit: its time to land is over and it never landed, or it failed there, so nothing changed. You can sign it again.',
    SESSION_ROTATION_LIMITED: 'Flop\'s chain allows 3 new limits per wallet per hour. Nothing was sent. Try again later.',
    AGENT_FEE_FAILED: 'The limit is on Flop\'s chain, but its fee money did not go through, so the agent cannot pay yet. Send it from the list.',
    AGENT_FEE_UNCONFIRMED: 'The limit is on. We could not confirm the fee money yet; the agent\'s balance decides, and it is never sent twice.',
    AGENT_FEE_NOT_SENT: 'The fee money is in no block on Flop\'s chain (the transfer never landed, or it failed), so nothing was moved. Send it again from the list.',
    AGENT_REVOKE_FAILED: 'Flop\'s chain refused to turn it off, so it is still on.',
    AGENT_REVOKE_NOT_ACCEPTED: 'Flop\'s network turned the turn-off away before it reached the chain (most often: no FLOP left for its network fee), so its limit is still on.',
    AGENT_REVOKE_LOCKED: 'Your wallet locked before it was signed, so nothing was sent and its limit is still on. Enter your passphrase and try again.',
    AGENT_REVOKE_OFFLINE: 'Flop could not be reached, so nothing was sent and its limit is still on. Try again.',
    AGENT_REVOKE_NOT_SIGNED: 'This app could not prepare it for Flop\'s chain, so nothing was sent and its limit is still on.',
    AGENT_REVOKE_UNCONFIRMED: 'We sent the turn-off, but Flop\'s chain has not confirmed it yet. Nothing else is signed until it does.',
    AGENT_REVOKE_NOT_SENT: 'Turning it off did not land on Flop\'s chain in time, so its limit is still on. You can turn it off again.',
    AGENT_REVOKE_NOT_CONFIRMED: 'Turning it off did not land on Flop\'s chain in time, so its limit is still on. Try again.',
    AGENT_REVOKE_NOT_CHECKED: 'Flop\'s chain could not be read for an hour, so turning it off is not confirmed. If its limit still shows as on, try again.',
    AGENT_STALE_HEAD: 'Flop\'s network looks behind, or this device\'s clock is off, so nothing was signed. Check that your clock is set automatically, then try again.',
    AGENT_NO_LIMIT: 'There is no live limit for that address on Flop\'s chain, so nothing was signed.',
    OWNER_BUSY: 'Finish the step already in progress first: your wallet signs one thing at a time.',
  };
  return m[error.code] ?? error.message ?? 'Something went wrong.';
}

/**
 * The screen for `ctx.state === 'AGENTS'`.
 * @param {any} ctx
 * @param {any} view  ui.js's own view object (holds what must not be saved: typed fields)
 * @param {{
 *   h: Function, input: Function, field: Function, button: Function, act: Function,
 *   draft: Function, clearSecrets: Function, app: {dispatch: Function, unlockFor: Function, now: Function},
 *   busy: Function, render: Function, as?: Function,
 *   statusPanel?: Function, statusFor?: Function,
 * }} kit
 * @returns {Node[]}
 */
export function agentScreen(ctx, view, kit) {
  const { h, input, field, button, act, draft, clearSecrets, app, busy, as, statusPanel, statusFor } = kit;
  // `as(id)` asks the app which control is this screen's primary (ui.js's primaryAction), so the AGENTS
  // views follow the same one-main-button rule as every other screen instead of claiming it themselves.
  const primary = (id) => (as ? as(id) : { id, class: 'primary' });
  const a = ctx.agents ?? { view: 'list', grants: [], rows: null };
  // What the user just did comes first: a wrong passphrase must not hide behind an older failure.
  const err = view.localError ?? ctx.error ?? null;

  const errorBox = () => (err ? h('p', { class: 'error', role: 'alert' }, agentErrorText(err)) : null);
  // The same status panel every other screen opens with, from the same one source (ui.js's statusFor).
  const panel = () => (statusPanel && statusFor ? statusPanel(statusFor(ctx, app.now())) : null);
  const back = () => button('Back to the list', () => app.dispatch({ type: 'AGENT_CANCEL' }), { id: 'agent-cancel' });

  // ── The list ─────────────────────────────────────────────────────────────────────────────
  function list() {
    const rows = a.rows;
    const live = (rows ?? []).filter((r) => r.status === 'active').length;
    const card = (r) => {
      // The list is read from the chain, which does not know a turn-off is on its way: that lives in
      // the saved record, so the card asks it (review of cfc52c9, 24 Nov).
      const saved = (a.grants ?? []).find((g) => g.delegate === r.address) ?? null;
      const revoking = Boolean(r.revoking || saved?.revoking);
      // Its era is over and the chain could not settle it: nothing checks any more until a reload.
      const unconfirmed = saved?.eraOver && ['submitted', 'unknown'].includes(saved.status) ? 'limit'
        : saved?.fee?.eraOver && saved.fee.status === 'unknown' ? 'fee' : null;
      const line = r.own
        // The app's own key, once its limit is over (an earlier one, or the current one past its end):
        // not an agent, but the chain still counts its row.
        ? 'This app\'s own spending key. Its limit has ended, but Flop\'s chain still counts it towards your 10.'
        : r.status === 'active'
        ? `${flopText(r.capLeftPlanck)} of ${flopText(r.capPlanck)} left${r.daysLeft != null ? `, ending in about ${plural(Math.max(1, Math.round(r.daysLeft)), 'day')}` : ''}`
        : r.status === 'pending'
          ? (unconfirmed === 'limit' ? 'Flop\'s chain has not confirmed this limit. It is never sent twice: reload this page to look again.'
            : unconfirmed === 'fee' ? 'On Flop\'s chain. Its fee money is not confirmed, and it is never sent twice by itself: reload this page to look again.'
              : r.pending === 'fee' ? 'On Flop\'s chain, waiting for its fee money.' : 'Waiting for Flop\'s chain to confirm it.')
          : r.chainActive
            // Expired, but the chain still holds the record and counts it towards its 10.
            // Says only what is known: the chain counts it. Whether revoking an expired session is
            // accepted has not been measured yet (the devnet probe could not reach the RPC, 24 Nov),
            // so this does not promise the place comes back.
            ? 'Over: its limit has ended, but Flop\'s chain still counts it towards your 10.'
            : 'Over: its limit has ended.';
      return h('section', { class: 'card', 'data-agent': r.address },
        h('h3', { title: r.address }, r.own ? 'This app\'s own spending key' : short(r.address)),
        h('p', {}, line),
        r.status === 'active' && r.dayLeftPlanck != null ? h('p', { class: 'muted' }, `${flopText(r.dayLeftPlanck)} left today.`) : null,
        r.own || r.feePlanck == null ? null : h('p', { class: r.feeLow ? 'warnline' : 'muted' },
          `${flopText(r.feePlanck)} for network fees${r.feeLow ? ': too little to pay for an answer. Send more below' : ''}.`),
        r.computeOnly === false ? h('p', { class: 'warnline' }, 'This limit is not restricted to AI answers. Consider turning it off.') : null,
        // Its last turn-off's "still on" answer stays here until the next action on this card, or until
        // the chain no longer counts the row (it landed late after all).
        saved?.revokeNote && !revoking && r.chainActive ? h('p', { class: 'warnline' }, agentErrorText({ code: saved.revokeNote })) : null,
        h('div', { class: 'actions' },
          r.status === 'active' || r.status === 'pending' || r.chainActive ? button(revoking ? 'Turning off…' : 'Turn off its limit',
            () => { view.agentRevoke = r.address; view.agentFee = null; kit.render(ctx); }, { class: 'link', id: `revoke-${r.address}`, disabled: revoking }) : null,
          !r.own && (r.status === 'active' || r.pending === 'fee') ? button('Send more fee money',
            () => { view.agentFee = r.address; view.agentRevoke = null; kit.render(ctx); }, { class: 'link', id: `topup-${r.address}` }) : null),
        view.agentRevoke === r.address ? signOffPanel('revoke', r) : null,
        view.agentFee === r.address ? signOffPanel('fee', r) : null);
    };
    return [
      h('h1', { id: 'screen-title' }, 'Give an AI agent a limit'),
      h('p', { class: 'lead' }, 'An AI agent, like the Claude connector, can spend from your wallet through a limit you set here. It never sees your keys, and Flop\'s chain stops it at the limit.'),
      panel(),
      ...(rows ?? []).map(card),
      h('p', { class: 'muted' }, 'The Claude connector prints its address when you run flop-mcp init. Paste that address here.'),
      errorBox(),
      h('div', { class: 'actions' },
        button('Give an AI agent a limit', () => app.dispatch({ type: 'AGENT_NEW' }), primary('agent-new'))),
      h('div', { class: 'actions' }, button('Back', () => app.dispatch({ type: 'CLOSE_AGENTS' }), { id: 'agents-close' })),
    ];
  }

  /**
   * A card's owner transaction (turn a limit off, or send more fee money) is signed now, with the
   * passphrase just typed — never from a key an earlier action left unlocked, which is how the app's
   * own revoke works too (automated security review, 24 Nov).
   */
  function signOffPanel(kind, r) {
    const revoke = kind === 'revoke';
    return h('section', { class: 'card', 'data-panel': kind },
      h('h3', {}, revoke ? 'Turn this agent\'s limit off?' : 'Send this agent more fee money?'),
      h('p', {}, revoke
        ? 'This ends its limit on Flop\'s chain at once. What is left of its fee money stays with the agent: only it can send that back.'
        : `This sends ${formatFlop(DIRECT.feeFloatPlanck)} FLOP from your wallet to the agent, for network fees.`),
      field('Passphrase', input(`agent-${kind}-pass`, { type: 'password' })),
      h('div', { class: 'actions' },
        button(revoke ? 'Turn it off' : 'Send the fee money', () => act(async () => {
          const pair = unlockBackup(ctx.wallet.keystore, draft(`agent-${kind}-pass`));
          clearSecrets(`agent-${kind}-pass`);
          app.unlockFor(pair);
          view.agentRevoke = null;
          view.agentFee = null;
          await app.dispatch(revoke ? { type: 'AGENT_REVOKE', delegate: r.address } : { type: 'AGENT_TOP_UP', delegate: r.address });
        }), primary(`agent-${kind}-go`)),
        button('Cancel', () => {
          view.agentRevoke = null; view.agentFee = null; clearSecrets(`agent-${kind}-pass`); kit.render(ctx);
        }, { id: `agent-${kind}-cancel` })));
  }

  // ── The form ─────────────────────────────────────────────────────────────────────────────
  function form() {
    const max = a.maxDays;
    // The defaults are offered, not typed in: the connector's own reference grant.
    for (const [id, value] of [['agent-cap', AGENT_DEFAULTS.cap], ['agent-per-tx', AGENT_DEFAULTS.perTx], ['agent-daily', AGENT_DEFAULTS.daily], ['agent-days', String(AGENT_DEFAULTS.days)]]) {
      if (view.drafts[id] == null) view.drafts[id] = value;
    }
    return [
      h('h1', { id: 'screen-title' }, 'Give an AI agent a limit'),
      h('p', { class: 'muted' }, 'A limit is a capped permission on Flop\'s chain. You sign it once; the agent can then pay for AI answers within it, and nothing else.'),
      field('The agent\'s address', input('agent-address', { placeholder: '5…' }), 'The address the connector printed. It is not your wallet\'s address.'),
      field('In total, in FLOP', input('agent-cap', { inputmode: 'decimal' }), 'The most it may ever spend.'),
      field('Per payment, in FLOP', input('agent-per-tx', { inputmode: 'decimal' }), `The most one payment may take. About ${formatFlop(DIRECT.maxChannelPlanck)} FLOP buys one batch on devnet.`),
      field('Per day, in FLOP', input('agent-daily', { inputmode: 'decimal' }), 'The most it may spend in 24 hours.'),
      field('For, in days', input('agent-days', { inputmode: 'numeric' }), max == null ? '' : `Whole days, at most ${max}.`),
      errorBox(),
      h('div', { class: 'actions' },
        button('Continue', () => act(async () => {
          await app.dispatch({
            type: 'AGENT_SUBMIT',
            address: draft('agent-address').trim(),
            cap: draft('agent-cap').trim(),
            perTx: draft('agent-per-tx').trim(),
            daily: draft('agent-daily').trim(),
            days: draft('agent-days').trim(),
          });
        }), primary('agent-continue'))),
      h('div', { class: 'actions' }, back()),
    ];
  }

  // ── What the user is about to sign ───────────────────────────────────────────────────────
  function confirm() {
    const d = a.draft ?? {};
    const facts = [
      ['It can spend', `${exactFlop(d.capPlanck)} in total, at most ${exactFlop(d.perTxPlanck)} per payment and ${exactFlop(d.dailyPlanck)} every 24 hours`],
      ['It can pay for', 'AI answers only (compute channels). Nothing else on Flop.'],
      ['It gets', `${formatFlop(DIRECT.feeFloatPlanck)} FLOP for network fees, sent from your wallet now`],
      ['It cannot', 'move FLOP to another account, raise its own limit, or touch this app\'s spending key'],
      ['When you turn it off', 'its limit stops at once. The fee money stays with the agent, because only it can send it back.'],
      ['It ends by itself', `in ${plural(d.days ?? 0, 'day')}`],
    ];
    return [
      h('h1', { id: 'screen-title' }, 'Check what it can do'),
      h('p', {}, 'You are giving this address a limit on Flop\'s chain. Check it against the one the connector printed, character by character:'),
      // The whole address, never only the shortened form: this is where the FLOP will go.
      h('p', { class: 'address' }, h('code', { id: 'agent-address-full' }, d.delegate)),
      h('dl', { class: 'facts' }, ...facts.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      field('Passphrase', input('agent-pass', { type: 'password' })),
      errorBox(),
      h('div', { class: 'actions' },
        button('Sign and give the limit', () => act(async () => {
          const pair = unlockBackup(ctx.wallet.keystore, draft('agent-pass'));
          clearSecrets('agent-pass');
          app.unlockFor(pair);
          await app.dispatch({ type: 'SIGN_AGENT' });
        }), primary('agent-sign'))),
      h('div', { class: 'actions' }, back()),
    ];
  }

  // ── Signing ──────────────────────────────────────────────────────────────────────────────
  function signing() {
    const g = (a.grants ?? []).find((x) => x.delegate === a.draft?.delegate) ?? {};
    const step = (label, state) => h('li', { class: state }, label);
    const limitStep = g.status === 'fee' || g.status === 'active' ? step('Its limit is on Flop\'s chain ✓', 'done')
      : g.status === 'unknown' ? (g.eraOver ? step('Its limit: not confirmed by Flop\'s chain; never sent twice', 'todo') : step('Its limit: checking Flop\'s chain…', 'doing'))
        : g.status === 'failed' ? step('Its limit: refused', 'failed') : step('Its limit: sending…', 'doing');
    const fee = g.fee?.status;
    const feeStep = fee === 'done' ? step('Fee money for its network fees ✓', 'done')
      : fee === 'unknown' ? (g.fee.eraOver ? step('Fee money: not confirmed by Flop\'s chain; never sent twice', 'todo') : step('Fee money: checking Flop\'s chain…', 'doing'))
        : fee === 'sent' || fee === 'preparing' ? step('Fee money: sending…', 'doing')
          : g.status === 'fee' ? step('Fee money for its network fees', 'todo') : null;
    // Every step of the grant that is under way: "Back to the list" only while nothing is being sent.
    const working = ['SUBMIT_AGENT_SESSION', 'SEND_AGENT_SESSION', 'RECONCILE_AGENT_SESSION', 'PREPARE_AGENT_FEES', 'SEND_AGENT_FEES', 'RECONCILE_AGENT_FEES']
      .some((effect) => busy(effect));
    return [
      h('h1', { id: 'screen-title' }, 'Giving it a limit'),
      panel(),
      h('ul', { class: 'steps' }, limitStep, feeStep),
      errorBox(),
      working ? null : h('div', { class: 'actions' }, back()),
    ];
  }

  // ── What the chain says now ─────────────────────────────────────────────────────────────
  function result() {
    const d = a.draft ?? {};
    const row = (a.rows ?? []).find((r) => r.address === d.delegate) ?? null;
    const live = row?.status === 'active';
    return [
      h('h1', { id: 'screen-title' }, live ? 'Its limit is on' : 'Its limit is set up'),
      live
        ? h('p', {}, `${short(d.delegate)} can now spend ${flopText(row.capLeftPlanck)} on AI answers, at most ${flopText(row.perTxPlanck)} per payment.`)
        : h('p', {}, 'The limit is on Flop\'s chain. This screen will show its numbers as soon as the chain answers.'),
      live ? h('dl', { class: 'facts' },
        h('dt', {}, 'In total'), h('dd', {}, flopText(row.capPlanck)),
        h('dt', {}, 'Per payment'), h('dd', {}, flopText(row.perTxPlanck)),
        h('dt', {}, 'Per day'), h('dd', {}, flopText(row.dailyPlanck)),
        h('dt', {}, 'It can pay for'), h('dd', {}, row.computeOnly === false ? 'More than AI answers: turn it off below' : 'AI answers only'),
        h('dt', {}, 'Fee money'), h('dd', {}, row.feePlanck == null ? 'not read yet' : flopText(row.feePlanck)),
        h('dt', {}, 'Ends'), h('dd', {}, row.daysLeft == null ? 'unknown' : `in about ${plural(Math.max(1, Math.round(row.daysLeft)), 'day')}`)) : null,
      h('p', { class: 'muted' }, 'The agent can start spending as soon as it runs. Read from Flop\'s chain.'),
      errorBox(),
      h('div', { class: 'actions' },
        button('Done', () => app.dispatch({ type: 'AGENT_DONE' }), primary('agent-done'))),
    ];
  }

  switch (a.view) {
    case 'form': return form();
    case 'confirm': return confirm();
    case 'signing': return signing();
    case 'result': return result();
    default: return list();
  }
}