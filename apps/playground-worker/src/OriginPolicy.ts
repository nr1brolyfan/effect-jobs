import * as Array from "effect/Array"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as String from "effect/String"

export interface Config {
  readonly configuredOrigin: string
  readonly localPreview: boolean
}

export interface Policy {
  readonly resolve: (requestOrigin: string) => string | undefined
  readonly matches: (requestOrigin: string, suppliedOrigin: string | null) => boolean
}

// URL is a throwing platform parser. Bound its input and retain only canonical
// origins: credentials, paths, whitespace and normalized host spellings fail closed.
const parse = (origin: string) =>
  Option.some(origin).pipe(
    Option.filter((value) => value.length > 0 && value.length <= 4096),
    Option.flatMap(Option.liftThrowable((value: string) => new URL(value))),
    Option.filter((url) => url.origin === origin && !String.includes(url.hostname, "*") && url.port !== "0")
  )

export const make = (props: Config): Policy => {
  const allowed = Option.match(parse(props.configuredOrigin), {
    onNone: () => [],
    onSome: (url) =>
      Match.value(url.protocol).pipe(
        Match.when(
          (protocol) =>
            protocol === "http:" &&
            props.localPreview &&
            url.port !== "" &&
            (url.hostname === "localhost" || url.hostname === "127.0.0.1"),
          () => [`http://localhost:${url.port}`, `http://127.0.0.1:${url.port}`]
        ),
        Match.when(
          (protocol) => protocol === "https:" && !props.localPreview,
          () => [props.configuredOrigin]
        ),
        Match.orElse(() => [])
      )
  })

  const resolve = (requestOrigin: string) =>
    Option.getOrUndefined(Array.findFirst(allowed, (origin) => origin === requestOrigin))

  const matches: Policy["matches"] = (requestOrigin, suppliedOrigin) =>
    resolve(requestOrigin) !== undefined && suppliedOrigin === requestOrigin

  return {
    resolve,
    matches
  }
}
