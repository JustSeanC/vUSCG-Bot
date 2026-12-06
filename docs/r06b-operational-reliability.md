# R06B — Discord flight reliability handoff

Bot development begins at the qualified R04 manual-filing correction `7bcab52c13c0f74f795163629f766bc0215176a8`. The reservation and native feedback dependency is Operations Center `7cb5e17773b855a3450e4107fbc2848e40a72eb7`. Its native frontend patch targets the original installed M08 phpVMS 7.0.13 overlay.

`/location` still uses the native data already available to the bot for aircraft search, operational status and filed history. Availability comes from the signed `POST /api/vuscgcustom/discord-flight/location` read for the visible page, with up to ten exact registrations. It uses the existing manual bridge secret and nonce checks. A unique eligible link and matching native airline authorize the reservation read. The bot gives the result to the requesting user privately. If the read fails or the viewer lacks scope, availability stays unverified. The remote bot account needs its original grants.

Signed flight write conflicts retain their existing response code and HTTP status. A safe optional reason distinguishes a held aircraft and an original active or recoverable flight. Ordinary and staff manual filing continue to use the qualified R04 policy and native locks.

For the consolidated release, stage the matching Crew Center module, VuscgCustom controller and route before promoting the bot ref. Keep the installed native overlays and existing rollout process. Exercise a linked member, an unlinked member, a held aircraft and a read-only denial, then check ordinary and staff manual filing. The earlier qualified bot ref can still use the original write routes if the bot needs rollback.
