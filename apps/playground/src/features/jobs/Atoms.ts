import {
  JobDetail,
  JobPage,
  JobProblemPage,
  sameFilters,
  type JobFilters,
  type JobProblemRow,
  type JobStats,
  type ListJobs
} from "@effect-jobs/playground-contracts/Jobs"
/* oxlint-disable effecttsgo/unstable-api-usage -- Owner-selected Atom API is pinned to Effect 4.0.0. */
import {
  JobOperatorCommand,
  JobOperatorResult,
  type JobOperatorAction
} from "@effect-jobs/playground-contracts/Operators"
import {
  JobRepairCommand,
  JobRepairResult,
  JobResolutionCommand,
  JobResolutionResult
} from "@effect-jobs/playground-contracts/Repairs"
import { SandboxView, type SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import {
  ResetResult,
  ScenarioCommand,
  ScenarioResult,
  type ReceiptRequest,
  type ScenarioId
} from "@effect-jobs/playground-contracts/Scenarios"
import { PlaygroundError, type PublicErrorCode } from "@effect-jobs/playground-contracts/Services"
import { Clock, Effect, Match, Schema } from "effect"
import type { JobId } from "effect-jobs/JobId"
import * as Atom from "effect/reactivity/Atom"
import * as AtomRegistry from "effect/reactivity/AtomRegistry"
import { JobsClient } from "./Adapter.js"
import type { JobReturnContext } from "./details/Navigation.js"
import * as OperatorEligibility from "./OperatorEligibility.js"

export type Connection = "loading" | "connected" | "reconnecting" | "stale" | "error"
export interface Query {
  readonly sandbox: SandboxRef
  readonly filters: JobFilters
  readonly pageNumber: number
  readonly pageSize: 20 | 50
}
export interface Pagination {
  readonly total: number | undefined
  readonly pageCount: number | undefined
  readonly pages: ReadonlyArray<number>
  readonly current: number
  readonly hasPrevious: boolean
  readonly hasNext: boolean
}
export interface State {
  readonly sandbox: SandboxView
  readonly filters: JobFilters
  readonly cursor: string | undefined
  readonly pageNumber: number
  readonly page: JobPage | undefined
  readonly problemRows: ReadonlyArray<JobProblemRow> | undefined
  readonly stats: JobStats | undefined
  readonly loading: boolean
  readonly pageSize: 20 | 50
  readonly pagination: Pagination
  readonly displayedQuery: Query | undefined
  // False means retained rows belong to previous results, even after a failed read.
  readonly resultsCurrent: boolean
  readonly selected: JobId | undefined
  readonly detail: JobDetail | undefined
  readonly connection: Connection
  readonly error: PublicErrorCode | undefined
  readonly detailError: PublicErrorCode | undefined
  /** Latest unresolved prior generation only. Never retain a command or payload here. */
  readonly historical:
    | {
        readonly kind: "scenario" | "operator" | "repair" | "resolution"
        readonly request: ReceiptRequest
      }
    | undefined
  readonly pending:
    | { readonly kind: "scenario" | "reset"; readonly request: ReceiptRequest }
    | {
        readonly kind: "operator"
        readonly request: ReceiptRequest
        readonly command: JobOperatorCommand
      }
    | {
        readonly kind: "repair"
        readonly request: ReceiptRequest
        readonly command: JobRepairCommand
      }
    | {
        readonly kind: "resolution"
        readonly request: ReceiptRequest
        readonly command: JobResolutionCommand
      }
    | undefined
  readonly busy: boolean
  readonly notice: string
}

const sameRef = (a: SandboxRef, b: SandboxRef) => a.sandboxId === b.sandboxId && a.generation === b.generation

const redriveNotice = (source: JobId, successor: JobId) =>
  `Redrive acknowledged for ${source}. New job: ${successor}. Handler success is not confirmed.`

const decode =
  <S extends Schema.Top>(schema: S) =>
  (value: unknown) =>
    Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
      Effect.mapError(() => new PlaygroundError({ code: "unavailable" }))
    )

// Reads and command responses are finite. A timed-out command remains uncertain.
const bounded = <A>(operation: Effect.Effect<A, PlaygroundError>) =>
  operation.pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail(new PlaygroundError({ code: "unavailable" }))
    }),
    // Adapter defects use the same revision-guarded public failure path.
    Effect.catchDefect(() => Effect.fail(new PlaygroundError({ code: "unavailable" })))
  )

