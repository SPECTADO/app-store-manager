---
spoor_id: c70a3b5e-9367-4e8c-883a-499ab696a45d
---
# ADR-0003: Store credentials encrypted at rest and write-only

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** security, secrets

## Context

Each Apple team is connected with an App Store Connect API key (Issuer ID, Key ID, `.p8`
private key). Each Google Play developer account is connected with a service account JSON.
Either secret lets its holder release apps. The database file may be copied for backups.

## Decision

We will encrypt every store secret with AES-256-GCM using a 32-byte master key supplied via
the `STORE_MANAGER_MASTER_KEY` environment variable, storing nonce, ciphertext and tag per
record. The UI never reveals a stored secret: after entry only the label, Key ID, Issuer ID
or service account email are shown. A secret can be replaced or the account deleted, nothing
else. Decryption happens only inside the store adapters at call time.

## Consequences

- A leaked database file is useless without the master key, which is never stored in it.
- Losing the master key means re-entering every store secret; document this in the README.
- Key rotation is "replace the secret", no in-place re-encryption tooling in v1.

## Alternatives considered

- **Plain text in SQLite** — simplest, but any backup copy becomes a release credential.
- **Encrypted but viewable by admins** — convenience not worth widening the exposure.
- **External secret manager (Vault, cloud KMS)** — more infrastructure than this tool warrants.
