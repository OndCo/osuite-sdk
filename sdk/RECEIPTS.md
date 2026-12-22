# Offline receipt issuance and verification

OSuite SDK 2.23.0 issues and verifies signed `ambit-receipt-v1` receipts for
actions on connected tool paths. The commands run locally without an account.
Use a current Node 24 LTS release for hybrid or ML-DSA-65 receipts. ML-DSA-65
requires Node 24.6 or later with support for that algorithm. Ed25519-only
receipts work on older supported runtimes.

## Try a synthetic refund with the published npm release

Save the [OSuite SDK 2.23.0 tarball](https://registry.npmjs.org/osuite/-/osuite-2.23.0.tgz)
in a fresh directory. Check the tarball against this pinned SHA-256 before
unpacking. The version, digest and extraction commands exit 0 on success.
The Ed25519 walkthrough was tested with Node.js 22.23.5 and 24.22.0.

```sh
node --version
printf '%s  %s\n' b8f61f0830a4198eb1db76b7ce7f33c64eb7331098e69d91df2b9f8685362f3c osuite-2.23.0.tgz | shasum -a 256 -c - &&
  tar -xzf osuite-2.23.0.tgz
node package/cli.js receipt emit --synthetic refund --signature ed25519 --out refund
node package/cli.js receipt verify refund/receipt.json --trust refund/trust.json \
  --evidence-map refund/evidence-map.json
```

Use a new output directory. Issuance writes `receipt.json`, `trust.json`,
`refund-readback.json` and `evidence-map.json`. The refund is for USD 73.00
against `refund-case-001` on `payments.refund`. The trust file applies to
this synthetic run. Issuance and verification both return `ok` and exit 0.
The account-free [offline walkthrough](https://ond.cc/verify#synthetic-refund)
also shows how to edit one field in your saved receipt and verify that it
fails. If the SDK is already installed, use `osuite` in place of
`node package/cli.js`.

The default `--signature hybrid` signs with Ed25519 and ML-DSA-65, in that
order. Choose `--signature ed25519` or `--signature ml-dsa-65` for a single
signature. Use `--require-hybrid` when verifying a hybrid receipt under a
policy that requires both signatures.

## Compare the fixed Ambit examples

Save the six [fixed receipt, trust and readback files](https://ond.cc/verify#fixed-vectors)
beside the unpacked SDK. The following commands were tested with the published
tarball on Node.js 24.22.0.

```sh
node package/cli.js receipt verify valid-hybrid.json --trust trust.json \
  --evidence-map evidence-map.json --require-hybrid
node package/cli.js receipt verify changed-target.json --trust trust.json \
  --evidence-map evidence-map.json --require-hybrid
node package/cli.js receipt verify valid-hybrid.json \
  --evidence-map evidence-map.json --require-hybrid
node package/cli.js receipt verify unknown-outcome.json --trust trust.json --require-hybrid
node package/cli.js receipt verify valid-hybrid.json --trust trust.json --require-hybrid
```

| Inputs | Result | Exit |
| --- | --- | --- |
| Original receipt, trust and matching readback | `ok` | 0 |
| Changed target with the same trust and readback | `invalid_signature` | 1 |
| Original receipt and readback, with trust omitted | `untrusted_issuer` | 4 |
| Explicitly unknown outcome with trust | `unknown_outcome` | 6 |
| Original receipt and trust, with readback omitted | `missing_evidence` | 5 |

The [website sample](https://ond.cc/verify#sample) uses a tamper-evident
file SHA-256 check against its published reference. The
[CAVA npm release](https://github.com/OndCo/CAVA#published-package) checks
an embedded receipt digest and supports a separate local approval binding.
The [synthetic refund template](https://github.com/OndCo/Action-Effect-Spec/blob/main/profiles/synthetic-refund-v1.md)
defines each check’s inputs and scope.

## Issue from an existing action record

```sh
osuite receipt emit --input claims.json --signing-keys signing-keys.json \
  --evidence-map evidence-map.json --out ./issued
```

Set `synthetic` to `false` in the claims file. Supply the issuer, action ID,
tool path and semantics, delegation and approver references, decision, execution
reference and outcome. Use `null` for unavailable authority references, or
for an unavailable execution reference when the result is unknown. The command
fills in `profile`, `action.semantic_fingerprint` and `signers`. Write
numbers as safe integers in decimal form and express money with exact decimal
strings for value, unit and scale, such as
`{"value":"7300","unit":"USD","scale":"2"}`. See the
[Ambit receipt profile](https://github.com/OndCo/Action-Effect-Spec/blob/e3402014e9f58077a63dfafd633d005926246799/profiles/ambit-receipt-v1.md).

For an observed outcome, set `execution_ref` to the recorded execution ID and
provide `"outcome":{"status":"observed","evidence":{"ref":"readback:001","sha256":"…"}}`.
Use the lowercase SHA-256 hex of the exact readback bytes. An evidence map such
as `{"readback:001":"readback.json"}` maps opaque references to local paths
relative to the map file. The issuer compares the bytes to the digest before
signing. For an unknown outcome, supply `"outcome":{"status":"unknown","reason":"…"}`
with a reason. You can omit the evidence map for that outcome.

The signing key manifest maps algorithms to paths to PKCS#8 DER private keys
relative to the manifest. For hybrid issuance, use
`{"Ed25519":"keys/ed25519.der","ML-DSA-65":"keys/ml-dsa-65.der"}`. For a
single signature, include only the chosen algorithm. Keep the private keys
with the issuer. The new directory contains only `receipt.json`, and the
recipient supplies a trust snapshot and any readback separately. This command
records an existing action. Issuing a Studio workspace receipt requires sign-in
to the workspace and completion of the applicable approval on its connected tool path.

Successful issuance prints one JSON line with `"format":"ambit-receipt-v1"`,
`"code":"ok"` and the `synthetic` flag.

## Verify Ambit and historical files

```sh
osuite receipt verify receipt.json --trust trust.json --evidence-map evidence-map.json --require-hybrid
osuite receipt verify release.json --format file-sha256 --digest "$TRUSTED_FILE_DIGEST"
osuite receipt verify cava.json --format cava.receipt.v1
```

Positional verification defaults to `ambit-receipt-v1`. Obtain the
`ambit-receipt-trust-v1` file independently of the receipt. Confirm the
issuer, synthetic flag, allowed tool paths, public-key fingerprints and
applicable snapshot. The verifier needs one matching binding for the complete,
ordered signer list. `--require-hybrid` requires both signatures to verify.
The verifier looks up the observed evidence reference in your local map.

The historical formats check tamper-evident artifacts. `file-sha256`
compares the exact file bytes to an independent lowercase `sha256:HEX`
digest. `cava.receipt.v1` recomputes the receipt's embedded digest.
Both formats return `invalid_signature` under `--require-hybrid`.

These modes print one JSON line with `format` and `code`. Issuance uses the
same exit status for any shared result code.

| Exit | Code | Meaning |
| --- | --- | --- |
| 0 | `ok` | Ambit signatures, semantic fingerprint and observed readback match, or the selected historical digest matches. |
| 1 | `invalid_signature` | A signature or signature set failed, or the policy requires both algorithms. |
| 2 | `invalid_receipt`, `usage_error`, `io_error` | Invalid data, invalid command arguments, or a local file read or write failed. |
| 3 | `digest_mismatch` | The semantic fingerprint, evidence digest or historical digest differs. |
| 4 | `untrusted_issuer` | An independent trust snapshot is absent, invalid, or has no unique matching binding. |
| 5 | `missing_evidence` | The observed evidence or a required historical digest is missing. |
| 6 | `unknown_outcome` | The signatures and fingerprint passed and the issuer recorded an unknown result. |
| 7 | `unsupported_algorithm` | The runtime cannot use a required algorithm. |

## Verify Studio files

The Studio commands support signed Basic Receipt v2 and native proof v3 on a
current Node 24 LTS release. Legacy receipt checks remain available on older
supported runtimes.

Obtain the receipt from Studio and obtain its public-key manifest from an
authenticated issuer channel that you trust. Studio serves the current manifest
at `GET /api/proof/keys` once its signing pairs are configured. Confirm the
issuer and pair fingerprints independently before accepting or archiving a
manifest. The verifier uses local input files and makes no Studio calls.

With the package already installed, run:

```sh
osuite receipt verify --file receipt.hybrid.json --keys trust.json --require-hybrid
osuite receipt verify receipt.hybrid.json --format osuite --keys trust.json --require-hybrid
```

A successful result includes `"verified": true` and `"profile": "hybrid-v1"`.
The command exits 1 when verification fails. For an older Basic Receipt, use
the original file and its independently obtained Studio digest:

```sh
osuite receipt verify --file receipt.json --digest "$TRUSTED_STUDIO_DIGEST"
```

This checks the tamper-evident file's exact original bytes. For an older signed native receipt,
pass `--keys` with a JSON object containing the trusted Ed25519 PIN as
`{"proof":"<SPKI PEM or base64 DER>"}`. For older schemas, a single native receipt
check verifies Studio issuance and statement integrity. Assess independent runtime and resource
owner evidence and range completeness with the full native package, its
checkpoint and the applicable trust inputs. The historical sample’s bundle
manifest digest identifies a separate artifact. Its simulated readback covers the demo outcome.

Call the same offline verifier from JavaScript:

```js
import { readFileSync } from 'node:fs';
import { verifyReceipt } from 'osuite/receipt';

const result = verifyReceipt(readFileSync('receipt.hybrid.json'), {
  keys: JSON.parse(readFileSync('trust.json', 'utf8')),
  requireHybrid: true,
});
if (!result.verified) process.exitCode = 1;
```

## Custom targets

Keep these exports private. The signed statement contains the normalized
spec and reference, the Studio approval record and the revocation record
or null. It includes the original proof, receipt, closure, observation
and approval redemption time. Studio attests to the recorded actor, time
and reason. The archive contains no personal signature from that actor.

Obtain the Studio proof key, reviewed version pins and reader keys independently.
Use base64 DER SPKI public keys. Supply this object as `roots` in JavaScript
or as the contents of the CLI keys file.

```js
const roots = {
  proof: studioPublicKey,
  customTargets: [{ org_id, template_id, version, digest }],
  owners: [{
    resource_id, public_key: readerPublicKey, evidence_class: 'keyed_readback',
    valid_from: '2026-01-01T00:00:00Z', valid_until: '2027-01-01T00:00:00Z',
  }],
};
```

Optional UTC bounds apply to both reader keys (`keyed_readback`) and
resource signing keys (`resource_signed`, also the default if omitted).
The signed observation must be at or after `valid_from` and before
`valid_until`. Malformed, empty or reversed intervals fail verification.
Omit both fields for an unbounded key. Keep one entry per resource and key.
Use `verifyNativeReceipt(record, roots)` or
`verifyNativeOwnerClosure(privateExport, roots)` from `osuite/native-proof`.
Basic Receipt v3 uses `verifyReceipt(file, { keys: roots, expectedDigest })`.
For hybrid files add your trusted pair manifest as `roots.hybrid`.
A hybrid Basic Receipt needs no file digest.

The verifier checks the plan digest and pin, rebuilds the action, checks
the reader signature and replays the decision from signed facts. It runs
no code from the file. Embedded keys and pins confer no authority.
Inspect `customTarget.revoked_at` for the status at export time.
A later revocation preserves historical results. A read after revocation fails.
A frozen file cannot report subsequent changes.

Keep each batch together. The first occurrence carries the archive for its
digest. Time cohorts also require a checkpoint key. Position ranges still
need runtime pins, a checkpoint and an independent witness. For hourly
windows put these custom receipt roots in `trust.native` alongside the
trusted checkpoint pairs. Check `customTargets.verified` and
`customTargets.unverified`. A failed record keeps its position and reason.
A failed batch cannot establish complete verification. Upgrade older
verifiers before accepting these records.

## Try with synthetic receipts

```sh
osuite receipt sample --out ./receipt-examples
osuite receipt verify --file ./receipt-examples/valid.json \
  --keys ./receipt-examples/trust.json --require-hybrid
osuite receipt verify --file ./receipt-examples/broken-ml-dsa-65.json \
  --keys ./receipt-examples/trust.json --require-hybrid
osuite receipt verify --file ./receipt-examples/legacy.json \
  --digest "$(cat ./receipt-examples/legacy-digest.txt)"
```

Use a new output directory. The generator creates ephemeral synthetic signing
keys in memory and writes the example files and their public test manifest.
These public keys only establish trust in this synthetic run. The published
[vector recipes](receipt-vectors.mjs) specify the input, mutations and expected
results, including damage to either signature, a changed field, missing
evidence and an issuer outside the supplied manifest.

## Verify a native checkpoint

Export v3 native proof records and their candidate checkpoint from the same
Studio range. Retain the time window or range scope and the trusted key
manifests when archiving evidence. For a range, the independent custodian
witnesses the checkpoint using its own Ed25519 key:

```sh
osuite checkpoint witness --bundles range.json --candidate candidate.json \
  --checkpoint-key trust.json --scope scope.json --witness-key witness-private.pem \
  --out witnessed.json
osuite checkpoint verify --bundles range.json --checkpoint witnessed.json \
  --keys roots.json --witness-key witness-public.pem --scope scope.json --require-hybrid
```

Use the established `roots.json` schema for runtime and owner trust, with the
Studio trust manifest added under `hybrid`. Retain the owner, runtime, issuer
and principal inputs required by your evidence. A valid Studio seal and an
unknown resource outcome can coexist. The package verifier still reports
missing owner or runtime evidence. For time-window evidence, save the
`records` array and the `checkpoint` object separately and run
`osuite checkpoint verify-cohort --bundles records.json --checkpoint checkpoint.json --keys roots.json --require-hybrid`.

## Profile and retention

Both signatures are over the same DSSE v1 pre-authentication encoding (PAE).
The payload is UTF-8 canonical JSON containing `body` and an ordered
`signers` list. Sort object keys by UTF-16 code units recursively, preserve
array order, serialize primitives as ECMAScript JSON and omit insignificant
whitespace. The verifier checks the canonical payload bytes and the PAE media
type. The two signature identifiers are `Ed25519` and `ML-DSA-65`, in that
order. ML-DSA uses the pure FIPS 204 algorithm with an empty context. Key IDs
are SHA-256 of DER SubjectPublicKeyInfo, encoded as lowercase hex. SPKIs and
signatures use standard Base64. An `osuite.hybrid_trust.v1` manifest contains
trusted pairs by `proof` or `checkpoint` role. The protected signer IDs must
match one trusted pair for the role. Both signatures are required.

A v3 range head commits to the protected payload, media type and record
metadata. Its calculation excludes randomized signature values. The verifier
checks the signatures and the record order and coverage. Store the original
files and the applicable trust manifest together for future offline checks.

The hybrid profile covers Studio's issuance of the new receipt and checkpoint
formats. Legacy receipt digest checks and Ed25519 signatures keep their original
meaning. Runtime signatures, external owner and witness signatures, and
transport cryptography retain their existing algorithms. Application
deployment does not constitute FIPS 140-3 module validation.