export const make = (initial: SandboxView, allowDemoRotation = false) => {
  const atoms = {
    sandbox: Atom.make(initial).pipe(Atom.keepAlive),
    filters: Atom.make<JobFilters>({}).pipe(Atom.keepAlive),
    cursor: Atom.make<string | undefined>(undefined).pipe(Atom.keepAlive),
    pageNumber: Atom.make(1).pipe(Atom.keepAlive),
    page: Atom.make<JobPage | undefined>(undefined).pipe(Atom.keepAlive),
    problemRows: Atom.make<ReadonlyArray<JobProblemRow> | undefined>(undefined).pipe(Atom.keepAlive),
    stats: Atom.make<JobStats | undefined>(undefined).pipe(Atom.keepAlive),
    pageSize: Atom.make<20 | 50>(20).pipe(Atom.keepAlive),
    displayedQuery: Atom.make<Query | undefined>(undefined).pipe(Atom.keepAlive),
    cursors: Atom.make<ReadonlyArray<string | undefined>>([undefined]).pipe(Atom.keepAlive),
    selected: Atom.make<JobId | undefined>(undefined).pipe(Atom.keepAlive),
    detail: Atom.make<JobDetail | undefined>(undefined).pipe(Atom.keepAlive),
    connection: Atom.make<Connection>("loading").pipe(Atom.keepAlive),
    error: Atom.make<PublicErrorCode | undefined>(undefined).pipe(Atom.keepAlive),
    detailError: Atom.make<PublicErrorCode | undefined>(undefined).pipe(Atom.keepAlive),
    pending: Atom.make<State["pending"]>(undefined).pipe(Atom.keepAlive),
    historical: Atom.make<State["historical"]>(undefined).pipe(Atom.keepAlive),
    busy: Atom.make(false).pipe(Atom.keepAlive),
    notice: Atom.make("").pipe(Atom.keepAlive),
    loading: Atom.make(false).pipe(Atom.keepAlive)
  }

  const registry = AtomRegistry.make()

  // Each view reads only its own dependencies. No projection subscribes to the
  // compatibility stateAtom, so detail/notice/transport updates spare the list.
  const views = {
    query: Atom.make((get) => {
      const sandbox = get(atoms.sandbox)
      const filters = get(atoms.filters)
      const pageNumber = get(atoms.pageNumber)
      const pageSize = get(atoms.pageSize)
      const displayedQuery = get(atoms.displayedQuery)

      return {
        sandbox,
        filters,
        cursor: get(atoms.cursor),
        pageNumber,
        pageSize,
        displayedQuery,
        resultsCurrent:
          displayedQuery !== undefined &&
          sameRef(displayedQuery.sandbox, sandbox.ref) &&
          displayedQuery.pageNumber === pageNumber &&
          displayedQuery.pageSize === pageSize &&
          sameFilters(displayedQuery.filters, filters)
      }
    }),
    list: Atom.make((get) => {
      const page = get(atoms.page)
      const displayedQuery = get(atoms.displayedQuery)
      const pageNumber = get(atoms.pageNumber)
      const cursors = get(atoms.cursors)

      return {
        page,
        problemRows: get(atoms.problemRows),
        loading: get(atoms.loading),
        pagination: {
          total: page?.filteredTotal,
          pageCount:
            page === undefined || displayedQuery === undefined
              ? undefined
              : Math.ceil(page.filteredTotal / displayedQuery.pageSize),
          pages: cursors.map((_, index) => index + 1),
          current: pageNumber,
          hasPrevious: pageNumber > 1,
          hasNext: pageNumber < cursors.length
        } satisfies Pagination
      }
    }),
    detail: Atom.make((get) => ({
      selected: get(atoms.selected),
      detail: get(atoms.detail),
      detailError: get(atoms.detailError)
    })),
    commands: Atom.make((get) => ({
      pending: get(atoms.pending),
      historical: get(atoms.historical),
      busy: get(atoms.busy),
      notice: get(atoms.notice)
    })),
    status: Atom.make((get) => ({
      connection: get(atoms.connection),
      error: get(atoms.error)
    }))
  }

  const stateAtom = Atom.make((get): State => ({
    ...get(views.query),
    ...get(views.list),
    ...get(views.detail),
    ...get(views.commands),
    ...get(views.status),
    stats: get(atoms.stats)
  }))

  const snapshot = () => registry.get(stateAtom)
  let listRevision = 0
  let activeReads = 0
  let transport: Connection | undefined
  let detailRevision = 0
  // Ordinary background detail reads must not fence historical command receipts.
  let selectionRevision = 0
  let activeDetail: { readonly jobId: JobId; readonly current: () => boolean } | undefined
  let disposed = false
  type Patch = Partial<Omit<State, "pagination" | "resultsCurrent">> & {
    readonly cursors?: ReadonlyArray<string | undefined>
  }

  const update = (patch: Patch) => {
    if (disposed) {
      return
    }

    // Batch keeps consumers from observing half-applied authority changes.
    Atom.batch(() => {
      const write = <K extends keyof typeof patch>(key: K) => {
        if (Object.hasOwn(patch, key)) {
          registry.set(atoms[key] as unknown as Atom.Writable<(typeof patch)[K]>, patch[key])
        }
      }

      write("sandbox")
      write("filters")
      write("cursor")
      write("pageNumber")
      write("page")
      write("stats")
      write("problemRows")
      write("loading")
      write("pageSize")
      write("displayedQuery")
      write("cursors")
      write("selected")
      write("detail")
      write("connection")
      write("error")
      write("detailError")
      write("pending")
      write("historical")
      write("busy")
      write("notice")
    })
  }

  const ensureRef = (ref: SandboxRef, expected: SandboxRef) =>
    sameRef(ref, expected) ? Effect.void : Effect.fail(new PlaygroundError({ code: "stale-generation" }))

  const clearScope: Patch = {
    page: undefined,
    problemRows: undefined,
    stats: undefined,
    displayedQuery: undefined,
    detail: undefined,
    selected: undefined,
    detailError: undefined,
    pending: undefined,
    historical: undefined,
    cursor: undefined,
    pageNumber: 1,
    cursors: [undefined]
  }

  const revoke = (patch: Patch) => {
    ++listRevision
    ++detailRevision
    ++selectionRevision
    update({ ...clearScope, loading: false, notice: "", ...patch })
  }

  const revokesAuthority = (code: PublicErrorCode) =>
    code === "sandbox-expired" || code === "stale-generation" || code === "not-found"

  const readDetail = (jobId: JobId, current: () => boolean): Effect.Effect<void, never, JobsClient> =>
    Effect.gen(function* () {
      if (disposed || !current()) {
        return
      }

      const client = yield* JobsClient
      const sandbox = snapshot().sandbox.ref

      if (activeDetail?.jobId === jobId && activeDetail.current()) {
        return
      }

      const previous = snapshot()

      if (previous.selected !== jobId) {
        ++selectionRevision
      }

      const revision = ++detailRevision
      const request = { jobId, current: () => revision === detailRevision && current() }
      activeDetail = request
      activeReads++

      update({
        selected: jobId,
        detail: previous.selected === jobId ? previous.detail : undefined,
        notice: previous.pending || previous.selected === jobId ? previous.notice : "",
        // Keep the recovery surface mounted until a retry finishes.
        detailError: previous.selected === jobId ? previous.detailError : undefined
      })

      yield* bounded(client.detail({ sandbox, jobId })).pipe(
        Effect.flatMap(decode(JobDetail)),
        Effect.flatMap((detail) => ensureRef(detail.sandbox, sandbox).pipe(Effect.as(detail))),
        Effect.flatMap((detail) =>
          detail.job.jobId === jobId
            ? Effect.succeed(detail)
            : Effect.fail(new PlaygroundError({ code: "unavailable" }))
        ),
        Effect.match({
          onFailure: (error) => {
            if (request.current()) {
              if (error.code === "sandbox-expired" || error.code === "stale-generation") {
                revoke({ connection: "error", error: error.code })
              } else {
                update({ detail: undefined, detailError: error.code })
              }
            }
          },
          onSuccess: (detail) => {
            if (request.current()) {
              update({ detail, detailError: undefined })
            }
          }
        }),
        Effect.ensuring(
          Effect.sync(() => {
            activeReads--

            if (activeDetail === request) {
              activeDetail = undefined
            }
          })
        )
      )
    })

  const select = (jobId: JobId) => readDetail(jobId, () => true)

  const read = (
    background: boolean,
    force = false,
    current: () => boolean = () => true
  ): Effect.Effect<void, never, JobsClient> =>
    Effect.gen(function* () {
      // A background read never steals ownership from any outstanding read.
      if (disposed || !current() || (background && !force && activeReads > 0)) {
        return
      }

      const client = yield* JobsClient
      const revision = ++listRevision
      // The live owner can invalidate during HTTP without changing list ownership.
      // Check its fence at each actual publication, before BrowserLive render.
      const isCurrent = () => revision === listRevision && current()
      activeReads++

      if (!background) {
        update({ loading: true })
      }

      yield* Effect.gen(function* () {
        const described = yield* bounded(client.describe()).pipe(
          Effect.flatMap(decode(SandboxView)),
          Effect.result
        )

        if (!isCurrent()) {
          return
        }

        const failRead = (error: PlaygroundError) => {
          if (revokesAuthority(error.code)) {
            revoke({ connection: "error", error: error.code })
          } else {
            update({
              connection: snapshot().page === undefined ? "error" : "stale",
              error: error.code
            })
          }
        }

        if (described._tag === "Failure") {
          failRead(described.failure)

          return
        }

        const sandbox = described.success
        const previous = snapshot()
        const sameSandbox = sandbox.ref.sandboxId === previous.sandbox.ref.sandboxId

        if (!sameSandbox && !allowDemoRotation) {
          revoke({ connection: "error", error: "not-found" })

          return
        }

        if (sameSandbox && sandbox.ref.generation < previous.sandbox.ref.generation) {
          revoke({ connection: "error", error: "stale-generation" })

          return
        }

        if (!sameRef(sandbox.ref, previous.sandbox.ref)) {
          // Keep this read as the current owner while fencing old details/history.
          ++detailRevision
          ++selectionRevision

          update({
            ...clearScope,
            sandbox,
            // Reset receipts can acknowledge history for this same sandbox.
            pending: sameSandbox && previous.pending?.kind === "reset" ? previous.pending : undefined,
            historical: !sameSandbox
              ? undefined
              : previous.pending && previous.pending.kind !== "reset"
                ? Object.freeze({
                    kind: previous.pending.kind,
                    request: previous.pending.request
                  })
                : previous.historical,
            notice: "Sandbox generation changed. Old data and selection were revoked; filters retained."
          })
        } else {
          update({ sandbox })
        }

        if (!isCurrent()) {
          return
        }

        let query: Query = {
          sandbox: sandbox.ref,
          filters: snapshot().filters,
          pageNumber: snapshot().pageNumber,
          pageSize: snapshot().pageSize
        }

        let request: ListJobs = {
          sandbox: sandbox.ref,
          filters: snapshot().filters,
          limit: query.pageSize,
          ...(snapshot().cursor === undefined ? {} : { cursor: snapshot().cursor })
        }

        let problemRows: ReadonlyArray<JobProblemRow> | undefined

        const fetchPage = (input: ListJobs) => {
          const problems = input.filters.resolution !== undefined || input.filters.needsAttention === true

          const operation = problems
            ? bounded(client.problems(input)).pipe(
                Effect.flatMap(decode(JobProblemPage)),
                Effect.map((result) => {
                  problemRows = result.items

                  // Display only genuine retained summaries; tombstones render separately.
                  return {
                    ...result,
                    items: result.items.flatMap((row) =>
                      row.representative === null ? [] : [row.representative]
                    )
                  }
                })
              )
            : bounded(client.list(input)).pipe(Effect.flatMap(decode(JobPage)))

          return operation.pipe(
            Effect.flatMap((page) => ensureRef(page.sandbox, input.sandbox).pipe(Effect.as(page))),
            Effect.flatMap((page) =>
              (problemRows?.length ?? page.items.length) <= input.limit
                ? Effect.succeed(page)
                : Effect.fail(new PlaygroundError({ code: "unavailable" }))
            )
          )
        }

        yield* fetchPage(request).pipe(
          Effect.flatMap((page) => {
            if (
              !isCurrent() ||
              query.pageNumber === 1 ||
              ((page.items.length > 0 || (problemRows?.length ?? 0) > 0) &&
                (query.pageNumber < Math.ceil(page.filteredTotal / query.pageSize) ||
                  (query.pageNumber === Math.ceil(page.filteredTotal / query.pageSize) &&
                    page.nextCursor === null)))
            ) {
              return Effect.succeed(page)
            }

            // Shrink can invalidate an anchor/history position. Restart once, bounded;
            // publish the normalized label and replacement together on success.
            query = { ...query, pageNumber: 1 }

            request = {
              sandbox: request.sandbox,
              filters: request.filters,
              limit: request.limit
            }

            return fetchPage(request)
          }),
          Effect.match({
            onFailure: (error) => {
              if (isCurrent()) {
                failRead(error)
              }
            },
            onSuccess: (page) => {
              if (isCurrent()) {
                const known =
                  query.pageNumber === 1 && snapshot().pageNumber !== 1
                    ? [undefined]
                    : registry.get(atoms.cursors)

                // If the next anchor changes, descendants from the old chain are invalid.
                const cursors =
                  page.nextCursor === null
                    ? known.slice(0, query.pageNumber)
                    : known[query.pageNumber] === page.nextCursor
                      ? known
                      : [...known.slice(0, query.pageNumber), page.nextCursor]

                update({
                  page,
                  problemRows,
                  pageNumber: query.pageNumber,
                  cursor: request.cursor,
                  stats: page.stats,
                  displayedQuery: query,
                  cursors: cursors.slice(0, Math.max(1, Math.ceil(page.filteredTotal / query.pageSize))),
                  connection: transport ?? "connected",
                  error: undefined
                })
              }
            }
          })
        )
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeReads--

            if (isCurrent() && !background) {
              update({ loading: false })
            }
          })
        )
      )

      const selected = disposed ? undefined : snapshot().selected

      if (
        isCurrent() &&
        snapshot().connection === "connected" &&
        selected !== undefined &&
        snapshot().detailError === undefined
      ) {
        yield* readDetail(selected, isCurrent)
      }
    })

  const refresh = read(false)
  const backgroundRefresh = read(true)

  const filter = (filters: JobFilters) =>
    Effect.gen(function* () {
      if (disposed) {
        return
      }

      update({ filters, cursor: undefined, pageNumber: 1, cursors: [undefined] })
      yield* refresh
    })

  const goTo = (pageNumber: number) =>
    Effect.gen(function* () {
      if (
        disposed ||
        !Number.isInteger(pageNumber) ||
        pageNumber < 1 ||
        pageNumber === snapshot().pageNumber ||
        pageNumber > registry.get(atoms.cursors).length
      ) {
        return
      }

      update({ cursor: registry.get(atoms.cursors)[pageNumber - 1], pageNumber })
      yield* refresh
    })

  const first = goTo(1)
  const previous = Effect.suspend(() => (snapshot().loading ? Effect.void : goTo(snapshot().pageNumber - 1)))
  const next = Effect.suspend(() => (snapshot().loading ? Effect.void : goTo(snapshot().pageNumber + 1)))

  const setPageSize = (pageSize: 20 | 50) =>
    Effect.gen(function* () {
      if (disposed || pageSize === snapshot().pageSize) {
        return
      }

      update({ pageSize, cursor: undefined, pageNumber: 1, cursors: [undefined] })
      yield* refresh
    })

  const ownsPending = (pending: NonNullable<State["pending"]>) => !disposed && snapshot().pending === pending

  const pendingFailure =
    (pending: NonNullable<State["pending"]>, notice: (code: PublicErrorCode) => string) =>
    <A, R>(operation: Effect.Effect<A, PlaygroundError, R>) =>
      operation.pipe(
        Effect.catchTags({
          PlaygroundError: (error) =>
            Effect.sync(() => {
              if (ownsPending(pending)) {
                update({ notice: notice(error.code) })
              }
            })
        })
      )

  const acknowledge = (notice: string) => {
    // Receipt facts are historical. Only a fresh read may publish execution state.
    ++listRevision
    ++detailRevision
    update({ pending: undefined, loading: false, notice })
  }

  const acceptScenario = (
    result: ScenarioResult,
    pending: Extract<NonNullable<State["pending"]>, { kind: "scenario" | "reset" }>
  ) =>
    Effect.gen(function* () {
      if (!ownsPending(pending)) {
        return
      }

      const request = pending.request
      yield* ensureRef(result.sandbox, request.sandbox)

      if (result.requestId !== request.requestId) {
        return yield* new PlaygroundError({ code: "unavailable" })
      }

      yield* Match.value(result).pipe(
        Match.tag("OutcomeUnknown", () =>
          Effect.sync(() =>
            update({
              notice: "Outcome unknown. Do not replay. Look up the exact request receipt."
            })
          )
        ),
        Match.tag("Committed", (result) =>
          Effect.gen(function* () {
            acknowledge(
              `Enqueue acknowledged for ${result.jobIds.length} job(s). Handler success is not confirmed.`
            )

            yield* refresh
          })
        ),
        Match.exhaustive
      )
    })

  const acceptReset = (
    result: ResetResult,
    pending: Extract<NonNullable<State["pending"]>, { kind: "scenario" | "reset" }>
  ) =>
    Effect.gen(function* () {
      if (!ownsPending(pending)) {
        return
      }

      const request = pending.request
      yield* ensureRef(result.previous, request.sandbox)

      if (result.requestId !== request.requestId) {
        return yield* new PlaygroundError({ code: "unavailable" })
      }

      yield* Match.value(result).pipe(
        Match.tag("OutcomeUnknown", () =>
          Effect.sync(() =>
            update({
              notice: "Reset outcome unknown. Do not replay. Look up the exact request receipt."
            })
          )
        ),
        Match.tag("Committed", (result) =>
          Effect.gen(function* () {
            if (result.current.generation <= snapshot().sandbox.ref.generation) {
              // This exact receipt acknowledges history, not newer sandbox authority.
              update({
                pending: undefined,
                notice: "Reset acknowledged. Current sandbox generation and data retained."
              })

              yield* refresh

              return
            }

            // Revoke displayed old data immediately, even if describe subsequently fails.
            revoke({
              sandbox: { ...snapshot().sandbox, ref: result.current },
              historical: snapshot().historical,
              notice:
                "New generation with starter jobs. Old jobs and receipts are retained; reset does not cancel running jobs."
            })

            yield* refresh
          })
        ),
        Match.exhaustive
      )
    })

  const exclusive = <E, R>(operation: Effect.Effect<void, E, R>) =>
    Effect.suspend(() => {
      if (disposed || snapshot().busy) {
        return Effect.void
      }

      update({ busy: true })

      return operation.pipe(Effect.ensuring(Effect.sync(() => update({ busy: false }))))
    })

  const command = (kind: "scenario" | "reset", requestId: string, scenario: ScenarioId, count: number) =>
    exclusive(
      Effect.gen(function* () {
        const state = snapshot()

        if (state.pending !== undefined || (state.error !== undefined && revokesAuthority(state.error))) {
          return
        }

        if (
          !(kind === "scenario"
            ? state.sandbox.capabilities.runScenario
            : state.sandbox.capabilities.resetSandbox)
        ) {
          update({ notice: "Capability unavailable. No command was sent." })

          return
        }

        if (disposed) {
          return
        }

        const client = yield* JobsClient

        const input = yield* Schema.decodeUnknownEffect(ScenarioCommand)({
          sandbox: state.sandbox.ref,
          requestId,
          scenario,
          count
        }).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))

        const request = Object.freeze({
          sandbox: Object.freeze({ ...input.sandbox }),
          requestId: input.requestId
        })

        const pending = Object.freeze({ kind, request })
        update({ pending, notice: "Sending one request…" })

        yield* Match.value(kind).pipe(
          Match.when("scenario", () =>
            bounded(client.run(input)).pipe(
              Effect.flatMap(decode(ScenarioResult)),
              Effect.flatMap((result) => acceptScenario(result, pending))
            )
          ),
          Match.when("reset", () =>
            bounded(client.reset(request)).pipe(
              Effect.flatMap(decode(ResetResult)),
              Effect.flatMap((result) => acceptReset(result, pending))
            )
          ),
          Match.exhaustive,
          pendingFailure(
            pending,
            (code) => `Command not confirmed (${code}). Do not replay; reconcile the exact receipt.`
          )
        )
      }).pipe(
        Effect.catchTags({
          PlaygroundError: (error) =>
            Effect.sync(() => {
              update({ notice: `Command unavailable: ${error.code}.` })
            })
        })
      )
    )

  const acceptOperator = (
    result: JobOperatorResult,
    pending: Extract<NonNullable<State["pending"]>, { kind: "operator" }>
  ) =>
    Effect.gen(function* () {
      if (!ownsPending(pending) || !sameRef(snapshot().sandbox.ref, pending.request.sandbox)) {
        return
      }

      const command = pending.command
      yield* ensureRef(result.sandbox, command.sandbox)

      if (
        result.requestId !== command.requestId ||
        (result._tag !== "OutcomeUnknown" && result.action !== command.action) ||
        (result._tag === "Rejected" && result.jobId !== command.jobId) ||
        (result._tag === "Committed" &&
          (result.sourceJobId !== command.jobId ||
            result.sourceState !== command.expectedState ||
            result.sourceLifecycleVersion !== command.expectedLifecycleVersion))
      ) {
        return yield* new PlaygroundError({ code: "unavailable" })
      }

      if (result._tag === "OutcomeUnknown") {
        update({
          notice: "Operator outcome unknown. Do not replay. Look up the exact request receipt."
        })

        return
      }

      acknowledge(
        result._tag === "Rejected"
          ? `Operator rejected for ${command.jobId}: ${result.reason}. No job was changed.`
          : result.action === "redrive"
            ? redriveNotice(command.jobId, result.resultJobId)
            : `${command.action === "cancel" ? "Cancellation" : "Retry"} acknowledged for ${command.jobId}.`
      )

      yield* read(true, true)
    })

  const operate = (
    action: JobOperatorAction,
    requestId: string,
    confirmDuplicateEffects = false,
    reviewed?: OperatorEligibility.Target
  ) =>
    exclusive(
      Effect.gen(function* () {
        const state = snapshot()

        if (
          disposed ||
          state.pending !== undefined ||
          state.detail === undefined ||
          state.selected !== state.detail.job.jobId ||
          (reviewed !== undefined && !OperatorEligibility.matches(reviewed, state.detail))
        ) {
          return
        }

        const available = OperatorEligibility.eligibility(
          state.detail,
          state.sandbox,
          yield* Clock.currentTimeMillis
        )

        const entry =
          action === "retry-now"
            ? available.retryNow
            : action === "cancel"
              ? available.cancel
              : available.redrive

        if (!entry.enabled) {
          update({ notice: OperatorEligibility.explanation(entry.reason) })

          return
        }

        const command = yield* Schema.decodeUnknownEffect(JobOperatorCommand)(
          {
            sandbox: state.sandbox.ref,
            requestId,
            jobId: state.detail.job.jobId,
            expectedState: state.detail.job.state,
            expectedLifecycleVersion: state.detail.job.lifecycleVersion,
            action,
            ...(action === "redrive" ? { confirmDuplicateEffects } : {})
          },
          { onExcessProperty: "error" }
        ).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))

        const pending = Object.freeze({
          kind: "operator" as const,
          command: Object.freeze({
            ...command,
            sandbox: Object.freeze({ ...command.sandbox })
          }),
          request: Object.freeze({
            sandbox: Object.freeze({ ...command.sandbox }),
            requestId: command.requestId
          })
        })

        const revision = selectionRevision
        update({ pending, notice: "Sending one operator request…" })
        const client = yield* JobsClient

        yield* bounded(client.operate(pending.command)).pipe(
          Effect.flatMap(decode(JobOperatorResult)),
          Effect.flatMap((result) => {
            if (revision === selectionRevision) {
              return acceptOperator(result, pending)
            }

            return Effect.sync(() => {
              if (ownsPending(pending)) {
                update({
                  notice: "Selection changed. Check the original receipt before taking another action."
                })
              }
            })
          }),
          pendingFailure(
            pending,
            (code) => `Operator not confirmed (${code}). Do not replay; look up the exact receipt.`
          )
        )
      }).pipe(
        Effect.catchTags({
          PlaygroundError: (error) =>
            Effect.sync(() => {
              update({
                notice: `Operator unavailable: ${error.code}. No command was sent.`
              })
            })
        })
      )
    )

  const acceptRepair = (
    result: JobRepairResult | JobResolutionResult,
    pending: Extract<NonNullable<State["pending"]>, { kind: "repair" | "resolution" }>
  ) =>
    Effect.gen(function* () {
      if (!ownsPending(pending) || !sameRef(snapshot().sandbox.ref, pending.request.sandbox)) {
        return
      }

      yield* ensureRef(result.sandbox, pending.request.sandbox)

      if (result.requestId !== pending.request.requestId) {
        return yield* new PlaygroundError({ code: "unavailable" })
      }

      if (result._tag === "OutcomeUnknown") {
        update({
          notice: "Outcome unknown. Only the exact receipt may reconcile this command."
        })

        return
      }

      if (pending.kind === "repair") {
        if (
          (result._tag === "Rejected" && (!("jobId" in result) || result.jobId !== pending.command.jobId)) ||
          (result._tag === "Committed" &&
            (!("sourceJobId" in result) ||
              result.sourceJobId !== pending.command.jobId ||
              result.action !== pending.command.action ||
              result.sourceState !== pending.command.expectedState ||
              result.sourceLifecycleVersion !== pending.command.expectedLifecycleVersion))
        ) {
          return yield* new PlaygroundError({ code: "unavailable" })
        }
      } else if (
        (result._tag === "Rejected" &&
          (!("rootJobId" in result) || result.rootJobId !== pending.command.rootJobId)) ||
        (result._tag === "Committed" && result.problem.rootJobId !== pending.command.rootJobId)
      ) {
        return yield* new PlaygroundError({ code: "unavailable" })
      }

      const target = pending.kind === "repair" ? pending.command.jobId : pending.command.rootJobId

      acknowledge(
        result._tag === "Rejected"
          ? `Request rejected for ${target}: ${result.reason}.`
          : "resultJobId" in result
            ? redriveNotice(target, result.resultJobId)
            : `Resolution recorded for ${target}. The original execution state is unchanged.`
      )

      yield* read(true, true)
    })

  const repairCommand = (input: JobRepairCommand | JobResolutionCommand) =>
    exclusive(
      Effect.gen(function* () {
        const state = snapshot()

        if (
          state.pending !== undefined ||
          state.detail === undefined ||
          state.selected !== state.detail.job.jobId ||
          state.sandbox.expiresAt <= (yield* Clock.currentTimeMillis) ||
          allowDemoRotation
        ) {
          return
        }

        const repair = "jobId" in input

        if (
          !sameRef(input.sandbox, state.sandbox.ref) ||
          (repair
            ? input.jobId !== state.detail.job.jobId
            : input.rootJobId !== state.detail.problem?.rootJobId)
        ) {
          return
        }

        // The registry owns definitive identity. Snapshot validated JSON before the first yield to transport.
        const requestId = crypto.randomUUID()

        const command = repair
          ? yield* Schema.decodeUnknownEffect(JobRepairCommand)(
              { ...input, requestId },
              { onExcessProperty: "error" }
            ).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))
          : yield* Schema.decodeUnknownEffect(JobResolutionCommand)(
              { ...input, requestId },
              { onExcessProperty: "error" }
            ).pipe(Effect.mapError(() => new PlaygroundError({ code: "invalid-request" })))

        const freeze = (value: unknown): void => {
          if (value !== null && typeof value === "object") {
            Object.values(value).forEach(freeze)
            Object.freeze(value)
          }
        }

        const snapshotCommand = structuredClone(command)
        freeze(snapshotCommand)
        const request = Object.freeze({ sandbox: snapshotCommand.sandbox, requestId })

        const pending: Extract<NonNullable<State["pending"]>, { kind: "repair" | "resolution" }> = repair
          ? { kind: "repair", request, command: snapshotCommand as JobRepairCommand }
          : {
              kind: "resolution",
              request,
              command: snapshotCommand as JobResolutionCommand
            }

        Object.freeze(pending)
        update({ pending, notice: "Sending one guarded request…" })
        const client = yield* JobsClient

        yield* Match.value(pending).pipe(
          Match.when({ kind: "repair" }, (pending) =>
            bounded(client.repair(pending.command)).pipe(
              Effect.flatMap(decode(JobRepairResult)),
              Effect.flatMap((result) => acceptRepair(result, pending))
            )
          ),
          Match.when({ kind: "resolution" }, (pending) =>
            bounded(client.resolve(pending.command)).pipe(
              Effect.flatMap(decode(JobResolutionResult)),
              Effect.flatMap((result) => acceptRepair(result, pending))
            )
          ),
          Match.exhaustive,
          pendingFailure(
            pending,
            (code) => `Request not confirmed (${code}). Check its exact receipt; do not replay.`
          )
        )
      }).pipe(
        Effect.catchTags({
          PlaygroundError: (error) =>
            Effect.sync(() => update({ notice: `Request unavailable: ${error.code}.` }))
        })
      )
    )

  const historicalReceipt = exclusive(
    Effect.gen(function* () {
      const historical = snapshot().historical

      if (!historical) {
        return
      }

      const client = yield* JobsClient
      const { request, kind } = historical

      const lookup = Match.value(kind).pipe(
        Match.when("scenario", () =>
          bounded(client.scenarioReceipt(request)).pipe(Effect.flatMap(decode(ScenarioResult)))
        ),
        Match.when("operator", () =>
          bounded(client.operatorReceipt(request)).pipe(Effect.flatMap(decode(JobOperatorResult)))
        ),
        Match.when("repair", () =>
          bounded(client.repairReceipt(request)).pipe(Effect.flatMap(decode(JobRepairResult)))
        ),
        Match.when("resolution", () =>
          bounded(client.resolutionReceipt(request)).pipe(Effect.flatMap(decode(JobResolutionResult)))
        ),
        Match.exhaustive
      )

      const result = yield* Effect.result<
        ScenarioResult | JobOperatorResult | JobRepairResult | JobResolutionResult,
        PlaygroundError,
        never
      >(lookup)

      if (disposed || snapshot().historical !== historical) {
        return
      }

      if (
        result._tag === "Failure" ||
        result.success.requestId !== request.requestId ||
        !sameRef(result.success.sandbox, request.sandbox) ||
        result.success._tag === "OutcomeUnknown"
      ) {
        update({
          notice: "Historical outcome unknown. Do not replay. Check the exact receipt again."
        })

        return
      }

      update({
        historical: undefined,
        notice: `Historical ${kind} request: ${result.success._tag}. Current jobs are unchanged.`
      })
    })
  )

  const receipt = exclusive(
    Effect.gen(function* () {
      const pending = snapshot().pending

      if (pending === undefined) {
        return
      }

      if (disposed) {
        return
      }

      const client = yield* JobsClient

      yield* Match.value(pending).pipe(
        Match.when({ kind: "repair" }, (pending) =>
          bounded(client.repairReceipt(pending.request)).pipe(
            Effect.flatMap(decode(JobRepairResult)),
            Effect.flatMap((result) => acceptRepair(result, pending))
          )
        ),
        Match.when({ kind: "resolution" }, (pending) =>
          bounded(client.resolutionReceipt(pending.request)).pipe(
            Effect.flatMap(decode(JobResolutionResult)),
            Effect.flatMap((result) => acceptRepair(result, pending))
          )
        ),
        Match.when({ kind: "operator" }, (pending) =>
          bounded(client.operatorReceipt(pending.request)).pipe(
            Effect.flatMap(decode(JobOperatorResult)),
            Effect.flatMap((result) => acceptOperator(result, pending))
          )
        ),
        Match.when({ kind: "scenario" }, (pending) =>
          bounded(client.scenarioReceipt(pending.request)).pipe(
            Effect.flatMap(decode(ScenarioResult)),
            Effect.flatMap((result) => acceptScenario(result, pending))
          )
        ),
        Match.when({ kind: "reset" }, (pending) =>
          bounded(client.resetReceipt(pending.request)).pipe(
            Effect.flatMap(decode(ResetResult)),
            Effect.flatMap((result) => acceptReset(result, pending))
          )
        ),
        Match.exhaustive,
        pendingFailure(pending, (code) => `Receipt lookup: ${code}. Absence does not authorize replay.`)
      )
    })
  )

  return {
    atoms,
    registry,
    stateAtom,
    views,
    snapshot,
    reading: () => !disposed && activeReads > 0,
    refresh,
    backgroundRefresh,
    backgroundRefreshWhen: (current: () => boolean) => read(true, false, current),
    filter,
    first,
    next,
    previous,
    goTo,
    setPageSize,
    select,
    command,
    operate,
    repair: repairCommand,
    receipt,
    historicalReceipt,
    restore: (context: JobReturnContext | null, notice: string) => {
      ++listRevision
      ++detailRevision
      const current = snapshot()

      update({
        filters: context?.filters ?? {},
        pageSize: context?.pageSize === 50 ? 50 : 20,
        pageNumber: context?.pageNumber ?? 1,
        cursors: context?.cursors ?? [undefined],
        cursor: context?.cursors[(context?.pageNumber ?? 1) - 1],
        notice: current.pending ? current.notice : notice,
        loading: false,
        page: undefined,
        displayedQuery: undefined,
        problemRows: undefined
      })
    },
    closeDetail: () => {
      ++detailRevision
      ++selectionRevision
      update({ selected: undefined, detail: undefined, detailError: undefined })
    },
    revokeAuthority: (code: "sandbox-expired" | "stale-generation") => {
      revoke({ connection: "error", error: code })
    },
    connection: (connection: Connection) => {
      if (connection === "connected" || connection === "reconnecting") {
        transport = connection
      }

      if (snapshot().error === undefined) {
        update({ connection })
      }
    },
    dispose: () => {
      disposed = true
      ++listRevision
      ++detailRevision
      ++selectionRevision
      registry.dispose()
    }
  }
}
