const types = {
  postgres: { id: "bigserial primary key", time: "bigint", bool: "boolean", real: "double precision" },
  sqlite: { id: "integer primary key autoincrement", time: "integer", bool: "integer", real: "real" }
}

/**
 * Application-owned DDL. Keep each registered revision byte-stable.
 * The runtime neither installs this schema nor changes a connection's search path.
 */
export const initial = (dialect: "postgres" | "sqlite") => {
  const { id, time, bool, real } = types[dialect]

  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Preserve the registered initial schema and seed statements byte for byte.
  return Object.freeze([
    `create table ej_clock (singleton integer primary key check (singleton = 1))`,
    `insert into ej_clock (singleton) values (1)`,
    `create table ej_runs (
  sequence ${id},
  space text not null,
  id text not null,
  name text not null,
  version integer not null check (version > 0),
  dedup text,
  queue text not null,
  state text not null check (state in (
    'Scheduled','Queued','Running','Retrying','WaitingForChildren','PauseRequested','Paused',
    'CancelRequested','Succeeded','Failed','Defected','Cancelled','Expired'
  )),
  priority integer not null,
  created_at ${time} not null,
  updated_at ${time} not null,
  available_at ${time} not null,
  deadline ${time},
  lease_until ${time},
  owner text,
  generation ${time} not null,
  cleanup_at ${time},
  parent_id text,
  position integer,
  trigger_id text,
  revision ${time} not null check (revision > 0),
  routed ${bool} not null,
  fifo_key text,
  details text not null,
  payload text not null,
  projection text not null,
  unique(space, id),
  unique(space, name, version, dedup),
  unique(space, parent_id, position),
  foreign key(space, parent_id) references ej_runs(space, id) on delete cascade,
  check ((parent_id is null) = (position is null)),
  check ((lease_until is null) = (owner is null)),
  check (lease_until is null or state in ('Running','CancelRequested','PauseRequested')),
  check (cleanup_at is null or state in ('Succeeded','Failed','Defected','Cancelled','Expired'))
)`,
    `create index ej_catalog on ej_runs(space, name, version, routed, sequence)`,
    `create index ej_ready on ej_runs(space, priority desc, available_at, sequence)
where state in ('Queued','Scheduled','Retrying')`,
    `create index ej_lease on ej_runs(space, lease_until) where lease_until is not null`,
    `create index ej_deadline on ej_runs(space, deadline) where deadline is not null`,
    `create index ej_cleanup on ej_runs(space, cleanup_at) where cleanup_at is not null`,
    `create index ej_fifo on ej_runs(space, fifo_key, sequence) where fifo_key is not null`,
    `create index ej_occurrences on ej_runs(space, trigger_id, sequence) where trigger_id is not null`,
    `create index ej_page on ej_runs(space, sequence)`,
    `create table ej_events (
  space text not null, id text not null, cursor ${time} not null, body text not null,
  primary key (space, id, cursor),
  foreign key (space, id) references ej_runs(space, id) on delete cascade
)`,
    `create table ej_queues (space text not null, queue text not null, primary key (space, queue))`,
    `create table ej_meters (
  space text not null, id text not null, algorithm text not null, used ${real} not null check (used >= 0),
  last_at ${time} not null, stale_at ${time}, primary key (space, id)
)`,
    `create index ej_idle on ej_meters(space, stale_at) where stale_at is not null`,
    `create table ej_triggers (
  space text not null, id text not null, name text not null, version integer not null,
  due ${time}, paused ${bool} not null, body text not null, primary key (space, id)
)`,
    `create index ej_trigger_due on ej_triggers(space, paused, due)`,
    `create table ej_signals (
  space text not null, id text not null, token text not null, state text not null,
  primary key (space, id),
  foreign key (space, id) references ej_runs(space, id)
)`
  ])
}

/** Separate from run retention. A reservation is completed in the same commit as the command. */
const operations = (dialect: "postgres" | "sqlite") => {
  const { id } = types[dialect]

  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Preserve the registered operator receipt migration bytes.
  return [
    `create table ej_operations (
  sequence ${id},
  space text not null, request_key text not null, target text not null, body text,
  unique(space, request_key)
)`,
    `create index ej_operations_page on ej_operations(space, sequence)`,
    `create index ej_operations_target on ej_operations(space, target, sequence)`
  ]
}

const polling = {
  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Preserve the PostgreSQL polling indexes and their partial predicates.
  postgres: [
    `create index ej_route_page on ej_runs(space, sequence nulls first) where not routed`,
    `create index ej_route_time on ej_runs(space, created_at) where not routed`,
    `create index ej_available on ej_runs(space, available_at)
where routed and state in ('Queued','Scheduled','Retrying')`
  ],
  sqlite: []
}

export const migration = (dialect: "postgres" | "sqlite") =>
  // oxlint-disable-next-line effect-jobs/no-raw-sql -- Keep the registered migration sequence and requirements schema byte-stable.
  Object.freeze([
    ...initial(dialect),
    ...operations(dialect),
    `create index ej_observation on ej_runs(space, sequence) where cleanup_at is null`,
    `create table ej_requirements (
  space text not null, id text not null, meter text not null, capacity integer not null check (capacity > 0),
  primary key (space, id, meter),
  foreign key (space, id) references ej_runs(space, id) on delete cascade
)`,
    ...polling[dialect]
  ])
