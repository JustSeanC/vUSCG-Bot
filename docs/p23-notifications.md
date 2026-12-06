# P23 · Operations Center notification worker

`main` includes the deployed baseline `676187a741d3d2398ad2877d9caf19d971a624c9` by fast-forward. The previous branch, `codex/r06b-operational-reliability`, is retained. The existing native bridge, manual filing, pending PIREP review, training and role synchronization use their original paths.

The existing bot can use a dedicated signed HTTP scope for Crew Center communications. Configure `OC_NOTICE_WORKER_ENABLED`, `OC_NOTICE_ORIGIN`, `OC_NOTICE_ENVIRONMENT` and a dedicated `OC_NOTICE_SERVICE_SECRET` through the existing protected deployment mechanism during a separately authorized rollout. Use the installed guild identity from `GUILD_ID`. The worker is off by default. The PHP service also has separate settings for source admission and dispatch. Use distinct service credentials, origins and guilds for the isolated test and live environments. A standard development push does not deploy or start the bot.

The catalog refreshes every 30 minutes and uploads bounded pages of channel, forum, active thread and role names. Crew Center administrators approve the destinations and separately authorize dispatch. The worker polls every 30 seconds for at most five leases. Each lease lasts 120 seconds. The backend rechecks the authoritative event and destination before it permits a send. The worker fetches the current guild, channel or thread, and permission information before sending. A verified private recipient comes from the existing linked pilot relationship. Future private training notices will use the existing private thread mapper and `TRAINING_CHANNEL_ID`.

Ordinary messages use a stable marker and a short Discord nonce. A new forum topic uses the same marker and a single external create request. Updates on the same scope and forum use the confirmed forum thread. A confirmed receipt is submitted to Crew Center with the original lease. An unconfirmed send triggers bounded, read-only marker reconciliation. An empty result is a staff-visible ambiguity. The worker does not replay an unconfirmed send based on a missing marker alone. The rate-limit receipt lets Crew Center honor provider timing. Errors contain classifications rather than raw Discord exceptions or message text.

The pending PIREP watcher, training instructions and graduation, 90-day activity reporter, CGAS tour checker and water API usage alert use their existing destinations. Preserve those settings. Consolidate each older route only after verifying the audience and removing duplicate producer writes. This worker adds no Discord commands.

## Qualified pair

Bot `6c1634d92bc393beb7f79fb2240e72b926c0decf` and Operations Center `081e49269d2ee0a554270dbf7adcfe1d2340feb2` passed the isolated pair job `55874d0a7e854c38b722215e88aeb340`. The existing `npm run check` and 133 tests passed under Node 22.23.5 and MySQL 5.7.44. The archived bot source SHA-256 was `00d047cb363553d52ac41ee10c49a8e7ac00ceaec42bbcbb99d129e1df09f6e9`. [Backend qualification and migration](https://github.com/JustSeanC/vUSCG-Operations-Center/blob/dev/docs/development/tasks/P23.md)

## Authorized rollout and rollback

1. Verify the approved backend signed routes, migration and runtime grant profile before configuring a worker. Keep dispatch paused while approving destinations in Crew Center.
2. In the production bot checkout, review `git status --short` and preserve any unrelated local changes, runtime caches and PM2 settings. Run `git fetch origin main` and verify the approved source is an ancestor of the proposed handoff. Use `git merge --ff-only <approved-handoff>` from the clean deployed source. Preserve the retained historical branches and record the deployed exact commit.
3. Reuse the existing protected environment provisioning and PM2 procedure when separately authorized. The worker requires the protected signed service configuration and the existing approved guild identity. Keep the worker and runtime dispatch gate paused until the test-guild acceptance and owner authorization are recorded.
4. For rollback, pause dispatch, retain the backend receipt ledger, reconcile any outstanding leases, and restore the previous deployed source through the existing PM2 procedure. Preserve runtime data and any already confirmed message receipts.

Installed acceptance uses a separate authorized test guild. Exercise text and announcement channels, an existing thread, forum creation and follow-up, closed DMs, permission removal and a lost acknowledgment there.
