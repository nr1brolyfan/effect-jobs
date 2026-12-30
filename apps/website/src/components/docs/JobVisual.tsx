import { RegistryProvider, useAtom } from "@effect/atom-react"
import * as stylex from "@stylexjs/stylex"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Atom from "effect/reactivity/Atom"
import { Braces, Database, Bot, Mail, FileText, ReceiptText, AppWindow } from "lucide-react"
import { createElement, useId, useRef } from "react"
import { useVisibility } from "../illustrations/Playback.js"
import { registerPlaybackHost } from "../illustrations/PlaybackHost.js"
import { useGeometry, connectionMap } from "./VisualGeometry.js"
import { maximum, presentation, descriptions, type Variant, type Outcome } from "./VisualState.js"
import { styles } from "./VisualStyles.js"
registerPlaybackHost("job-visual")
interface Props {
  readonly variant: Variant
}

const playbackAtom = Atom.make<{ step: number; mode: Outcome; playing: boolean; revision: number }>({
  step: 0,
  mode: "commit",
  playing: false,
  revision: 0
})

const icons = {
  client: AppWindow,
  api: Braces,
  database: Database,
  worker: Bot,
  email: Mail,
  invoice: FileText,
  order: ReceiptText
}

const classes = (names: ReadonlyArray<string | undefined>) =>
  Array.join(
    Array.filter(names, (name): name is string => name !== undefined && name !== ""),
    " "
  )

const captions = {
  overview: "The customer gets a response after commit, without waiting for email.",
  transaction: "Commit saves both records. Confirmed rollback saves neither.",
  handoff: "Confirmation and invoice creation are independent. Invoice creation submits delivery."
}

function Icon(props: { readonly name: keyof typeof icons }) {
  const Component = icons[props.name]

  return (
    <Component
      className={`jv-icon ${stylex.props(styles.icon, props.name === "database" && styles.databaseIcon).className ?? ""}`}
      size={28}
      strokeWidth={1.5}
      aria-hidden="true"
    />
  )
}

