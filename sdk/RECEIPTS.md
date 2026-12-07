# Offline receipt verification

OSuite SDK 2.22.0 supports Basic Receipt v2 and native proof v3 with a
tamper-evident hybrid profile. Use a current Node 24 LTS release for these
formats. Legacy receipt checks remain available on older supported runtimes.

## Verify files

Obtain the receipt from Studio and obtain its public-key manifest from an
authenticated issuer channel that you trust. Studio serves the current manifest
at `GET /api/proof/keys` once its signing pairs are configured. Confirm the
issuer and pair fingerprints independently before accepting or archiving a
manifest. The verifier uses local input files and makes no Studio calls.

With the package already installed, run:

```sh
osuite receipt verify --file receipt.hybrid.json --keys trust.json --require-hybrid
```

A successful result includes `"verified": true` and `"profile": "hybrid-v1"`.
The command exits 1 when verification fails. For an older Basic Receipt, use
the original file and its independently obtained Studio digest:

```sh
osuite receipt verify --file receipt.json --digest "$TRUSTED_STUDIO_DIGEST"
```

This checks the exact original file bytes. For an older signed native receipt,
pass `--keys` with a JSON object containing the trusted Ed25519 PIN as
`{"proof":"<SPKI PEM or base64 DER>"}`. A single native receipt check verifies
Studio issuance and statement integrity. For independent runtime and resource
owner evidence and range completeness, verify the entire native package.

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
[vector recipes](receipt-vectors.json) specify the input, mutations and expected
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
