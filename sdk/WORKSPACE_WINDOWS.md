# Workspace windows v1

A window is a private, signed inventory of actions visible at a workspace snapshot. An independent reviewer can compare delivered records with an inventory collected before the delivery. Capture is off by default.

## Start a generation

Install the activity cursor (0012) and workspace windows (0022). Configure the server's separate Ed25519 and ML-DSA-65 checkpoint keys and schedule authenticated calls to `GET /api/cron/workspace-windows` with the cron bearer secret. The scheduler can run more often than hourly to handle retries.

Use a signed-in workspace owner or admin session to send `PUT /api/settings/workspace-windows` with a JSON body such as `{"enabled":true,"retention_days":90}`. Send a matching `Origin` header. Cross-site requests are refused. Choose 30 to 400 days at activation. The default is 90. API keys cannot change this setting. A missing checkpoint pair returns `CHECKPOINT_KEYS_REQUIRED`.

The first window starts just after the activation audit event and is due at the next UTC hour. Earlier registrations are outside the inventory. Repeating the enable request keeps the active generation and its retention period. Send `{"enabled":false}` to stop capture. Enabling again starts a new log at window 1. Keep separate archives for each generation.

If the workspace requires passkeys, stopping capture or restarting with a shorter retention period requires a policy change assertion in `X-OSuite-Passkey`. The assertion covers the workspace, method, path with query and exact request body. Omitting the period on restart selects 90 days, which may be shorter than the previous period.

Each due window gets its own snapshot. A late run can put a backlog in the first window and leave later windows empty. Each cut advances at most 100,000 mixed positions. A freeze timeout quarters the next limit, down to 128. Every three successful publications double the reduced limit up to 100,000. Remaining positions roll forward. A run processes up to 24 windows per workspace. The schedule describes collection times. It does not establish when an action happened or when its effects became visible.

## Collect a private archive

Use independent workspace evidence credentials. A workspace readonly or admin API key can read these endpoints. Agent and device credentials, including rotated device keys, cannot. Use a private directory and protect the archives and credentials separately.

1. At activation fetch `GET /api/settings/workspace-windows`. Save the response independently. Pin `org_id`, `log_id`, `issuer`, `first_window`, `initial_position`, `first_scheduled_at`, `cadence_seconds`, retention and the authenticated public `trust` manifest. Confirm key fingerprints separately. Record rotations and authorized validity periods. The endpoint shows the currently configured pair.
2. Compute the expected last window from your calendar and agreed delivery deadline. Check `overdue`, `next_scheduled_at` and `last_sealed` for delays. A due window stays overdue until publication. Keep your expected interval even if the server reports fewer windows.
3. Fetch and preserve signed heads and indexes on that schedule, independently of whoever supplies the files. Fetch records before expiry. Each request accepts 1 to 24 consecutive numbers inclusive. Pass the pinned `log_id` to select a generation, including an older one. Omitting it selects the active or most recently disabled generation.

For example, with the authenticated origin, a workspace reviewer key and the pinned log ID in the environment, collect windows 1 through 3 in a new archive directory.

```sh
umask 077
for kind in heads index files; do
  curl --fail --silent --show-error --remove-on-error \
    -H "X-API-Key: $REVIEWER_KEY" \
    "$ORIGIN/api/proof/workspace-windows?kind=$kind&from=1&to=3&log_id=$LOG_ID" \
    -o "$kind.jsonl" || exit 1
done
```

Use fresh paths for each collection. Keep earlier copies. The response includes `X-Workspace-Log-Id` and `X-Workspace-Last-Window`, the latest published number for that log. Only published windows appear. No matching published heads returns HTTP 404. A partial response may omit expected windows. Never shorten the expected range to fit the response.

