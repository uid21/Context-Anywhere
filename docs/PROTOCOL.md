# Compatible service protocol

AI Bridge sends HTTPS requests to the endpoint entered by the user. Every request includes `Authorization: Bearer <write token>`.

## Health check

`GET /health`

Any `2xx` response is treated as successful.

## Additional REST datasets

The existing endpoint serves the default mirror. A separately configured source uses the base URL `https://<worker>/datasets/<id>` and appends the same REST paths, including `/health`, `/sync/manifest`, `/note`, `/asset`, `/assets`, `/recent` and `/search`. For example, `GET /datasets/work/note?path=Inbox%2Ftoday.md` reads the `work` copy. Its health response includes `"dataset":"work"`.

1. Choose a stable ID matching `[a-z][a-z0-9_]{0,31}`. The name `default` is reserved. Set the nonsecret Worker variable `MIRROR_DATASETS` to a JSON object such as `{"work":"AI_MIRROR","archive":"AI_MIRROR_ARCHIVE"}`. Both a JSON binding and its serialized text form are supported.
2. Bind each selected bucket in the same deployment. Use `AI_MIRROR` to share the default bucket. For a dedicated bucket, add an R2 binding such as `AI_MIRROR_ARCHIVE`. Additional binding names must match `AI_MIRROR_[A-Z][A-Z0-9_]*`. The server derives the physical prefix `datasets/<id>/` for every additional source, including those on dedicated buckets. Existing default mirror keys retain their original paths. Changing an ID or pointing its binding at a new bucket changes which objects are visible. Move the matching prefix and rebuild its search index when migrating data.
3. Set two distinct Worker secrets per source using its uppercase ID, for example `DATASET_WORK_READ_KEY` and `DATASET_WORK_WRITE_TOKEN`. Generate unique credentials for each role and source. Use the read credential for retrieval and the write credential for sync. Missing or overlapping credentials disable the affected source. Rotating a secret takes effect when the updated Worker version receives traffic.
4. Call `GET /datasets/<id>/health` with the source's bearer credential. A 401 also covers unconfigured IDs, unavailable bindings and conflicting credentials. Confirm both sources can store different content at the same note path before importing.

OAuth consent, existing MCP grants and the read-password recovery exchange serve the default mirror. Additional source credentials are managed in Worker secrets and an operator's own password store. A source request cannot select a binding by name or initiate recovery. Keep the source configuration, custom R2 bindings and their secrets when updating the Worker manually. See the optional blocks in `worker/wrangler.example.toml`.

With a D1 `MIRROR_INDEX` binding, use the source write credential to rebuild after moving data. Send `POST /datasets/<id>/admin/index/backfill?restart=1` once. If the response has `done: false`, keep posting to the same path without the query string until `done: true`.

## Conditional sync manifests

`GET /sync/manifest` returns the existing JSON representation. On a D1-enabled deployment, a stable response includes an opaque `ETag`. A client that still has that representation can send the ETag verbatim in `If-None-Match`. A matching response is HTTP 304 with an empty body. This check reads D1 and skips all four R2 prefix listings. Cache the representation and validator together for the same endpoint, dataset and credentials. Replace both on a 200 and discard the old validator when that response omits an ETag.

Every actual note or attachment change registers its writer in D1 before changing R2. Finishing the change rotates the dataset revision and closes its writer in one D1 transaction. Concurrent or interrupted writes and temporarily unavailable version information cause a full R2 read. The Worker issues a validator for that read only when the revision is stable throughout. A matched attachment check, unchanged content or failed R2 write precondition preserves the revision.

Use the Worker as the writer for indexed mirror data. Direct R2 edits and writes from a legacy deployment bypass D1. For bulk imports or rollbacks through a legacy writer, pause sync clients, complete the off-path writes, drain outstanding Worker requests and rebuild before resuming clients. Use the same procedure if an interrupted request leaves its write registration behind. Authenticate with the dataset write token and send `POST /admin/manifest/rebuild` with `X-Mirror-Writers-Drained: 1`. Prefix the route with `/datasets/<id>` for a named source. Each call rotates the validator and retires at most 64 registrations. Repeat until `done: true`. The header confirms that the operator has drained writers. For direct changes to notes, also run the search index backfill.

