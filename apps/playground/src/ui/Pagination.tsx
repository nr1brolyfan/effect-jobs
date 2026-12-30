// Adapted from shadcn-cssinjs (MIT); see Primitives.LICENSE and Primitives.md.
import * as stylex from "@stylexjs/stylex"
import * as Arr from "effect/Array"
import * as Bool from "effect/Boolean"
import * as Num from "effect/Number"
import { Fragment } from "react"
import { styles } from "./Pagination.stylex.ts"
import { Button, Icon } from "./Primitives.tsx"

export interface PaginationProps {
  readonly current: number
  readonly pages: ReadonlyArray<number>
  readonly hasPrevious: boolean
  readonly hasNext: boolean
  readonly disabled?: boolean
  readonly busy?: boolean
  readonly onPage: (page: number) => void
  readonly onFirst: () => void
  readonly onPrevious: () => void
  readonly onNext: () => void
}

export function Pagination(props: PaginationProps) {
  const {
    current,
    pages,
    hasPrevious,
    hasNext,
    disabled = false,
    busy = false,
    onPage,
    onFirst,
    onPrevious,
    onNext
  } = props

  const navigate = (action: () => void) => () =>
    Bool.match(disabled || busy, { onTrue: () => undefined, onFalse: action })

  const known = Arr.sort(new Set(pages), Num.Order)
  const index = known.indexOf(current)

  // Omit only entries that actually exist in known cursor history. Numeric gaps
  // alone never imply that unknown pages can be reached.
  const visible = Arr.filter(
    Arr.map(known, (page, index) => ({ page, index })),
    ({ index: i }) => i === 0 || i === known.length - 1 || Math.abs(i - index) <= 1
  )

  return (
    <nav {...stylex.props(styles.root)} aria-label="Pagination" aria-busy={busy}>
      <ul {...stylex.props(styles.list)}>
        <li>
          <Button
            disabled={disabled || !hasPrevious || !known.includes(1)}
            aria-disabled={busy || undefined}
            onClick={navigate(onFirst)}
            aria-label="First page"
          >
            First
          </Button>
        </li>
        <li>
          <Button
            disabled={disabled || !hasPrevious}
            aria-disabled={busy || undefined}
            onClick={navigate(onPrevious)}
            aria-label="Previous page"
          >
            <span {...stylex.props(styles.previous)}>
              <Icon name="chevron" size={16} />
            </span>
            Previous
          </Button>
        </li>
        {Arr.map(visible, (item, v) => {
          const previous = visible[v - 1]

          return (
            <Fragment key={item.page}>
              {previous && item.index > previous.index + 1 && (
                <li>
                  <span {...stylex.props(styles.ellipsis)} aria-label="More pages">
                    …
                  </span>
                </li>
              )}
              <li>
                <Button
                  {...Bool.match(item.page === current, {
                    onTrue: () => ({ variant: "primary", "aria-current": "page" }) as const,
                    onFalse: () => ({ variant: "ghost" }) as const
                  })}
                  disabled={disabled}
                  aria-label={`Page ${item.page}`}
                  onClick={() =>
                    Bool.match(disabled, { onFalse: () => onPage(item.page), onTrue: () => undefined })
                  }
                >
                  {item.page}
                </Button>
              </li>
            </Fragment>
          )
        })}
        <li>
          <Button
            disabled={disabled || !hasNext}
            aria-disabled={busy || undefined}
            onClick={navigate(onNext)}
            aria-label="Next page"
          >
            Next
            <Icon name="chevron" size={16} />
          </Button>
        </li>
      </ul>
    </nav>
  )
}