The service returns canonical JSONL for the command below. It supplies frozen records without attachments. Custom actions use
`osuite.workspace_window_record.v2`. Their `custom_target` field carries a
Studio proof signed with the native Ed25519 proof key. The index binds
the entire record. Preserve the declaration with its window. Supply the
[custom target roots](RECEIPTS.md#custom-targets) in `trust.native`.
Inspect `customRecords` for each outcome or failure code in file order.
References can precede their declaration in the same window. The verifier
buffers up to 1,024 unresolved records or 16 MiB per run, whichever comes
first. Further unresolved records fail with `TARGET_ARCHIVE_PENDING_LIMIT`.
An absent declaration yields `TARGET_ARCHIVE_MISSING`.

Expired indexes and records are omitted, including the empty-index marker. The signed heads remain available. Keep a verified prior digest and through-position for each subsequent range. Split a collection at a trusted head boundary if it exceeds the verifier's total record or byte limits.

## Verify local files

Use Node.js 24.6 or later with OpenSSL 3.5 or later and ML-DSA-65. No login, project credentials, database or network connection is needed. Run the installed CLI with the five files below, or invoke the same command from a source checkout as `node sdk/cli.js checkpoint verify-workspace`.

```sh
osuite checkpoint verify-workspace \
  --expected expected.json --keys trust.json --heads heads.jsonl \
  --index index.jsonl --files files.jsonl --json
```

Omit `--json` for readable output. All paths are required. Use a zero-byte JSONL file to represent a fully withheld stream. A missing local path is an input error.

Supply the range and public keys independently of the delivery. Keep your own copies of the heads and ordered index. Restrict these files to authorized workspace reviewers. Even positions can disclose activity volume across agents.

Example receiver settings for one due window, in the required canonical form

```json
{"checked_at":"2026-12-22T03:00:00.000Z","first_window":1,"initial_position":0,"issuer":"test","last_window":1,"log_id":"generation-1","org_id":"A","previous_window_digest":null}
```

- Set the inclusive first and last numbers from the receiver's schedule. Window numbers begin at 1. Use the exclusive source position just before this range as `initial_position`. For window 1 explicitly set the preceding digest to null. For a later start pin the digest of the last accepted head before the range. Advance this pin only after reviewing a successful run. The verifier never updates receiver files.
- Set `checked_at` independently in UTC for retention and deletion decisions. Optionally supply `last_window_digest` to pin the final head of this range too. Optional `expired_through` marks the last window known by the receiver to have passed retention, even when no head remains.
- Use the existing `osuite.hybrid_trust.v1` public manifest with independent checkpoint keys for this issuer. Include authorized historical pairs for rotation and separate proof keys for Basic Receipt v2 attachments. The receiver controls the set of acceptable keys. Checkpoint pairs have no key-validity calendar. Both reader keys (`keyed_readback`) and resource signing keys (`resource_signed` or omitted) in `native.owners` accept optional UTC bounds. The signed observation must be at or after `valid_from` and before `valid_until`. Invalid intervals fail verification. A v1 inventory record has no signed owner receipt to check.

## Wire format

Use UTF-8 canonical JSON from `sdk/runtime/protocol.mjs` with sorted object keys, compact separators and no duplicate keys. Use a single object for settings and trust. Each JSONL line is one canonical object. Separate lines with LF. A final LF is optional. Empty lines, extra fields, prototype keys and noncanonical encodings are rejected. Use lowercase, unprefixed SHA-256 hex and millisecond UTC times as in the example. IDs and status labels use SDK `safeId`. Numbers are nonnegative safe integers.

### Protected heads

Each heads line is a hybrid DSSE envelope of type `application/vnd.osuite.workspace-window.v1+json` signed by an Ed25519 and ML-DSA-65 pair in the checkpoint role. Supply increasing window numbers. The protected body has the following fields.

| Field | Meaning |
| --- | --- |
| schema_version | `osuite.workspace_window.v1` |
| issuer | Receiver-pinned issuer |
| scope | Object with `org_id`, `log_id`, `window_number`, `selection` fixed to `all_action_records`, exclusive `from_position` and inclusive `through_position` |
| scheduled_at, as_of | Scheduled batch time and actual snapshot time. Positions determine membership. |
| count, root | Number of actions and commitment to the ordered index |
| previous_window_digest | SHA-256 of the previous decoded DSSE payload bytes, including body and signer descriptors and excluding randomized signatures. Null only at window 1. |
| retain_until | Retention boundary |
| conflict, source_gap | Signed booleans for inconsistent observations or unresolved source slots |

Consecutive heads must link by digest and position. Each range covers all agents' action registrations on connected tool paths, including pending, failed and denied actions. Activity log slots do not receive ordinals. A delayed action belongs to the snapshot in which it first appears. Resource confirmation is a separate observation from action status.

An absent proof with no manifest digest gives no status to compare. An invalid manifest, a missing outcome status with a manifest digest, or a mismatched proof identity raises a conflict. When the record is captured later than the proof, an approval can expire, leaving the record at `expired` and the proof at `pending_approval` without a conflict.

### Index and records

Group index rows by increasing window number. Each row contains `window_number` and `entry`. The entry has `ordinal` starting at 1, `action_id` unique within that window, `record_digest` over the canonical record bytes and `attachments` in agreed order. Each reference has `kind`, `version` and `file_sha256` over exact attachment bytes. A known empty index uses one explicit marker such as `{"entry":null,"window_number":1}`. Omit all rows for a missing index. The marker and wrapper are outside the root.

Compute `SHA256(canonicalJson(["osuite.workspace_window.v1", scope, ordered_entries]))` with an empty array for zero members. The verifier streams the array encoding and matches each delivery by window number and action ID. The signed payload contains only the head and signer descriptors.

A files row contains `window_number`, `record` and `attachments`. Supply records in delivery order. A sample with no attachments follows.

```json
{"attachments":[],"record":{"action_id":"A-01","agent_id":"agent-1","ordinal":1,"org_id":"A","policy_digest":null,"proof_manifest_digest":null,"recorded_at":"2026-12-22T00:30:00.000Z","resource_confirmation":"unknown","schema_version":"osuite.workspace_window_record.v1","status":"completed"},"window_number":1}
```

All record fields above must appear. Identity, ordinal and schema are mandatory values. Use null or `"unknown"` for unavailable observations. The two digests refer to policy and proof manifest. Each attached file has `kind`, `version` and canonical padded `base64`. Use an empty array if none. For `basic_receipt` version `v2`, supply canonical receipt bytes. Verification also checks proof signatures, workspace, action, outcome status and confirmation state. Other kinds are opaque byte commitments only. Use their own verifiers for any semantic or signature claim.

A signed deletion replaces a files row with `window_number` and `deletion`. Its envelope uses `application/vnd.osuite.workspace-window-deletion.v1+json` and checkpoint trust. The body has `schema_version` set to `osuite.workspace_window_deletion.v1`, `window_digest` of that exact head payload, `action_id`, `record_digest`, reason category `reason` and `effective_at` between capture and review. Deletions cannot coexist with the record, rewrite the index or establish the original contents.

## Reading a result

| Exit | class | Meaning |
| --- | --- | --- |
| 0 | clean | All expected heads, indexes and records matched |
| 1 | — | Internal CLI error, such as failure to load the verifier module. See stderr. |
| 2 | input | Invalid options, file, schema, size, encoding or expected range. A delivered `basic_receipt` without any `proof` key pair in the trust file yields `RECEIPT_TRUST_REQUIRED`. |
| 3 | invalid | Head or deletion signature, scope, chain, commitment, count or deletion binding failed, including replay and conflicting roots |
| 4 | difference | Delivery differences or signed deletions |
| 5 | missing_window | At least one expected head is absent |
| 6 | unverifiable | Missing index, expired material, conflict, source gap or unverified receipt |
| 7 | runtime | Hybrid verification unavailable |

Input and integrity failures stop processing. Otherwise missing windows take precedence over unverifiable material, then delivery differences. Inspect all result fields.

- `reused_ids` lists IDs in more than one authenticated window index in this range. For example, deleting an action and registering another under the same ID can produce two signed entries. Deliver both records, each under its own window number. The later window counts as a `conflict` even when both deliveries match. This prevents a clean result. Capture continues with subsequent actions.
- `duplicate_ids` reports repeated delivery of the same ID within one window. Delivering the first window’s record twice cannot fill the second window’s slot. Reuse alone establishes neither the reason for deletion nor the identity of the two actions.
- `changed_ids` lists actions whose record, attachments or window number differ from the signed index. A mismatch alone does not establish why the delivery differs.
- `unverified_receipts` lists actions whose delivery matches the index but whose Basic Receipt or custom target proof fails verification. Check the signature, trusted signer, workspace, action ID, outcome status and confirmation state. A trust file with proof keys can still lack the specific signer's keys. A changed record in the same window is excluded here.
- `conflict` lists window numbers flagged by the signed head, by reuse in a later authenticated index or by an index-matching record with `resource_confirmation` set to `conflicting`.

The service checks for reuse against earlier frozen records still held in the same generation. After cleanup, a head alone cannot identify an old ID. An independent archive of both indexes lets the verifier detect reuse even if the service has already removed the earlier records.

Within each window, `missing_ids` excludes `deleted`, `changed_ids` and `unverified_receipts`. Check `duplicate_ids`, `unexpected_ids`, `foreign` and `out_of_order` separately. Order reports the first displaced surviving unique member and its one-based delivery position. A withheld head sets `count_unknown` and a null declared count. With a head alone, `declared_count` is known. Either missing heads or missing indexes leave aggregate `missing_count` null. IDs from other authenticated indexes remain useful. A retained archive can still match after expiry. Missing expired material produces `expired_unverifiable`.

The module accepts `verifyWorkspaceWindows({ expected, trust, heads, index, files })`. The last three arguments are synchronous iterables of individual raw lines or plain JSON values. Pass original bytes to detect duplicate keys and noncanonical JSON before parsing. Input limits are 4 KiB for settings, 256 KiB for trust, 32/64/256 MiB for heads/index/files and 64/16/1024 KiB per respective line. Depth is capped at 16, with at most 4,096 windows, 100,000 records and 16 attachments per record. Split larger ranges at trusted head boundaries.

This comparison assumes honest capture and independent retention. It cannot detect bypassed calls, pre-capture losses, replacement before the first independent pin or split views across reviewers. It cannot explain the cause of a mismatch, prove a resource changed or predict a pending action's final outcome.