## Search and recent-note indexes

Bind a D1 database as `MIRROR_INDEX` to enable an incremental index. D1 stores a lowercase search copy of eligible Markdown, paths and timestamps. Every record belongs to one dataset. Give this database the same access protection as the mirror bucket. The Worker creates its schema on first use.

For the default mirror, send `POST /admin/index/backfill` with the write bearer token. Repeat until the JSON response contains `"done": true`. For an additional source, use the same route below its dataset base URL with its own write token. Initialize each dataset separately, including an empty one. Each response reports the number of paths processed in that request. The cursor is saved in D1, so an interrupted operator can repeat the request. The default page size is eight. Add `?limit=1` for one path per request on a constrained deployment. During initial indexing or a rebuild, existing search and recent-note reads continue through R2.

After direct bucket changes, a bucket migration, or a rollback to a Worker that predates indexing, start one pass with `?restart=1`, then omit `restart` on subsequent calls. The pass also revisits indexed paths missing from the bucket and removes their search copies. Only writes through the indexed Worker incrementally register new paths and terms. Query results always use the selected dataset's current R2 object. New names or terms written outside the Worker can require a rebuild before discovery.

Queries of three or more Unicode characters use a trigram full-text index for the body. Shorter queries scan the dataset's indexed text in D1. Both support literal, case-insensitive substrings, including single Chinese characters. The path check covers partial names. The Worker fetches matching candidates to verify and return the original Markdown snippet. Recent-note reads verify candidate timestamps with R2 HEAD. Exact attachment manifests use HEAD for the referenced files. For older clients with unresolved Markdown links, attachment lookup can still list the asset prefix to disambiguate filenames.

The Worker splits normal search copies into overlapping chunks. Notes exceeding 1,048,576 lowercase UTF-16 units remain live search candidates and can add one R2 read per search. Large candidates use a streaming search, except queries containing Greek sigma forms σ or ς, which require whole-string Unicode lowercase context. Large reads for these queries, note uploads and direct note retrieval retain the existing Worker's whole-body memory limits. R2 operation counts omit D1 work, including scans for short terms, indexing and rebuilds. D1 charges depend on rows read and written and storage.

Before a note mutation, D1 records the path as pending. The R2 note or deletion marker carries the write receipt, so a retry, later overwrite or rebuild can retire completed operations even if the original Worker stopped before its final D1 transaction. Pending paths are verified directly against R2. A process killed before leaving any R2 receipt can leave a conservative candidate for that path.

## Notes

`PUT /note` with JSON:

```json
{
  "path": "Daily/2026-08-29.md",
  "content": "Markdown text",
  "mtime": 1787961600000
}
```

With attachment sync enabled, a note writer can submit `attachmentPaths`, the exact vault-relative paths resolved by its source application. A matching list is authoritative for this note's attachment listing, binary uploads and hash checks. An empty array explicitly declares no attachments. An omitted field preserves the current relation for unchanged content. Changed content with no list uses legacy Markdown resolution. Legacy matching considers existing attachments and, for a write, the proposed destination. Ambiguous unqualified filenames are not sufficient to select a destination.

The service publishes a complete relation with the note. A successful relation-only update preserves the note's content version and modification time. Previously stored hash-matching relation indexes remain readable. A missing or damaged explicitly published index produces a retryable error; resubmitting the note with its paths repairs it. Access credentials, paths, MIME types, sizes and PDF frontmatter permission are checked separately. Removing a note or one of its references does not delete the shared attachment. An authorized direct read by path remains possible until the asset is explicitly deleted.

`DELETE /note?path=<vault-relative-path>` removes a note. A `404` response is accepted as already removed.

## Attachments

`PUT /asset?path=<attachment-path>&note=<note-path>` sends the raw file bytes. The request includes the attachment MIME type as `Content-Type` and its modification time as `X-Mirror-Mtime`.

Repeating a valid upload with the same content and MIME type returns the existing version and `unchanged: true`. The source note must still reference the attachment. Version, timestamp, tombstone and PDF opt-in checks also apply to repeats.

