# Serialize room snapshot writers

## Identity

A slug and the literal spelling of its UUIDv5 digest used to address the same
database row. Changing the hash would orphan existing rooms. The
[authority migration](../../supabase/migrations/20261212000000_room_authority.sql)
maps each exact external key to one unique internal UUID. The database
compares keys using C collation. A transaction takes an advisory lock on
the old UUID, locks the binding if present and allocates a fresh UUID when
a different key already owns that ID. Hash collisions on the advisory lock
can add waiting. The unique constraints enforce the actual identities.

The migration preserves existing row IDs and checks the old code and
default room name against the original key derivation. Non-v5 UUIDs
without a verified spelling use their canonical form. A v5 digest alone
cannot distinguish a renamed slug from a literal UUID. An unbound legacy
row remains readable through the earlier derivation. The first successful
claim binds it. Review ambiguous keys before starting gateways.

As the migration owner, identify unresolved rows with this query.

```sql
SELECT r.id, r.code, r.name
FROM public.rooms r
LEFT JOIN public.room_authorities a ON a.room_id = r.id
WHERE a.room_id IS NULL;
```

Use verified historical room links or cache records to establish the
original spelling. Supply the key and the corresponding existing UUID
as parameters in a transaction. Check for exactly one returned row.
Investigate conflicts before allowing traffic.

```sql
INSERT INTO public.room_authorities(room_key, room_id)
SELECT $1, id FROM public.rooms WHERE id = $2
RETURNING room_key, room_id;
```

If two keys already shared a row, the surviving snapshot alone cannot
reconstruct both histories. Retain backups and resolve the assignment
before opening either link.

## Claim and commit

A cache miss takes a per-key lease, checks the cache again and reads
the snapshot, version and database epoch. The local lease serializes
one process. The Redis lease lasts twelve seconds and has a random
owner token. A claim checks the observed epoch and version under lock
before incrementing the epoch. A concurrent save or claim invalidates
the read and the join retries on SQLSTATE `40001`. An empty reservation
can survive an interrupted join. Its next claimant must also advance
the epoch. Cache installation checks the Redis token in the same script
as the write. Only the holder can release the lease.

The epoch is a PostgreSQL bigint transported as decimal text. It stays
server-side. The random generation used by browsers and cache CAS has a
different purpose. It distinguishes timelines even when a restore repeats
a version or media run.

`commit_room_snapshot` takes the same lock as a claim. The order of
transactions establishes the following cases.

- A save commits first. A read of an earlier version fails its claim.
- A claim commits first. Every older epoch gets `retired`, even at a higher
  version and even before the new authority saves a snapshot.
- Within one epoch a higher version may advance the room. An exact replay
  returns `applied`. A lower version or divergent equal version returns
  `covered` and leaves the stored snapshot intact.

The older `sync_room_state(uuid,uuid,jsonb)` signature delegates to the
same checks. An untagged request cannot write a claimed room. The internal
projection writes the JSON, playlist and playback in the same transaction.
Playlist item IDs are globally unique. Checking ownership after the upsert
also detects another transaction winning an insert while this writer
waited. A mismatch aborts every change, including a new binding.

Use one shared live cache for a deployment. The epoch fences database
writers. It cannot keep two isolated Redis deployments from independently
accepting commands. See [the rollout procedure](../../README.md#durable-room-upgrades).
