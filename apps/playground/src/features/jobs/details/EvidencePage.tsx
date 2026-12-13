import type { Cursor } from "@effect-jobs/playground-contracts/Jobs"
import { Button } from "../../../ui/Primitives.js"
import { useFormAtom } from "../FormAtoms.js"

export type ReadPage<Page> = (cursor: Cursor, done: (page: Page | null) => void) => void

// Keep one continuation in the mounted inspection, never in the JobDetail DTO,
// URL or return anchor. A keyed unmount revokes writes from late responses.
export function useEvidencePage<Page extends { readonly nextCursor: Cursor | null }>(
  first: Page,
  read: ReadPage<Page> | undefined,
  label: string
) {
  const [current, setCurrent] = useFormAtom<Page | undefined>(undefined)
  const [status, setStatus] = useFormAtom<"idle" | "loading" | "failed">("idle")
  const page = current ?? first
  const cursor = page.nextCursor
  const loading = status === "loading"

  return {
    page,
    controls: (
      <>
        {status === "failed" && <span role="status">Could not load {label}. Retry or refresh the job.</span>}
        {current && (
          <Button
            disabled={loading}
            onClick={() => {
              setCurrent(undefined)
              setStatus("idle")
            }}
          >
            First {label}
          </Button>
        )}
        {cursor && read && (
          <Button
            disabled={loading}
            onClick={() => {
              setStatus("loading")

              read(cursor, (result) => {
                if (result) {
                  setCurrent(result)
                }

                setStatus(result ? "idle" : "failed")
              })
            }}
          >
            {loading ? "Loading…" : `Next ${label}`}
          </Button>
        )}
        {cursor && !read && <span>More {label} available</span>}
      </>
    )
  }
}
