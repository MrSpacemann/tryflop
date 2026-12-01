# Flop connector: state diagrams (source of truth)

Source of truth: change this first. `src/payer.js` (the batch and the ask path), `src/outcome.js` (how a turn error ends), `src/guard.js` (limits) and `src/claim.js` (testnet's faucet claim and the transfer to the owner) must match it; code that does not is wrong.

### One `ask_flop` call

```
 RECEIVED ──input invalid (size, model not allowlisted, max_flop above the ceiling)──────────▶ REFUSED: nothing bought
   │ same question (fingerprint), by its FINISH: asked ≤ 15 min ago, or still in flight however long:
   │   in flight, not cancelled by its own client ──join it──▶ (same result as that call)
   │   in flight, cancelled while still queued ──that call is dropped before anything is bought──▶ this ask goes ahead
   │   in flight, cancelled while PAYING_TURN ──the turn is NOT aborted; this ask is refused (running_elsewhere)
   │   ended UNKNOWN ──────▶ returns that request's status (not re-sent)
   │   ANSWERED ───────────▶ returns the stored answer (free)
   │   ended FAILED and that attempt had already bought a channel, under 60 s ago ──▶ REFUSED: retry soon
   │     (a retry can buy another channel: one question bought three on 24 Nov; nothing is bought now)
   │   ended FAILED but bought nothing (or 60 s have passed) ──▶ a new attempt goes ahead
   ▼
 QUEUED, logged "queued" (one at a time in this process; ≤ 8 waiting) ──queue full───────────────▶ REFUSED: busy
   │  cancelled by the client while queued ──▶ dropped, nothing bought
   │  its process dies while it is still queued ──next start──▶ REFUSED: it was never sent
   ▼
 PREFLIGHT, logged "running" (only when no batch is open, or the open one cannot take it: other model, past its deadline,
   or ending after an unknown turn → settle it first)
   │ chain session active, ComputeChannel only; cap left ≥ 0.5 FLOP (below the cheapest channel measured,
   │ 0.59 FLOP for 600 s); fee money ≥ 0.05 FLOP; today's local limit left; an allowlisted miner for the
   │ model answers a fresh info proof "ready", for that model (a proof naming another name or registry hash: not ready)
   │  (the exact amount is checked against the limit's remaining cap, per-payment and daily terms in the
   │   guarded journal, from a fresh session read just before each purchase: nothing above them is broadcast;
   │   a daily term whose day has ended counts as a fresh day — the chain clears the day's spend only when the
   │   session next pays, so an ended epoch still stores yesterday's number)
   │ any check fails, or a chain read for these checks fails ──────────────────────────────────▶ REFUSED: nothing bought (+ why, + what to do)
   ▼
 OPENING_BATCH: LongSession.open (miner and model at finality; takes the payer lock; reconciles; buys nothing)
   │ lock busy ──retry every 5 s, ≤ 2 min, progress──▶ still busy ─────────────────────────────▶ REFUSED: busy, not charged
   │ any other error (open() never buys) ─────────────────────────────────────────────────────▶ REFUSED: nothing bought
   ▼
 PAYING_TURN: session.turn(envelope, { requestId }) — may buy a channel or top up, through the guarded journal
   │ answer verified ──────────────────────────────────────────────────────────────────────────▶ ANSWERED (answer, paid, channel)
   │ error, but the journal records this request as done ──SDK replay──────────────────────────▶ ANSWERED
   │ any error while the turn never started (the guarded journal saw no beginRequest for this request:
   │   only a buy or top-up signs, and both run before the turn) AND no spend this request reserved is
   │   unresolved: nothing was sent for this answer, whatever the error says
   │     stale finalized head ──wait 10 s, 20 s, 40 s, same request id──▶ PAYING_TURN; still stale ─▶ FAILED: not charged
   │     the miner's price for one worst-case turn above the per-channel ceiling ("one worst-case turn … exceeds
   │       maxChannelPlanck") ──▶ FAILED: price_ceiling, its own words (try later; not "a shorter question")
   │     anything else ──────────────────────────────────────────────────────────────────────────▶ FAILED: not charged
   │   (if this request bought a channel that served nothing: its escrow serves later questions or comes back after its window;
   │    if that channel cannot serve, only the refund is said, and this batch ends: the next question
   │    settles it first, never a per_batch refusal in a batch with nothing to serve)
   │ a turn that would buy a SECOND channel in this batch
   │   ──guarded journal / beforeSpend──▶ FAILED: per_batch, nothing signed; this batch ends and the next
   │   question settles it first
   │ the turn started, then the miner refused before serving, or its receipt was refused (the SDK's
   │   receipt checks) ──────────────────────────────────────────────────────────────────────────▶ FAILED: this answer not charged
   │ anything else (timeout, connection lost mid-turn, a miner's own text in the error, a spend
   │   whose outcome is unknown) ──never re-sent──────────────────────────────────────────────▶ UNKNOWN (request id; flop_result later)
   │   this batch cannot serve again: it is marked ending, the next question settles it first → refund later
   │ client cancels before anything is bought for this question (while queued, while the old batch settles, during
   │   PREFLIGHT, or during a stale-head wait) ──────────────────────────────────────────────────▶ REFUSED: cancelled, nothing bought
   │ client cancels while PAYING_TURN: the turn is NOT aborted (money is committed); it finishes and is stored for flop_result
   ▼
 every ending above is written to requests.jsonl before the tool returns; exactly one ending per call
```

### The batch (one per process)

```
 START ──load key + config; connect (genesis check); check the session──▶ HOUSEKEEPING ──▶ IDLE
 IDLE ──a question passes PREFLIGHT──▶ OPENING_BATCH ──ok──▶ BATCH_OPEN ──(each question: PAYING_TURN)──▶ BATCH_OPEN
 BATCH_OPEN ── 60 s with no question (the timer re-arms when a question came meanwhile)
             | 330 s since its channel's purchase was signed (MAX_BATCH_SECONDS: the miner needs ~450 s of the 900 s window)
             | flop_settle | the next question after a turn ended UNKNOWN | another model asked | shutdown ──▶ SETTLING
 SETTLING: LongSession.close() — cooperative close, wait for Closed at finality (≤ 10 min), reconcile, release the lock
   ──done──▶ IDLE   (questions that arrived meanwhile are served next; flop_settle joins any settle in progress)
 BATCH_OPEN without a channel (its first turn was refused before buying) ──60 s idle──▶ close (nothing to settle) ──▶ IDLE
 IDLE ──every 60 s; every 30 s while payments are frozen──▶ HOUSEKEEPING (requests of a dead process: queued → REFUSED,
   running → UNKNOWN; then if the lock is free: reconcile, copy journal answers into the log, refund expired orphans;
   lock busy: skip those) ──▶ IDLE
 any ──stdin closed / SIGTERM / SIGINT──▶ STOPPING: BATCH_OPEN with answers → start its close (the claim goes to the miner) → exit within 3 s
   (the official MCP client sends SIGTERM 2 s and SIGKILL 4 s after closing stdin; flop_settle, or the idle settle, is the reliable path)
```

### `flop-mcp claim` (testnet: the connector claims its own FLOP, keeps its fee money, sends the rest to the owner)

(tryflop's own wallet, `own`: the same diagram, devnet's anonymous lane too — an address, nothing signed, SDK
`fundFromFaucetDetailed`, `/limits` not read — and it ENDS after WAIT_FOR_GRANT: no FORWARD, ever.)
Only on a network whose faucet grants a claim signed by the receiving key (`quickGrant.signed`: testnet's agent lane,
10 FLOP per key per rolling 24 h, and in practice one grant per client IP per 24 h); elsewhere (devnet) the owner's
wallet claims for itself and `claim` refuses (exit 2). Its record is `<network folder>/claim.json` (0600), written
atomically and flushed to disk BEFORE each request it describes. Never a second claim inside the faucet's 24 h, never
a second transfer while the last one's outcome is open, and nothing is ever re-sent.

```
 START ──no key or no config.json──▶ STOPPED: "run init first" (exit 1)
   ▼
 CONNECT (genesis check; the SDK's runtime guard) ──fails──▶ STOPPED: nothing sent (exit 1)
   ▼
 SETTLE_LAST_FORWARD (only when claim.json holds a transfer still "prepared" or "unknown"):
   │ wait (≤ 5 min, reads every 10 s) until the finalized head is past its era, then read every block of the era
   │   its hash is in a block with ExtrinsicSuccess ──▶ landed (recorded)
   │   in a block with ExtrinsicFailed ─────────────▶ failed (recorded)
   │   in no block ─────────────────────────────────▶ not_landed (recorded)
   │ the era has not passed within the wait, or the chain cannot be read ──▶ STOPPED: "still being confirmed;
   │   run claim again in a few minutes", nothing new sent (exit 1)
   ▼
 CLAIM_DECISION (the last claim in claim.json):
   │ granted under 24 h ago ─────────────────────────────────────────────────────────────▶ FORWARD_DECISION
   │ unknown, or "sending" (a run stopped after recording it), under 24 h ago ────────────▶ WAIT_FOR_GRANT
   │ refused, with Flop's retry time still ahead ──▶ Flop's reason and when to try again; nothing sent ──▶ FORWARD_DECISION
   │   (exit 1 at the end)
   │ none; 24 h old or more; refused with no retry time ahead; unavailable (it never left) ──▶ CLAIMING
   ▼
 CLAIMING: the faucet's /limits must say "open", name the agent claim path, and have room for one grant above its
   balance floor and in its daily cap (Flop's own step before signing, flop.network/llms.txt; a faucet AT its floor
   still says "open" and answers every claim 503 low_balance, which would read as unknown and hold claims for a day)
   │ not open, or unreadable ──▶ nothing sent, nothing recorded ──▶ FORWARD_DECISION (exit 1 at the end)
   read the key's free balance at the finalized head ("before"; unreadable ──▶ STOPPED, nothing sent, exit 1);
   record {sending, nonce, before}; SDK claimTestnetAgentFunds ONCE (it checks that the faucet's /chain is testnet's
   genesis, then the connector's key signs "flop-faucet-agent/v1|<genesis>|<its address>|<nonce>" wrapped in <Bytes>)
   │ refused by the SDK before posting (the /chain check, the signature) ──▶ unavailable (recorded): nothing sent
   │   ──▶ FORWARD_DECISION (exit 1 at the end)
   │ HTTP 503 `faucet_busy` ("more grants queued than it can send; nothing was reserved. Retry later", 27 Nov 2026)
   │   ──▶ refused (recorded) with retryAt = sent + 30 min: the faucet says no grant exists (and its per-wallet 24 h cap
   │   would refuse a second one); an old "unknown" record with that reason is read the same way. Any OTHER 5xx (e.g.
   │   `grant_pending`, which did land on 26 Nov) stays unknown below.
   │ HTTP 4xx (Flop's refusal: ip_cooldown, a grant in the last 24 h, rollover_requires_spend…) ──▶ refused (recorded,
   │   with its reason code and Retry-After; a Retry-After over 7 days is not kept, so the next run may claim): why,
   │   and when to try again ──▶ FORWARD_DECISION (exit 1 at the end)
   │ anything else (accepted, a 5xx such as "grant queued", no answer) ──▶ unknown (recorded) ──▶ WAIT_FOR_GRANT
   ▼
 WAIT_FOR_GRANT: the key's free balance at the finalized head every 10 s, ≤ 20 min (Flop: a grant is spendable once it
   is in a finalized block; a failed read never ends the wait early)
   │ risen ≥ 1 FLOP above "before" ──▶ granted (recorded) ──▶ FORWARD_DECISION
   │ not risen ──▶ STOPPED: "not arrived yet; the claim is never sent again; run claim later to check" (exit 1). No
   │   transfer while a claim may still land: moving the key's FLOP now would hide the grant's rise above "before".
   ▼
 (after a refusal the transfer is still offered: FLOP an earlier grant left on the key must never be stranded by
  a faucet that refuses the next claim, e.g. "rollover requires spend")
 FORWARD_DECISION: amount = finalized free balance − 0.5 FLOP (kept for network fees) − this transfer's fee (the node's estimate)
   │ under 0.02 FLOP ──▶ DONE: nothing to send; the next step (exit 0)
   │ no --yes: on a terminal "Send <amount> FLOP to your wallet <owner>? [y/N]"; anything but y/yes, or no
   │   terminal ──▶ DECLINED: nothing sent; how to send it later, and that the wallet needs it before a spending
   │   limit; no "spending limit" next step, since the wallet is still empty (exit 0)
   ▼
 FORWARDING: take the payer lock (no Claude session signs with this key meanwhile; busy ──▶ STOPPED, nothing sent,
   exit 1), read the balance again: amount = min(the agreed amount, what is there now; under 0.02 FLOP ──▶ DONE, nothing
   sent), prepare balances.transferKeepAlive(owner, amount) signed on a 64-block era; record {prepared, txHash,
   eraBirth, eraPeriod, amount, to}; send ONCE; release the lock on every path
   │ its own events include ExtrinsicSuccess ──▶ landed (recorded) ──▶ DONE: next step, give this connector a spending
   │   limit (exit 0)
   │ failed for sure (included and failed at finality; the pool refused it because the key cannot pay the fee)
   │   ──▶ failed (recorded) (exit 1). Any other refusal ("outdated", 1012) stays unknown: it can mean it landed.
   │ anything else ──▶ unknown (recorded) ──▶ SETTLE_LAST_FORWARD's rules ──▶ landed (exit 0) | failed | not_landed |
   │   still open (exit 1)
   ▼
 a failed or not_landed transfer moved nothing: the next run offers a new one, computed from the balance at that time
```

## `tryflop`: the agent's own wallet (27 Nov 2026)

The same package, a second route. `flop-mcp` keeps the route above (the owner's wallet grants a capped session key);
`tryflop` gives the agent ONE wallet of its own on the computer: it claims Flop's faucet grant itself, pays miners as the
channel's `agent` (SDK `FlopChainSubmitter`, the wallet signs: no session, no transfer between wallets ever) and refills
itself every day. Its data: `<data root>/<network>/wallet/` (`wallet.json` 0600 holds the 12 words; `settings.json`,
`claim.json`, `daily.json`, the SDK journal, ledger, request log). The human's folder: `~/TryFlop/` (`status.md`,
`answers/`). Code the scheduler runs is a copy outside every folder the sandbox may write (`~/.tryflop/app/<version>-<fingerprint>/`).

### Asking as the wallet itself (differences from "One `ask_flop` call")

```
 PREFLIGHT: no session to check. The wallet's free balance (a fresh read of the node's best block) ≥ 0.5 FLOP + the fee reserve
   (0.05 FLOP), else REFUSED: nothing bought (+ "waiting for FLOP")
 beforeSpend(kind), right before the SDK journals and signs a purchase (every one):
   │ kind open, and this run already bought its "max channels per run" ──▶ refused (per_run): nothing signed
   │ kind open, and this batch already bought one ──▶ refused (per_batch): nothing signed
   │ a fresh read of the wallet's free balance ──▶ the guard's limits for THIS purchase:
   │   capLeft = free − fee reserve; perTx = 2 FLOP (DIRECT.maxChannelPlanck); dayLeft = the day's cap − ledger(24 h)
   │ unreadable ──▶ refused: nothing signed (fail closed)
 The SDK's own lifetime budget is set per batch to (journal debited at open) + what the run may still spend, so the
 SDK itself refuses an escrow above the run's cap before beforeSpend; the guarded journal checks the exact amount.
 Refunds (timeout) are signed by the wallet; everything else follows "One `ask_flop` call".
```

Mode caps (replacing 5 FLOP/day and 20 FLOP lifetime on this route): a day's ledger total ≤ the faucet grant (10 FLOP)
for runs and Claude's asks together; a daily run in NOT STARTED buys ≤ 1 channel, in ON ≤ 8 channels and ≤ the grant.

### `tryflop daily` (what the scheduler starts; the outer process holds no third-party code)

```
 OUTER (plain node; notifications and the human's files) ──spawns──▶ INNER `daily-run` (sandboxed on macOS)
 INNER:
 START ──no wallet──▶ STOPPED "run tryflop setup" (exit 1)
   ▼
 LOCK daily.lock (O_EXCL, pid + time) ──held by a live process──▶ SKIPPED (exit 0)   (dead pid or > 3 h old: taken over)
   ▼
 DUE? no full pass (today's run completed, or the day's time has not come) and no --force ──▶ SKIPPED (exit 0), UNLESS
   the faucet's next possible claim (nextClaimAt: 24 h after the last grant, or its retry time) is at most 30 min away:
   then a CLAIM-ONLY pass (the claim below, nothing bought), any day
   ▼
 CONNECT (genesis check) ──fails──▶ FAILED_RUN (counted; the next trigger tries again)
   ▼
 RECONCILE (the payer's housekeeping: journal from finalized state, journal answers into the log, refunds of
   orphaned channels past their window); an unresolved spend ──▶ FROZEN: no purchase this run (claim still allowed)
   ▼
 SCORING: https://tryflop.com/status.json (≤ 10 s, every field checked) and our own finalized head
   │ scoring "on" or "announced", an activationBlock, and our finalized head ≥ it ──▶ ON
   │ anything else (not-started, announced but not reached, unreadable, malformed) ──▶ NOT_STARTED
   │ ON for the first time ──▶ moment "scoring started" (info)
   ▼
 CLAIM (the claim diagram's CLAIM_DECISION / CLAIMING / WAIT_FOR_GRANT; no FORWARD on this route: the wallet is the owner)
   │ `daily --no-claim` (the FLOP came from elsewhere) ──▶ not asked at all; the saved next-claim time is kept
   │ the answer says the next claim is possible within 30 min (yesterday's grant was stamped seconds after its trigger;
   │   a busy faucet's retry time) ──▶ wait for it ONCE, then the claim step again (claimWithWait)
   │ refused ip_cooldown / ip_* ──▶ moment "faucet limit for your connection used up (retrying tomorrow)"
   │ refused `agent_spend_missing` (Flop's code: "the next grant needs a finalized spend of the last one") or a reason
   │   naming a rollover ──▶ rollover.needed = true (this run spends like ON; the text says it earns nothing yet)
   │ granted / unknown-arrived / refused other / held ──▶ go on
   ▼
 SPEND (skipped when FROZEN or the balance < 0.5 FLOP + reserve):
   │ NOT_STARTED and no rollover need: ≤ 1 channel, 1 short question, the listed miners in order (src/miners.js: evidence first)
   │ ON, or rollover.needed: ≤ 8 channels × 4 questions (all different: 7 angles × 5 focuses), until the run's budget
   │   min(balance − reserve, the grant) buys no more
   │ the day's questions continue after those an earlier run sent today (daily.json askedCount, saved BEFORE each question
   │   goes out): none is sent twice, even by a run stopped mid-way
   │ each question: answered ──▶ saved to ~/TryFlop/answers/<day>.md (devnet: answers-devnet/, status-devnet.md)
   │   failed with nothing bought for it (refused before a purchase: miner not ready, price above the ceiling) ──▶ next miner
   │   this miner's deposit is more than the run's budget or the wallet holds, and nothing was bought this run ──▶ next
   │     miner (a cheaper one may fit); after a purchase such a refusal stops the run as before
   │   unknown, or failed after a purchase ──▶ stop spending this run (never re-sent; the chain decides)
   ▼
 SETTLE the batch (cooperative close, ≤ 10 min) ──▶ RECORD daily.json + ~/TryFlop/status.md (atomic) ──▶ UNLOCK
   │ the day is DONE (the later triggers skip it) unless: an answer's outcome is unknown, nothing was answered, or ON was
   │   stopped by a cap while this run's own budget could still pay one more channel (the largest this run paid): then
   │   the rolling 24 h limit, shared with Claude's asks, was what stopped it ──▶ PARTIAL (the +6 h / +12 h triggers
   │   try again). A run stopped by its own budget is done: the next one would buy nothing (review of 6be8437)
   ▼
 prints ONE JSON line for the outer process: { result, reason, line, moments: [{ kind, week? }] } (the inner decides
   which moments are new, in moments.json: each once; the weekly line at most every 7 days)
 OUTER: shows its OWN words for each known kind (never the child's text), the weekly line rebuilt from checked numbers;
   nothing else, ever. No report at all (the run could not start) is counted in ~/.tryflop/logs; on the third such day
   the "needs you" notice
```

### `tryflop setup` (outer, plain node; the wallet part runs sandboxed)

```
 data folders (setup, daily, uninstall): none set (the person's own install, the default folders), or ALL FOUR set
   as absolute paths <dir>/home, <dir>/payers, <dir>/TryFlop and <dir>/app (FLOP_MCP_HOME, _PAYERS, _HUMAN_DIR,
   _APP_ROOT), where <dir> is a folder of their own directly inside the home folder or the system's temp folder, not one
   of this computer's own Try Flop folders, neither <dir> nor any of the four (nor <dir>/bin, <dir>/logs) a link, <dir>
   and all of them that exist owned by this user and writable by nobody else (group write only for a private group
   numbered like the user, Linux's umask-002 layout; never on a Mac, whose staff group is everyone's), and in the temp
   folder <dir> must already exist and the temp folder be sticky or private (Linux's /tmp is shared, so nobody else may
   create or swap it first); the code copy's folder is made 0700; and Node not inside
   one of the first three (compared through links, without case and in one Unicode form on a Mac or Windows disk)
   ──▶ else STOPPED (exit 2). An allow rule: the sandbox can then write only three sibling folders two levels below the
   home or temp folder, which hold nothing that runs outside it (not the code copy, launcher or logs, not Node, not a
   scheduler's folder, not another install's code)
 Node < 22.15 ──▶ STOPPED: the exact fix (exit 1)
 macOS, Node from Homebrew or MacPorts ──▶ STOPPED: one line that installs Node 22 with nvm (no admin rights) and re-runs setup (exit 1)
 Windows / Linux ──▶ the notice, once: "runs without an OS sandbox: Flop's code runs with your user's permissions"
   ▼
 COPY this package (and only its dependency closure) to ~/.tryflop/app/<version>-<fingerprint>/ (fingerprint: the
   package's manifest, npm-shrinkwrap.json, bin/, src/ and e2e/; a build with other content gets a NEW folder, an existing one is
   never rewritten: a daily run may be using it; skipped when run from a checkout)
   ▼
 WALLET (sandboxed child `wallet-init`): one exists ──▶ kept (its address shown); none ──▶ 12 new words, wallet.json 0600,
   never printed; the human sees "run `tryflop backup` yourself, in your own terminal"
   ▼
 SETTINGS: topic (--topic or a default), a random daily minute (kept once chosen)
   ▼
 CLAUDE CODE on PATH and `claude mcp get tryflop` fails ──▶ `claude mcp add --scope user tryflop [-e FLOP_MCP_…] -- <node> <app> serve`
   (the name BEFORE -e: -e takes several values and would swallow it)
   ▼
 DAILY: --daily on (the human said yes) ──▶ install the scheduler, start the first run now (in the background)
        --daily off ──▶ remove any job installed earlier; daily=off
        neither, settings say on and the job is on (launchd: its plist, or launchd holds it; systemd: its .timer, or
          the manager runs it, and not disabled; Windows: Task Scheduler holds it, not disabled; cron: its live line)
          ──▶ re-point it at this copy, say so (and how to stop it)
        neither, settings say on but the job is gone (removed by hand, or an uninstall that could not save its
          settings) or switched off by hand (a disabled timer or task, or a running timer whose file was deleted)
          ──▶ what is left of it removed, daily=off, and
          ask again, as below: never quietly re-installed or re-enabled (only --daily on does that)
        neither, settings say on and the scheduler cannot say (no answer, a timeout, is-enabled or /Query /XML failing,
          a Mac with no desktop login to ask launchd) ──▶ nothing changed, say so (a crontab refusing this user, or no
          crontab program, is no job)
        neither, nothing on ──▶ print the question for the human and the one command for "yes"; nothing installed
```

### `tryflop backup` / `tryflop restore` (the words never pass through an agent)

```
 stdin and stdout are a terminal, and no agent marker is set (CLAUDECODE, CODEX_*, CURSOR_AGENT, …) — an agent driving a
 real terminal cannot be told apart: agent.md forbids it, and the person is told to use a window no AI tool is attached to
   │ no ──▶ REFUSED (exit 2): "only in your own terminal window, typed by you"; nothing read
   ▼
 backup: the human types "show" ──▶ the words on the terminal's alternate screen ──Enter──▶ screen cleared; backup marked seen
 restore: no wallet here (a wallet already here ──▶ REFUSED: never replaced) ──▶ the words typed with echo off ──▶
   valid 12 words ──▶ wallet.json written once (0600) ──▶ its address shown
```

### The scheduler (`tryflop daily --install` from setup; `tryflop uninstall`)

```
 macOS: ~/Library/LaunchAgents/com.tryflop.daily[.<id>].plist, StartCalendarInterval at the chosen minute
        (launchd runs a missed time after wake) and RunAtLoad (a power-off is caught up at login: the run skips a day
        already done), `launchctl bootstrap gui/<uid>`; uninstall: bootout + delete
 Windows: a Task Scheduler XML task "TryFlop\Daily[ <id>]" (StartWhenAvailable: a missed time runs at the next chance),
        from its own file ~/.tryflop/logs/tryflop-task[-<id>].xml, `schtasks /Create /XML … /F`; uninstall:
        `schtasks /Delete /F`; whether it exists: `schtasks /Query` (the file is only setup's copy)
 Linux: systemd --user tryflop-daily[-<id>].service + .timer (Persistent=true: a missed time runs after boot or wake),
        only with lingering on (`loginctl show-user -p Linger`: without it a user timer stops at logout);
        no systemd --user, or no lingering and cron is there ──▶ a crontab line every hour at the chosen minute (the run
        itself skips a day already done; the line names the desktop session's bus, /run/user/<uid>/bus, so notify-send
        reaches it where a systemd session runs one)
        every `systemctl --user` gets XDG_RUNTIME_DIR (/run/user/<uid>): over SSH or su it is often missing, and
        systemctl then cannot reach the user's manager at all
        no lingering and no cron ──▶ the user timer, and setup tells the human `loginctl enable-linger` (else it
        stops at logout)
 <id>: the network (testnet has none) and, for a data root other than the default (tests, proofs), its hash: devnet's or
   a proof's job never replaces the person's own testnet job
 setup --daily off: removes this network's job (an earlier yes is withdrawn) and records daily=off; plain setup with a job
   installed reports it instead of asking again
 removal (--daily off, uninstall) tries every scheduler that could hold the job and REPORTS what it could not remove:
   a stop that answers otherwise than "stopped" or "not loaded" ──▶ the scheduler is asked (`launchctl print`,
   `schtasks /Query`), WITH OR WITHOUT the job's file (a failed install deletes its new file while an older job may
   still be loaded), and systemd too (`systemctl --user stop`, then `disable`, then `is-active`: stop reaches a loaded
   timer whose file was deleted by hand): still there, or no answer (a timeout; launchd's own "not found" only counts
   where `launchctl print gui/<uid>` itself works) ──▶ reported (systemd: an unknown answer only while its .timer is here). launchd's plist and the Windows task file go anyway
   (a kept plist would load the job again at every login), and the next removal asks again; systemd's unit files are
   KEPT when is-active cannot answer either (no bus), so the next removal sees them, unless this user has no systemd
   manager at all (neither the given runtime folder nor /run/user/<uid> holds systemd/: WSL, a container), where
   nothing can be loaded and deleting the files is the removal. A lone .service (no .timer) is no job: it is deleted
 a `crontab -l` that does not answer (a timeout) is reported, never "removed"
 Linux install: the other kind (timer or cron line) is removed first; one that cannot be removed stops the install
   (never two jobs)
 plain setup with daily=on: the job counts as on this computer when the scheduler holds it (`print`, `/Query`), its
   file is here (launchd, systemd) or its live crontab line is (the marker ENDS the line: testnet's is the start of
   devnet's; a line commented out is no job). Re-pointing never happens while a daily run holds its lock, whichever
   way the job was found; "unchanged" needs the same files, the scheduler NOT saying it lacks the job (`print`,
   `/Query`, `is-active`; "can't tell" leaves an identical job alone) and the job not switched off (systemd
   `is-enabled` prints "disabled"; a Windows task's XML has <Enabled>false</Enabled> under <Settings>): one disabled or
   deleted by hand is installed again
 setup run again (a newer version) with the job on ──▶ the job and Claude's tool are re-pointed at this copy (no extra
   run) — only when the job's file changed, and never while a daily run holds its lock (on a Mac that would stop it)
 Claude's tool is named "tryflop" for the person's own testnet install; a network or a non-default data folder adds a
   suffix, so a test or proof never replaces the person's own tool
 uninstall: the scheduler, the Claude Code registration, the copied app (kept while the other network still runs from
   it: its daily job on, or its Claude tool added; only Try Flop's own entries, then each folder if it is empty); NEVER
   the wallet (it says where it is). Settings that say daily=on are
   saved off (only then); a save the sandboxed child refuses (it cannot start: Homebrew's Node) is reported, exit 1,
   and every other step still runs
 a data folder other than the default travels with the launcher and Claude's tool (FLOP_MCP_* variables); the outer
   process never writes into the data folder (the sandbox can change it): settings go through the sandboxed child
   `settings-set`
```

## Flop's real failure modes, and what the connector does (13–23 Nov)

| Failure | Connector |
|---|---|
| Miner down (HTTP 530) or `ready: false` | PREFLIGHT refuses, nothing bought; `flop_status` names each allowlisted miner's last check |
| Finality stalls (SDK refuses to sign when the finalized head is > 16 s old, ~1 sample in 5 on devnet) | wait 10/20/40 s and retry the same request (nothing was signed), then refuse |
| RPC address fronts nodes ~25 s apart | one connection per process; anything cross-checked (tests, verify) reads at finalized blocks and polls |
| A miner's text inside SDK errors (`<url> → <status> …`, `FenceBreachError`) | never trusted or shown raw; unknown (never re-sent) unless the guard proves the turn never started |
| The journal's "closed" also means "never opened" | "settled" only from the chain plus this connector's answers |
| A refunded channel still counts against the cap | `flop_status` says "committed", not "paid to miners" |
| A fresh channel's first turn failed once with two 401s (unconfirmed) | the turn is unknown, the channel is refunded after its window; logged for diagnosis |
| Claude Code cancels, times out or exits mid-call | the turn finishes in the background (or is reconciled next start); `flop_result` returns it |

