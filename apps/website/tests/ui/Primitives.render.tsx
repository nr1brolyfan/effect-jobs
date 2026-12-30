import "../../../playground/src/styles/Jobs.css"
import * as Boolean from "effect/Boolean"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import { useRef, useState } from "react"
// Synthetic component fixture; no API, identity, or private data.
import { createRoot } from "react-dom/client"
import { Pagination } from "../../../playground/src/ui/Pagination.tsx"
import * as Popover from "../../../playground/src/ui/Popover.tsx"
import {
  Button,
  Panel,
  TabsRoot,
  TabsList,
  TabsTab,
  TabsPanel
} from "../../../playground/src/ui/Primitives.tsx"

function Fixture() {
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const tab = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [vertical, setVertical] = useState(false)
  const [value, setValue] = useState("all")
  const [activations, setActivations] = useState(0)
  const [submits, setSubmits] = useState(0)
  const [disabledClicks, setDisabledClicks] = useState(0)
  const [current, setCurrent] = useState(2)
  const [loading, setLoading] = useState(false)
  const [lastAction, setLastAction] = useState("none")

  return (
    <Panel ref={panel} aria-label="Primitive fixture">
      <h1>Shared job controls</h1>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          setSubmits(submits + 1)
        }}
      >
        <Button
          ref={button}
          id="native-button"
          name="operation"
          value="inspect"
          className="caller-button"
          style={{ marginBottom: 8 }}
          onClick={() =>
            setLastAction(
              Boolean.match(button.current?.tagName === "BUTTON" && panel.current?.tagName === "SECTION", {
                onTrue: () => "refs passed",
                onFalse: () => "refs failed"
              })
            )
          }
        >
          Native action
        </Button>
        <Button type="submit">Submit</Button>
        <Button type="reset">Reset</Button>
        <Button disabled onClick={() => setDisabledClicks(disabledClicks + 1)}>
          Disabled action
        </Button>
        <label>
          Native input
          <input name="input" defaultValue="original" />
        </label>
      </form>
      <p>
        Submits: <span id="submits">{submits}</span>; disabled clicks:{" "}
        <span id="disabled-clicks">{disabledClicks}</span>
      </p>
      <Button onClick={() => setVertical(!vertical)}>Toggle tabs orientation</Button>
      <TabsRoot
        orientation={Boolean.match(vertical, {
          onTrue: () => "vertical" as const,
          onFalse: () => "horizontal" as const
        })}
        value={value}
        onValueChange={(next: unknown) => {
          Option.match(Option.liftPredicate(Predicate.isString)(next), {
            onNone: () => {
              // oxlint-disable-next-line effect-jobs/no-throw -- React must surface an invalid tab value synchronously to Playwright's pageerror listener.
              throw new Error("Expected a string tab value")
            },
            onSome: (value) => {
              setValue(value)
              setActivations(activations + 1)
            }
          })
        }}
      >
        <TabsList aria-label="Job state">
          <TabsTab value="all" count={120}>
            All jobs
          </TabsTab>
          <TabsTab value="dead" disabled>
            Dead
          </TabsTab>
          <TabsTab value="pending" count={32} ref={tab}>
            Pending
          </TabsTab>
        </TabsList>
        <TabsPanel value="all">
          <p>All job results</p>
        </TabsPanel>
        <TabsPanel value="dead">
          <p>Dead results</p>
        </TabsPanel>
        <TabsPanel value="pending">
          <p>Pending results</p>
        </TabsPanel>
      </TabsRoot>
      <p>
        Tab activations: <span id="activations">{activations}</span>
      </p>
      <Popover.Root>
        <Popover.Trigger ref={trigger}>Exact timestamp</Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner>
            <Popover.Popup ref={popup}>
              <Popover.Title>Timestamp details</Popover.Title>
              <Popover.Description>Local and UTC timestamp, synthetic fixture.</Popover.Description>
              <p>2026-10-12 16:00:01 Europe/Warsaw · UTC 14:00:01</p>
              <Popover.Close
                onClick={() =>
                  setLastAction(
                    Boolean.match(trigger.current?.tagName === "BUTTON" && popup.current?.tagName === "DIV", {
                      onTrue: () => "popover refs passed",
                      onFalse: () => "popover refs failed"
                    })
                  )
                }
              >
                Close timestamp
              </Popover.Close>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      <Button onClick={() => setLoading(!loading)}>Toggle loading</Button>
      <Pagination
        current={current}
        pages={[1, 2, 3, 4, 5, 6, 7, 8, 9]}
        hasPrevious={current > 1}
        hasNext={current < 9}
        disabled={loading}
        busy={loading}
        onPage={(page) => {
          setCurrent(page)
          setLastAction(`page ${page}`)
        }}
        onFirst={() => {
          setCurrent(1)
          setLastAction("first")
        }}
        onPrevious={() => {
          setCurrent(current - 1)
          setLastAction("previous")
        }}
        onNext={() => {
          setCurrent(current + 1)
          setLastAction("next")
        }}
      />
      <div aria-label="Sparse known history">
        <Pagination
          current={3}
          pages={[1, 3, 9]}
          hasPrevious={false}
          hasNext={false}
          onPage={(page) => setLastAction(`sparse ${page}`)}
          onFirst={() => setLastAction("sparse first")}
          onPrevious={() => setLastAction("sparse previous")}
          onNext={() => setLastAction("sparse next")}
        />
      </div>
      <p role="status" id="action">
        {lastAction}
      </p>
    </Panel>
  )
}

Option.match(Option.fromNullishOr(document.getElementById("fixture")), {
  onNone: () => undefined,
  onSome: (root) => createRoot(root).render(<Fixture />)
})