function Illustration(props: Props) {
  const root = useRef<HTMLElement>(null)
  const [playback, setPlayback] = useAtom(playbackAtom)

  const reset = (mode: Outcome) =>
    setPlayback((current) => ({
      step: 0,
      mode,
      playing: false,
      revision: current.revision + 1
    }))

  const environment = useVisibility(
    root,
    () => reset("commit"),
    () =>
      setPlayback((current) => ({
        ...current,
        playing: false,
        revision: current.revision + 1
      }))
  )

  const isOverview = props.variant === "overview"
  const isTransaction = props.variant === "transaction"
  const isHandoff = props.variant === "handoff"
  const marker = `jv-arrow-${useId()}`

  // Render meaningful final output on the server; start interactive playback after hydration.
  const view = presentation(
    props.variant,
    Boolean.match(environment.ready, { onTrue: () => playback.step, onFalse: () => maximum(props.variant) }),
    playback.mode
  )

  const connections = connectionMap[props.variant]
  const enabled = props.variant !== "transaction" || playback.mode !== "rollback"

  const step = () =>
    setPlayback((current) => ({
      ...current,
      step: Math.min(maximum(props.variant), current.step + 1),
      playing: false
    }))

  const toggle = () =>
    setPlayback((current) => ({
      ...current,
      step: Boolean.match(current.step === maximum(props.variant), {
        onTrue: () => 0,
        onFalse: () => current.step
      }),
      playing: !current.playing
    }))

  useGeometry(
    root,
    connections,
    {
      step: playback.step,
      revision: playback.revision,
      enabled,
      running: playback.playing && environment.visible && !environment.reduced
    },
    () =>
      setPlayback((current) => {
        const next = Math.min(maximum(props.variant), current.step + 1)

        return { ...current, step: next, playing: next < maximum(props.variant) }
      })
  )

  const displayedStep = Boolean.match(environment.ready, {
    onTrue: () => String(playback.step),
    onFalse: () => "final"
  })

  return createElement(
    "job-visual",
    {
      ref: root,
      ...stylex.props(styles.element),
      "data-job-visual": props.variant,
      "data-step": displayedStep,
      "data-playing": String(playback.playing && !environment.reduced),
      "data-outcome": playback.mode
    },
    <figure
      className={classes(["jv", stylex.props(styles.figure).className])}
      aria-label={descriptions[props.variant]}
    >
      {props.variant === "transaction" && (
        <div
          className={classes(["jv-modes", stylex.props(styles.modes).className])}
          role="group"
          aria-label="Transaction outcome"
          hidden={!environment.ready}
        >
          <button
            {...stylex.props(styles.element3, (playback.mode === "commit") === true && styles.modesSelected)}
            type="button"
            data-mode="commit"
            onClick={() => reset("commit")}
            aria-pressed={playback.mode === "commit"}
          >
            Commit
          </button>
          <button
            {...stylex.props(
              styles.element3,
              (playback.mode === "rollback") === true && styles.modesSelected
            )}
            type="button"
            data-mode="rollback"
            onClick={() => reset("rollback")}
            aria-pressed={playback.mode === "rollback"}
          >
            Roll back
          </button>
        </div>
      )}
      <div
        className={classes([
          `jv-stage jv-${props.variant}`,
          stylex.props(
            styles.stage,
            isTransaction && styles.transactionSelected,
            isHandoff && styles.handoffSelected,
            isHandoff && styles.handoffSelected2,
            isTransaction && styles.transactionSelected2
          ).className
        ])}
      >
        <svg className={classes(["jv-wires", stylex.props(styles.wires).className])} aria-hidden="true">
          <defs>
            <marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
              <path d="M0 0 7 3.5 0 7" fill="none" stroke="context-stroke" strokeWidth="1" />
            </marker>
          </defs>
          {Array.map(connections, (connection) => {
            const width = Math.max(44, connection.label.length * 6 + 12)

            return (
              <g key={connection.id}>
                <path
                  className={classes(["jv-wire", stylex.props(styles.wire).className])}
                  data-connection={connection.id}
                  data-active={enabled && playback.step >= connection.at}
                  stroke={Boolean.match(enabled && playback.step >= connection.at, {
                    onTrue: () => connection.color,
                    onFalse: () => "#646b77"
                  })}
                  markerEnd={`url(#${marker})`}
                />
                <g className="jv-packet" data-packet={connection.id} opacity="0">
                  <rect
                    {...stylex.props(styles.packet)}
                    x={-width / 2}
                    y="-11"
                    width={width}
                    height="22"
                    rx="4"
                    fill="#131519"
                    strokeWidth="1.2"
                    stroke={connection.color}
                  />
                  <text {...stylex.props(styles.packet2)} fill={connection.color}>
                    {connection.label}
                  </text>
                </g>
              </g>
            )
          })}
        </svg>
        {props.variant === "overview" && (
          <>
            <div
              className={classes([
                "jv-node jv-client jv-blue",
                stylex.props(styles.database, view.nodes["client"] && styles.nodeSelected).className
              ])}
              data-node="client"
              data-active={view.nodes["client"] ?? false}
            >
              <Icon name="client" />
              <strong {...stylex.props(styles.element4)}>Browser</strong>
              <code {...stylex.props(styles.element5)}>POST /orders</code>
              <span
                className={classes([
                  "jv-status",
                  stylex.props(
                    styles.status,
                    ["201 Created", "Succeeded", "Sent", "Done"].includes(view.labels["response"] ?? "") ===
                      true && styles.checkSelected
                  ).className
                ])}
                data-label="response"
                data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                  view.labels["response"] ?? ""
                )}
              >
                {view.labels["response"]}
              </span>
            </div>
            <div
              className={classes([
                "jv-node jv-api jv-blue",
                stylex.props(styles.database, view.nodes["api"] && styles.nodeSelected).className
              ])}
              data-node="api"
              data-active={view.nodes["api"] ?? false}
            >
              <Icon name="api" />
              <strong {...stylex.props(styles.element4)}>Order API</strong>
              <span {...stylex.props(styles.status)} data-label="apiState">
                {view.labels["apiState"]}
              </span>
            </div>
            <div
              className={classes(["jv-database", stylex.props(styles.database2).className])}
              data-node="database"
              data-active={view.nodes["database"] ?? false}
            >
              <div className={classes(["jv-db-title", stylex.props(styles.dbTitle).className])}>
                <Icon name="database" />
                <strong {...stylex.props(styles.element4)}>PostgreSQL</strong>
              </div>
              <div className={classes(["jv-table", stylex.props(styles.table).className])}>
                <span {...stylex.props(styles.table2)}>orders</span>
                <div
                  className={classes([
                    "jv-row",
                    stylex.props(styles.row, (view.nodes["order"] ?? false) === true && styles.rowSelected)
                      .className
                  ])}
                  data-node="order"
                  data-active={view.nodes["order"] ?? false}
                >
                  <span
                    {...stylex.props(styles.element6)}
                    data-label="order"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["order"] ?? ""
                    )}
                  >
                    {view.labels["order"]}
                  </span>
                  <span
                    className={classes(["jv-check", stylex.props(styles.check).className])}
                    data-label="orderState"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["orderState"] ?? ""
                    )}
                  >
                    {view.labels["orderState"]}
                  </span>
                </div>
              </div>
              <div className={classes(["jv-table", stylex.props(styles.table3).className])}>
                <span {...stylex.props(styles.table2)}>jobs</span>
                <div
                  className={classes([
                    "jv-row jv-amber",
                    stylex.props(styles.row, (view.nodes["job"] ?? false) === true && styles.rowSelected)
                      .className
                  ])}
                  data-node="job"
                  data-active={view.nodes["job"] ?? false}
                >
                  <span {...stylex.props(styles.element6)}>Confirmation</span>
                  <span
                    className={classes([
                      "jv-status",
                      stylex.props(
                        styles.status2,
                        ["201 Created", "Succeeded", "Sent", "Done"].includes(
                          view.labels["jobState"] ?? ""
                        ) === true && styles.checkSelected,
                        isOverview && styles.rowSelected2
                      ).className
                    ])}
                    data-label="jobState"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["jobState"] ?? ""
                    )}
                  >
                    {view.labels["jobState"]}
                  </span>
                </div>
              </div>
            </div>
            <div
              className={classes([
                "jv-node jv-worker jv-purple",
                stylex.props(
                  styles.database3,
                  (view.nodes["worker"] ?? false) === true && styles.nodeSelected,
                  isOverview && styles.nodeSelected2
                ).className
              ])}
              data-node="worker"
              data-active={view.nodes["worker"] ?? false}
            >
              <Icon name="worker" />
              <strong {...stylex.props(styles.element4)}>Worker</strong>
              <span
                className={classes([
                  "jv-status",
                  stylex.props(
                    styles.status,
                    ["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["workerState"] ?? ""
                    ) === true && styles.checkSelected
                  ).className
                ])}
                data-label="workerState"
                data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                  view.labels["workerState"] ?? ""
                )}
              >
                {view.labels["workerState"]}
              </span>
            </div>
            <div
              className={classes([
                "jv-node jv-email jv-green",
                stylex.props(
                  styles.database4,
                  (view.nodes["email"] ?? false) === true && styles.nodeSelected,
                  isOverview && styles.nodeSelected2
                ).className
              ])}
              data-node="email"
              data-active={view.nodes["email"] ?? false}
            >
              <Icon name="email" />
              <strong {...stylex.props(styles.element4)}>Email</strong>
              <span
                className={classes([
                  "jv-status",
                  stylex.props(
                    styles.status,
                    ["201 Created", "Succeeded", "Sent", "Done"].includes(view.labels["emailState"] ?? "") ===
                      true && styles.checkSelected
                  ).className
                ])}
                data-label="emailState"
                data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                  view.labels["emailState"] ?? ""
                )}
              >
                {view.labels["emailState"]}
              </span>
            </div>
          </>
        )}
        {props.variant === "transaction" && (
          <>
            <div
              className={classes([
                "jv-database jv-transaction-box",
                stylex.props(styles.database5).className
              ])}
              data-node="transaction"
              data-active={view.nodes["transaction"] ?? false}
            >
              <div className={classes(["jv-db-title", stylex.props(styles.dbTitle).className])}>
                <Icon name="database" />
                <strong {...stylex.props(styles.element4)}>PostgreSQL</strong>
              </div>
              <div
                className={classes([
                  "jv-boundary",
                  stylex.props(
                    styles.boundary,
                    view.result === "commit" && styles.boundaryCommitSelected,
                    view.result === "rollback" && styles.boundaryRollbackSelected
                  ).className
                ])}
                data-node="boundary"
                data-active={view.nodes["boundary"] ?? false}
                data-result={view.result}
              >
                <div className={classes(["jv-boundary-title", stylex.props(styles.boundaryTitle).className])}>
                  <span {...stylex.props(styles.element6)}>Transaction</span>
                  <span
                    {...stylex.props(
                      styles.element6,
                      view.result === "commit" && styles.checkSelected,
                      view.result === "rollback" && styles.boundaryTitleRollbackSelected
                    )}
                    data-label="decision"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["decision"] ?? ""
                    )}
                  >
                    {view.labels["decision"]}
                  </span>
                </div>
                <div
                  className={classes([
                    "jv-row",
                    stylex.props(
                      styles.row,
                      (view.nodes["order"] ?? false) === true && styles.rowSelected,
                      view.result === "staged" &&
                        (view.nodes["order"] ?? false) === true &&
                        styles.rowStagedSelected
                    ).className
                  ])}
                  data-node="order"
                  data-active={view.nodes["order"] ?? false}
                >
                  <code {...stylex.props(styles.element5)}>orders</code>
                  <span
                    {...stylex.props(styles.element6)}
                    data-label="order"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["order"] ?? ""
                    )}
                  >
                    {view.labels["order"]}
                  </span>
                  <span
                    className={classes(["jv-check", stylex.props(styles.check).className])}
                    data-label="orderState"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["orderState"] ?? ""
                    )}
                  >
                    {view.labels["orderState"]}
                  </span>
                </div>
                <div
                  className={classes([
                    "jv-row jv-amber",
                    stylex.props(
                      styles.row2,
                      (view.nodes["job"] ?? false) === true && styles.rowSelected,
                      view.result === "staged" &&
                        (view.nodes["job"] ?? false) === true &&
                        styles.rowStagedSelected
                    ).className
                  ])}
                  data-node="job"
                  data-active={view.nodes["job"] ?? false}
                >
                  <code {...stylex.props(styles.element5)}>jobs</code>
                  <span
                    {...stylex.props(styles.element6)}
                    data-label="job"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["job"] ?? ""
                    )}
                  >
                    {view.labels["job"]}
                  </span>
                  <span
                    className={classes(["jv-check", stylex.props(styles.check).className])}
                    data-label="jobState"
                    data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["jobState"] ?? ""
                    )}
                  >
                    {view.labels["jobState"]}
                  </span>
                </div>
              </div>
            </div>
            <div
              className={classes([
                "jv-node jv-purple jv-transaction-worker",
                stylex.props(
                  styles.database6,
                  (view.nodes["worker"] ?? false) === true && styles.nodeSelected,
                  isOverview && styles.nodeSelected2
                ).className
              ])}
              data-node="worker"
              data-active={view.nodes["worker"] ?? false}
            >
              <Icon name="worker" />
              <strong {...stylex.props(styles.element4)}>Worker</strong>
              <span
                className={classes([
                  "jv-status",
                  stylex.props(
                    styles.status,
                    ["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["workerState"] ?? ""
                    ) === true && styles.checkSelected
                  ).className
                ])}
                data-label="workerState"
                data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                  view.labels["workerState"] ?? ""
                )}
              >
                {view.labels["workerState"]}
              </span>
            </div>
          </>
        )}
        {props.variant === "handoff" && (
          <>
            <div
              className={classes([
                "jv-node jv-origin jv-blue",
                stylex.props(
                  styles.database7,
                  (view.nodes["origin"] ?? false) === true && styles.nodeSelected,
                  isOverview && styles.nodeSelected2
                ).className
              ])}
              data-node="origin"
              data-active={view.nodes["origin"] ?? false}
            >
              <Icon name="order" />
              <strong {...stylex.props(styles.element4)}>Order #041</strong>
              <code {...stylex.props(styles.element5)}>order.place</code>
            </div>
            <div
              className={classes([
                "jv-node jv-confirmation jv-purple",
                stylex.props(
                  styles.database8,
                  (view.nodes["confirmation"] ?? false) === true && styles.nodeSelected,
                  isOverview && styles.nodeSelected2
                ).className
              ])}
              data-node="confirmation"
              data-active={view.nodes["confirmation"] ?? false}
            >
              <Icon name="email" />
              <strong {...stylex.props(styles.element4)}>Confirmation</strong>
              <span
                className={classes([
                  "jv-status",
                  stylex.props(
                    styles.status,
                    ["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["confirmationState"] ?? ""
                    ) === true && styles.checkSelected
                  ).className
                ])}
                data-label="confirmationState"
                data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                  view.labels["confirmationState"] ?? ""
                )}
              >
                {view.labels["confirmationState"]}
              </span>
            </div>
            <div
              className={classes([
                "jv-node jv-invoice jv-amber",
                stylex.props(
                  styles.database9,
                  (view.nodes["invoice"] ?? false) === true && styles.nodeSelected,
                  isOverview && styles.nodeSelected2
                ).className
              ])}
              data-node="invoice"
              data-active={view.nodes["invoice"] ?? false}
            >
              <Icon name="invoice" />
              <strong {...stylex.props(styles.element4)}>Create invoice</strong>
              <span
                className={classes([
                  "jv-status",
                  stylex.props(
                    styles.status,
                    ["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["invoiceState"] ?? ""
                    ) === true && styles.checkSelected
                  ).className
                ])}
                data-label="invoiceState"
                data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                  view.labels["invoiceState"] ?? ""
                )}
              >
                {view.labels["invoiceState"]}
              </span>
            </div>
            <div
              className={classes([
                "jv-node jv-delivery jv-green",
                stylex.props(
                  styles.database10,
                  (view.nodes["delivery"] ?? false) === true && styles.nodeSelected,
                  view.dim === true && styles.nodeSelected3,
                  isOverview && styles.nodeSelected2
                ).className
              ])}
              data-node="delivery"
              data-active={view.nodes["delivery"] ?? false}
              data-dim={view.dim}
            >
              <Icon name="email" />
              <strong {...stylex.props(styles.element4)}>Send invoice</strong>
              <span
                className={classes([
                  "jv-status",
                  stylex.props(
                    styles.status,
                    ["201 Created", "Succeeded", "Sent", "Done"].includes(
                      view.labels["deliveryState"] ?? ""
                    ) === true && styles.checkSelected
                  ).className
                ])}
                data-label="deliveryState"
                data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(
                  view.labels["deliveryState"] ?? ""
                )}
              >
                {view.labels["deliveryState"]}
              </span>
            </div>
          </>
        )}
      </div>
      <div
        className={classes(["jv-controls", stylex.props(styles.controls).className])}
        hidden={!environment.ready}
      >
        <span
          className={classes(["jv-progress", stylex.props(styles.progress).className])}
          role="status"
          aria-live="polite"
          data-label="progress"
          data-done={["201 Created", "Succeeded", "Sent", "Done"].includes(view.labels["progress"] ?? "")}
        >
          {view.labels["progress"]}
        </span>
        <div className={classes(["jv-buttons", stylex.props(styles.modes2).className])}>
          <button
            type="button"
            className={classes(["jv-step", stylex.props(styles.element7).className])}
            data-action="step"
            disabled={playback.step === maximum(props.variant)}
            onClick={step}
          >
            Step{" "}
            <span {...stylex.props(styles.element6)} aria-hidden="true">
              →
            </span>
          </button>
          <button
            type="button"
            className={classes(["jv-play", stylex.props(styles.element8).className])}
            data-action="play"
            disabled={environment.reduced}
            aria-pressed={playback.playing}
            onClick={toggle}
          >
            {Match.value({ playing: playback.playing, ended: playback.step === maximum(props.variant) }).pipe(
              Match.when({ playing: true }, () => "Pause"),
              Match.when({ ended: true }, () => "Replay"),
              Match.orElse(() => "Play")
            )}
          </button>
          <button
            type="button"
            className={classes(["jv-reset", stylex.props(styles.element9).className])}
            data-action="reset"
            onClick={() => reset(playback.mode)}
            aria-label="Reset illustration"
            title="Reset"
          >
            ↺
          </button>
        </div>
      </div>
      <p className={classes(["jv-static", stylex.props(styles.static).className])}>
        {captions[props.variant]}
      </p>
    </figure>
  )
}

export default function JobVisual(props: Props) {
  return (
    <RegistryProvider>
      <Illustration {...props} />
    </RegistryProvider>
  )
}
