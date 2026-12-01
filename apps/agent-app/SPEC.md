# Agent app: state machine

This diagram is the source of truth for `src/machine.js`: code that disagrees with it is wrong. To change how the app behaves, change the diagram first, then the code and its tests (`test/machine.test.js`, `test/machine-direct.test.js`).

Since v1.1 (23 Nov 2026) the user's own wallet pays AI miners through a capped session key; Flop's gateway is no longer used. The dated notes in the diagram say when each rule was added.

```
 (the home page's "Start for free" opens /app#start: a page load in LANDING with no wallet takes "Start" at once)
 LANDING ──"Start"──▶ CREATE_WALLET ──key made in browser, passphrase set──▶ BACKUP
    │  ◀──"Back" (saved, nothing wiped)──────────────┘                           │ downloads the encrypted backup file
    │ "I have a backup"        BACKUP ──"Start again"──▶ CREATE_WALLET (drops the │ AND types back 3 check words (both required;
    ▼                          never-funded wallet, wipes nothing)               ▼ a reload here starts over: the phrase is never saved)
 RESTORE_WALLET ──backup file + passphrase OK, or 12 words OK───────▶ VERIFY_HUMAN  (the hub for getting FLOP)
    │  ▲   └──"Back"──▶ LANDING                                        │ │ │ │
    └──┘ wrong passphrase / bad file / bad words: stay, show the error │ │ │ └─"Use my FLOP" (balance ≥ 1 FLOP)──▶ FUNDED
                                                                       │ │ │
     "Back" / "Get more FLOP" from FAUCET_REFUSED, FAUCET_UNAVAILABLE, │ │ └─"I've claimed it" after the link out to Flop's faucet page
     FAUCET_UNCONFIRMED, DONE_THIS_WEEK, and FUNDED on a network ──────┘ │   (verified grant: Flop verifies with Self / BrightID / a
     with no miner to pay (testnet, 26 Nov 2026)                         │   human wallet and pays there; we never see documents;
                                                                         │   only where Flop's faucet offers one: devnet, not testnet),
                                                                         │   or "I've sent it" after the faucet-page route (below)
                                                                         │   ──▶ WAIT_FOR_BALANCE
                                                                         │
                                       "Quick grant" (no verification); allowed only when now ≥ next claim time,
                                       no faucet request is in flight, AND the network's faucet answers this page
                                       (config.js `quickGrant.browserClaim`). On a network whose faucet takes a
                                       SIGNED claim (testnet's agent lane: 10 FLOP per wallet per 24 h) the
                                       screen asks for the passphrase and unlocks the wallet key first.
                                       Where `browserClaim` is false (testnet since 26 Nov 2026: its faucet answers
                                       a browser's CORS preflight with 404, so a claim from this page never reaches
                                       it) the machine ignores QUICK_GRANT and RETRY and nothing is sent; the screen
                                       shows the faucet-page route instead: make a wallet in a browser extension,
                                       claim on Flop's own page with it, send that FLOP to this wallet's address,
                                       then "I've sent it" ──▶ WAIT_FOR_BALANCE (the "I've claimed it" edge: the
                                       balance decides). FAUCET_* screens a saved earlier claim left offer "Back".
                                       Targets: "I've claimed it" (in-app claim networks) = last read + 1 FLOP, as
                                       ever. "I've sent it" = 1 FLOP above the balance before this trip, read when
                                       the faucet link was opened here (FAUCET_PAGE_OPENED, only on this route; not
                                       raised within the trip; the trip ends when FLOP is seen arriving, on "Use my
                                       FLOP", or 24 h on), or the last read if lower; with no trip seen, any usable
                                       FLOP (1) counts — the last read may already hold it, so no rise is guessed
                                                                         ▼
                                       CLAIM_FAUCET (sent ONCE; the attempt is saved first): devnet SDK
                                       fundFromFaucetDetailed (POST /fund, nothing signed); testnet SDK
                                       claimTestnetAgentFunds (the wallet key signs the claim text, wrapped as
                                       <Bytes>…</Bytes>). The wallet key is locked again as soon as the faucet
                                       answers, whatever the answer, also when saving that answer fails
                  ┌───── refused ──────────────┤
                  ▼                            ├── unavailable (NO request was sent: the faucet/RPC identity check
           FAUCET_REFUSED                      │      failed, or on testnet the wallet key was locked or is not this
           (reason + next claim time)          │      wallet's, or the SDK refused before posting)
                                               │      ──▶ FAUCET_UNAVAILABLE ──"Retry" (testnet: passphrase again;
                                               │          only where `browserClaim`)──▶ CLAIM_FAUCET
                                               └── unknown (includes "accepted": the faucet cannot prove a grant)
                                                      ▼
                      WAIT_FOR_BALANCE (SDK waitForAvailableBalance, 90 s; target = balance before + 1 FLOP)
                            │ target reached                    │ not yet
                            ▼                                   ▼
                          FUNDED                        FAUCET_UNCONFIRMED ──"Check again"──▶ WAIT_FOR_BALANCE
                            │                           (a lost answer may still be a grant: the quick grant stays
                            │ "Set up spending"          off until the next claim time)
                            │ (only where a miner can be paid: on a network that lists none the machine
                            │  ignores it, and FUNDED shows the balance and "Back" to VERIFY_HUMAN, and
                            │  nothing else)
                            │ FUNDED is skipped (27 Nov), straight to GRANT_SESSION, when it would only say
                            │  "set up spending": a miner can be paid, no active limit, and the balance covers
                            │  one batch's most + the fee money + the FLOP kept back (the same from
                            │  VERIFY_HUMAN's "Use my FLOP")
                            ▼
              GRANT_SESSION (the balance is read again on every entry): the user unlocks the wallet once and signs
                1. the on-chain session (SDK createCalibratedSession): one batch's most (2 FLOP) ≤ cap ≤ balance − 1 FLOP − fee money,
                   per-tx limit, daily cap, 7 days, ComputeChannel calls only. The session key is saved BEFORE
                   sending and reused on every retry until the chain shows it active, so a retry never makes a
                   second session; a retry with a saved key asks the chain first (and again if the chain says it
                   already exists): found and active → adopted with the CHAIN's limits; found but ended → retired,
                   fresh key next time. The session counts as made only once the chain shows it active, else
                   unknown.
                2. fee money for the session key: one transfer owner → session key (FEE_FLOAT), mortal (64 blocks),
                   its hash and era saved BEFORE sending, done only when its own events include
                   system.ExtrinsicSuccess (else unknown); skipped when the key already holds ≥ FEE_MIN; from the
                   moment it is being prepared until the chain settles it, it counts as in flight (no Revoke: two
                   owner transactions signed at once would share a nonce)
                │ both done            │ failed: show the reason, stay
                │                      │ unknown: the session is looked up on-chain (getSession); the fee transfer
                │                      │   is done when the key holds ≥ FEE_MIN, and may be signed again only once
                │                      │   the finalized head is past its era with no money arrived
                ▼
   ┌────────▶ READY ◀───────────────────────────────────────────────┐
   │            │ "Use my FLOP" (≥ 1 queued task; not while a        │
   │            │  payment is settling or unresolved or a revoke is  │
   │            │  in flight; the "no miner" count starts over);     │
   │            │  "Ask" with nothing queued = add the task AND "Use │
   │            │  my FLOP" in one step (27 Nov); if that is refused │
   │            │  the task stays queued, as "Add to the list" did   │
   │            ▼                                                    │
   │         OPENING: the first allowlisted miner, in list order and │
   │            not passed over in this round (below: NEXT MINER),   │
   │            whose signed info proof says ready for the model     │
   │            (name and registry hash) the allowlist names for it  │
   │            (another model sets another price: passed over,      │
   │            nothing bought); LongSession.open checks it at       │
   │            finality and reconciles the spend journal; "Stop"    │
   │            here ends the batch before any purchase              │
   │            │ ok                                                 │
   │            ▼                                                    │
   │         SPENDING ──task answered──▶ next task                   │
   │            │  ▲ queue empty (no "Stop", under 330 s and 64      │
   │            │  │ answers): HOLD the channel open until 330 s     │
   │            │  │ after the batch opened; a task added while      │
   │            │  └─held runs at once in the same channel (26 Nov)  │
   │            │    (added once the hold's time is up, its timer    │
   │            │    late: settles, the task waits for a tap)        │
   │            │ "Stop"/"Finish now" (after the running turn; at    │
   │            │ once while held), the hold's end, the batch has    │
   │            │ run 330 s (the miner settles ~380 s after the      │
   │            │ close, inside the 900 s window) or answered 64     │
   │            │ tasks (the channel's turn limit), or an error below│
   │            ▼                                                    │
   │         SETTLING: LongSession.close() hands the co-signed claim │
   │            to the miner and waits (≤ 10 min) for the channel    │
   │            to close at finality; "Stop" here means no next batch│
   │            opens by itself; the balance is read again after ────┘
   │            ("settled: <channel>", listing only channels this batch answered in, never a channel
   │            the journal closed as "never opened", or "not settled: your escrow comes back after <time>",
   │            said only for a channel THIS batch, or an earlier batch of the same automatic run, left
   │            unsettled and still unsettled, never for an older one still awaiting its refund: the run keeps
   │            the list of its own unsettled channels (a channel the miner settles late, or that is refunded or
   │            found closed, leaves the list — the journal check on every page load counts too, whatever state
   │            the app rests in; a new tap starts an empty one) and, while the list is not empty,
   │            says it again wherever the run ends: "Stop" or an emptied queue during a miner wait, a
   │            follow-on open that finds no miner, CHAIN_PENDING or PAUSED returning to READY, and the tap limit
   │            below (where it takes the place of "tap again": a later tap clears the list, so this is the last
   │            chance to say it);
   │            a batch that ended on the 330 s or 64-task limit with tasks still queued goes on to the next batch
   │            (OPENING, or the MINER_UNAVAILABLE waits below, counted per tap); each counts toward the tap
   │            limit (merge review, 24 Nov).
   │            A tap opens at most 6 batches, so at most 6 channels, counting every follow-up batch and every retry
   │            after a wait; then READY with the rest still queued and the notice "tap again" (review, 24 Nov)
   │            One channel per batch: a second channel purchase inside a batch is refused before signing, and the
   │            batch ends into the MINER_UNAVAILABLE waits below, counted per tap (security audit, 24 Nov)
   │
   │  errors from OPENING / SPENDING (with a channel open, the batch ends through SETTLING first):
   │    NEXT MINER, only while THIS batch has bought nothing: the open failed after a miner was picked
   │        (LongSession.open refused it: model or admission at finality, or anything else), or the
   │        batch's first purchase was refused before signing (any reason the MINER_UNAVAILABLE line
   │        below gives, the price check included, or the SDK's own refusal that this miner's escrow
   │        would pass what is left of the limit: miners price a batch differently, so a cheaper one
   │        may still fit; the SDK calls the batch's beforeSpend("open") only after all of its checks,
   │        right before it journals and signs, so a batch whose hook never passed has signed
   │        nothing). That miner is passed over for the rest of this round, and:
   │          open refused ──▶ OPENING again at once with the next allowlisted miner (no task ran, and
   │            the refused open has already let the journal lock go);
   │          first purchase refused ──▶ the task goes back to the queue, the batch ends through
   │            SETTLING (nothing to settle: the journal lock is let go), then OPENING at once with the
   │            next allowlisted miner.
   │        Either way no wait, and not counted as a batch or a wait. The round ends when no miner left in it is ready, or every
   │        allowlisted miner is passed over: then the MINER_UNAVAILABLE waits below, and every wait
   │        starts a new round (each miner is tried again: a miner down a minute ago may be back);
   │        "Use my FLOP" starts a new round too. A batch that bought anything (an answer, a channel, a
   │        refused second purchase), a turn whose outcome is unknown, a stale head, a "Stop", an emptied
   │        queue (READY, or the counted wait when the open was refused), or a refusal sorted as the chain's or the session's (fees, limits, a frozen journal, a lost
   │        connection while opening) never moves to another miner: they keep their own edges below. An
   │        error before the request began that cannot be told apart (the miner's fetch, or the RPC
   │        dropping, inside the purchase checks) counts as the miner's: nothing was bought, and a round
   │        tries each miner at most once.
   │    MINER_UNAVAILABLE (no allowlisted miner ready, admission refused, the miner priced a channel above
   │        maxChannelPlanck, or the SDK refused to sign because the RPC's finalized head is stale:
   │        devnet's finality stalls for 16–40 s about one sample in five, 23 Nov; nothing is signed or
   │        sent, so a retry is safe; or the SDK's "allowance" errors (escrow left in a channel comes back
   │        by the timeout refund). The task goes back to the queue: it was never answered, so a
   │        retry never pays twice) ──wait 1, 2, 5, 5, 5 min──▶ OPENING; a 6th one ──▶ PAUSED;
   │        in the tap's last batch (its 6th) no wait starts: READY at once, the task queued again and the
   │        notice "tap again" (a "channel not settled" notice is shown first) (review of e6330ca, 24 Nov)
   │        (the waits are counted per tap: only "Use my FLOP" starts the count over, never an answer;
   │        "Stop" ends the wait; its timer, if it fires later, is ignored: only the newest wait counts;
   │        "Stop" pressed during the turn that ends here goes straight to READY: no wait, no new batch,
   │        and no "we keep checking";
   │        also every check the SDK makes before signing an open: the miner's capacity, registration and
   │        fresh info proof (refused, empty, too large), the model against Flop's registry; and a second
   │        channel refused inside one batch (above);
   │        a stale head keeps its reason on screen: nothing was paid, check the device clock)
   │    one task refused before anything was bought or sent (too large for any channel),
   │        or one question the miner refused before serving it (HTTP 400/413: its turn index did not move,
   │        so the channel serves on, SDK long-session.js) ──▶ that task "failed, not charged"; next task in
   │        the same channel (the refused question is not tried again);
   │        the screen says the miner refused it in the app's own words, never the miner's (they go to the log)
   │    turn outcome unknown (connection lost, no full answer within the turn timeout) ──▶ task
   │        "unknown", never re-run automatically; the batch ends (READY)
   │    any other error before the SDK began the request (it calls the journal's beginRequest just before
   │        sending: the fresh info proof timed out or was not JSON, its fetch failed, the RPC dropped) ──▶
   │        the question was never sent: it goes back to the queue and the batch ends into the
   │        MINER_UNAVAILABLE waits above, or NEXT MINER when this batch bought nothing (review of e6330ca, 24 Nov)
   │    CHAIN_PENDING: an earlier payment's outcome is unknown (the journal freezes purchases), also when a
   │        channel purchase ended unconfirmed (the SDK journals it as ambiguous): the turn was
   │        never sent, so its task goes back to the queue
   │        ──every 30 s: LongSession.recover() (finalized evidence, or its 64-block era passing)──▶ READY,
   │        or NEEDS_FEES when the batch ended because the session key could not pay a fee (the pool's
   │        refusal leaves that purchase unresolved in the journal; the fee reason shows meanwhile)
   │    SESSION_EXPIRED / REVOKED / cap left < one channel's escrow ──▶ GRANT_SESSION, or DONE_THIS_WEEK
   │        when the cap is used up (a cap left below THIS miner's escrow, refused before signing, first
   │        takes NEXT MINER above; DONE_THIS_WEEK once every listed miner refused for that reason in the
   │        round, while a round that also met other refusals takes the counted waits)
   │    NEEDS_FEES (the session key cannot pay a network fee; refused before sending: the SDK's own check,
   │        or the pool's "1010: … Inability to pay some fees", which the SDK keeps in the error's cause and
   │        journals as ambiguous: then CHAIN_PENDING comes first, and its all-clear leads to NEEDS_FEES; the task goes back)
   │        ──"Top up fees" (owner signs FEE_FLOAT, same rules as GRANT_SESSION step 2)──▶ READY
   │    the chain finalized a channel purchase as failed (e.g. the wallet no longer covers the escrow): nothing
   │        was bought, the question goes back ──▶ PAUSED with the chain's own reason (CHAIN_REFUSED)
   │    NETWORK_DOWN ──▶ PAUSED
   └── PAUSED ──health check OK (RPC healthy and fresh, an allowlisted miner ready)──
       DONE_THIS_WEEK (the session's lifetime cap is used up; more FLOP does not lift it) ──"End this session
           and set a new limit" (the main action: signs revokeSession)──▶ GRANT_SESSION; "Get more FLOP"──▶ VERIFY_HUMAN
       READY, GRANT_SESSION, PAUSED, DONE_THIS_WEEK, NEEDS_FEES or CHAIN_PENDING, with an active session
           ──"Revoke" (signs revokeSession; done only once the chain no longer shows the session active,
             otherwise REVOKE_FAILED and the button works again)──▶ GRANT_SESSION
           (not while a batch runs: "Stop" first; if the user has moved on before the chain answers,
            the session is still recorded as revoked, without changing screens; a result for a session
            this device no longer holds, e.g. forgotten and set up again meanwhile, is ignored; from
            CHAIN_PENDING the unresolved payment is reconciled at the next page load, which reconciles the
            journal wherever the app rests, or OPENING; not offered while the fee transfer to the session
            key is unconfirmed, since the sweep that follows would miss money still landing)
       Leftover fee money: a session key that is retired (revoked, ended on-chain, or replaced by a new
           session) sends what it holds back to the owner (transferAll; done only when its own events include
           system.ExtrinsicSuccess, else unknown), retried at every page load and
           after every refund until it lands. Every such key, the one still in use (revoked but not yet
           replaced) and a replaced one kept in `retiredKeys`, waits while the journal has an open, orphaned or
           unresolved channel: refunds sign with the first key holding ≥ FEE_MIN (the current one, else a
           replaced one), and a new session's key has no fee money until its own fee step lands. Under 0.02 FLOP
           is left where it is (the transfer's fee would eat it). A failed sweep shows a notice and is retried at the next load; an
           unknown one (devnet's finality stalls outlast the SDK's wait) is looked at again after a
           minute, where the key's balance decides, and only a second unknown shows the notice;
           sweeping twice is harmless (the second finds nothing to send).
       Orphaned channels (journal: opened, not settled; past their end block; still Open at finality): the
           session key signs computeChannel.timeout (permissionless, so it works after a revoke too) once per
           channel (at every page load, every OPENING, after every chain check that ends CHAIN_PENDING, every
           CHAIN_PENDING tick, scheduled for the earliest orphan's end, then every 5 min while one is not due yet;
           one refund timer at a time: each refund result replaces the last, and an older tick does nothing;
           every refund result is saved at once, so a reload never brings back a "not settled" already answered;
           a refund pass that fails, e.g. connection lost, re-arms the 5-minute timer);
           the result is read from the channel state ──▶ escrow back to the owner ("refunded" only for a
           timeout this app submitted; a channel already closed when asked, e.g. the miner settled late or
           it never opened, is recorded closed without telling the user anything came back; a channel the
           node cannot see counts as closed only once that node's finalized block is past the channel's end
           block: a node running behind does not show a channel opened moments ago).
       Any state (always acts, even on LANDING) ──"Forget this device"──▶ LANDING (wipes everything this app saved in this browser for THIS network, including
           kept copies of unreadable data and this network's spend journal, and the confirmation says so; other networks' wallets stay; the backup is the way back;
           with an active session the confirmation offers "Revoke first", since the session outlives this browser's copy;
           with an unresolved payment or an open channel it names them first: their recovery data lives only here;
           during a batch (OPENING, SPENDING, SETTLING) it asks to Stop first instead: wiping mid-purchase would lose
           the record its refund needs, unless the app is frozen because the browser refused to save)
       Every result names what it belongs to (wallet, session key, faucet attempt); one for something this device
           no longer holds (forgotten meanwhile) is ignored, in every state.
       Page reload: CLAIM_FAUCET resumes as WAIT_FOR_BALANCE (the request may have landed); a sent-but-unconfirmed
       session is looked up on-chain; a sent-but-unconfirmed fee transfer is reconciled by balance and era (one
       still being prepared was never sent: it is signed again when asked);
       OPENING / SPENDING / SETTLING resume as CHAIN_PENDING (a purchase may be pending: the journal is reconciled
       from the chain first; a running task becomes "unknown", and an "unknown" task whose answer the journal holds
       as verified gets that answer back: nothing is sent or paid again; a batch that was ending for lack of fee
       money still lands on NEEDS_FEES once the chain answers, and shows the fee reason meanwhile; a reload
       already inside CHAIN_PENDING counts that marker too, so a saved state from the build that named it
       `direct.after` lands on NEEDS_FEES as well, never silently on READY);
       MINER_UNAVAILABLE resumes as READY.
       Every load, whatever the state (CLAIM_FAUCET included), also reconciles the journal, asks for refunds,
       retries owed sweeps and reads the balance.
```