A writer that has already uploaded a file can send an empty `POST` to the same URL with the same content type and sync headers plus `X-Mirror-Check-Hash` (lowercase hexadecimal SHA-256). A `200` response with the matching hash and `unchanged: true` confirms the file without transferring its bytes. A `412` response with `bodyRequired: true` and a version asks the client to upload the bytes using that version as its base. A `409` indicates a conflict. An older Worker can return `404` or `405` for the probe, in which case the client uses its ordinary PUT.

`DELETE /asset?path=<vault-relative-path>` removes an attachment. A `404` response is accepted as already removed.

The service must validate tokens, paths, MIME types, and size limits independently. Never trust a client-side filter as the only security boundary.

## Context Anywhere Worker read passwords

Slot 1 uses `MIRROR_READ_KEY`. Later slots use `MIRROR_READ_KEY_N`, where N is a JavaScript safe integer of 2 or higher written without leading zeros. Slot numbers may have gaps. Either REST Bearer authentication or the OAuth consent form accepts an active read password. OAuth grants remain in the deployment's OAuth KV. A password change affects future consent and direct REST access.

Authenticated `GET /health` reports `readKeySyncVersion: 1`. A read password also receives its own numeric `readKeySlot`. For compatibility with older installers, `readKeySlots: 2` marks support for a second slot. It does not describe the number of configured passwords.

### Account recovery exchange

The setup program keeps a P-256 recovery private key in account-private management storage. The mirror Worker receives only the corresponding public key. The fixed R2 object is `__context_anywhere/read-keys-v1.json`, outside the note, asset and tombstone prefixes. Its only credential payload is encrypted. The account integration must verify the deployment identity, bucket and Worker origin before initiating the exchange.

1. Generate a random 32-byte nonce and encode it as unpadded base64url. Write the challenge below to the fixed R2 object through the account's management API. `nonceHash` is lowercase hex SHA-256 of the ASCII nonce. `publicKey` is the uncompressed 65-byte P-256 public point in unpadded base64url. Set `expiresAt` to an epoch timestamp in milliseconds within the next five minutes. Set `workerVersionId` to the active deployment version to pin the response during rollout.

   ```json
   { "version": 1, "state": "challenge", "nonceHash": "<hash>", "publicKey": "<recipient public key>", "expiresAt": 1800000000000, "workerVersionId": "<active version>" }
   ```

2. Send `POST /admin/read-keys/sync` with the nonce in `X-Context-Anywhere-Challenge` and an empty body. An upload Bearer credential can also trigger synchronization for the recipient already registered through the control plane. The HTTP response contains only `ok`. A 403 rejects the credential or nonce. A 409 indicates an unavailable, stale or conflicting enrollment. Retry with a fresh challenge after checking the current deployment.
3. Read the R2 object through the control plane. Check `version: 1`, `state: "ready"`, `nonceHash`, `recipientPublicKey` and the expected `workerVersionId`. Decode `publicKey` as the Worker's ephemeral P-256 public point. Derive a 256-bit AES-GCM key using ECDH and the recipient private key. Decrypt `ciphertext` with the 12-byte `iv`, a 128-bit authentication tag and UTF-8 additional data equal to `context-anywhere/read-keys/v1/` followed by `nonceHash`. The IV and ciphertext with appended tag use unpadded base64url. The UTF-8 plaintext has the shape `{"version":1,"keys":[{"slot":17,"value":"…"}]}`. Empty slots are omitted. If a read password equals the upload credential, the Worker refuses to publish the snapshot.

The Worker uses an R2 ETag precondition when replacing the object. A competing challenge cannot be overwritten by a delayed reply. After enrollment, successful REST or authenticated MCP requests also check for a newer Worker version in the background, at most once per minute per active isolate and version. The `CF_VERSION_METADATA` binding supplies the version ID and creation time. Older versions cannot roll back a newer envelope. A deliberate rollback can be confirmed with a fresh version-pinned challenge. During idle periods the previous encrypted snapshot stays in R2 until a request triggers synchronization. This workflow uses no cron trigger.
