# Production release vuscg-pirep-production-v1

The [original cutover runbook](production-cutover.md) is retained as the byte-identical `INSTALL.md` for that ZIP. Do not replay it against a later release. For future bot deployments use the [dedicated service account](integration-and-release.md#bot-service-context) and the approved release-specific plan. Never start the disabled root service.

## Source and package identity

| Artifact | SHA-256 |
| --- | --- |
| `vuscg-pirep-production-v1.zip` | `556a055633a5697d3da40ce38f991fed8640a0ca414d48667e7f5d83ab8a5a96` |
| `docs/production-cutover.md` and packaged `INSTALL.md` | `e45c29edcc2facbeaf7353ee5e098c742ae26240977768732f94e7d35e2024f4` |
| Prior `vuscg-pirep-concurrency-admin-ui-STAGING-ONLY.zip` | `81aaaac4825bcbb8951cc35b4cd65aa92b5c4129963a73081fc5fc8a7bd8acbf` |

The 101 packaged files include the bot, the phpVMS concurrency and admin UI changes, MySQL migrations, cutover scripts, and the file and source hash manifests. The repository retains the reproducible source, fixtures and documentation. The production ZIP, credentials and installed phpVMS state are external to Git. Deployment to production was reported by the operator. Repository verification compares against the production ZIP and does not read or change live files or configuration.

## Reproduce and compare the payload

Use a fresh scratch directory. Set `PHPVMS_BASELINE` to the sanitized unpatched files from the original handoff, matching [installed-source.sha256](../integrations/phpvms7/pirep-concurrency/installed-source.sha256). Set `STAGING_EXPORT` and `PRODUCTION_ZIP` to the two archives identified above. The builder reads the staging export to recognize prior bridge-file hashes for installations that used it. It constructs the deployed PHP files from the verified input and [review patch](../integrations/phpvms7/pirep-concurrency/installed-source.patch).

```bash
comparison=$(mktemp -d)
unzip -q "$PRODUCTION_ZIP" -d "$comparison"
python3 scripts/production-release/build.py "$PHPVMS_BASELINE" \
  "$comparison/rebuilt" --prior-staging "$STAGING_EXPORT"
(cd "$comparison/vuscg-pirep-production-v1" && sha256sum -c SHA256SUMS)
diff -qr "$comparison/vuscg-pirep-production-v1" "$comparison/rebuilt"
cmp docs/production-cutover.md "$comparison/rebuilt/INSTALL.md"
```

The comparison covers extracted file names and bytes, including the manifests. ZIP compression metadata can vary when an identical payload is repacked.
