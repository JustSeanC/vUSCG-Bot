# Private mission preview (v0.7 contributor prototype)

Default off. In an approved non-live environment, explicitly enable
`MISSION_SYNTHETIC_PREVIEW_ENABLED=true` and opt in using the `preview` option
on `/mission`. With the flag off an explicit preview request receives a private
disabled response and does not fall back to the historical command.

Example (synthetic fixture): SAR, H60, Short, base blank or DEMO. The preview
does not resolve real registrations, locations, pilot records, or providers.
No writes, assignments, dispatch, prefiling, provider tokens, or links are emitted.
Pilots must review the preview and use the normal eligibility and filing process
separately. The existing non-preview command and its permissions are unchanged.

The renderer consumes a provider-neutral `vuscg.mission-preview.v1` result:
`source`, `status`, `requiresReview`, and a nullable `scenario`. The fixture
selector visits at most eight candidates with a monotonic time budget. There
are no I/O retries. No match and budget exhaustion are explicit empty results.
An eventual OC backend may own the same preview contract; no backend adoption,
provider access or production rollout is included here.
