// Build-time source-file FFI: snippets are never separately maintained copies.
import { readFile, realpath } from "node:fs/promises"
import { resolve, relative, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"

export const extractRegion = (source: string, region?: string) => {
  if (region === undefined) {
    return source
  }

  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(region)) {
    throw new Error("Invalid example region")
  }

  const lines = source.replaceAll("\r\n", "\n").split("\n")
  const start = "// #region " + region
  const end = "// #endregion " + region
  const starts = lines.flatMap((line, index) => (line.trim() === start ? [index] : []))
  const ends = lines.flatMap((line, index) => (line.trim() === end ? [index] : []))

  const [first] = starts
  const [last] = ends

  if (
    first === undefined ||
    last === undefined ||
    starts.length !== 1 ||
    ends.length !== 1 ||
    last <= first
  ) {
    throw new Error("Example region must have one ordered matching marker pair: " + region)
  }

  return lines.slice(first + 1, last).join("\n")
}

export const extractExample = async (sourcePath: string, region?: string, examplesDirectory?: URL) => {
  if (typeof sourcePath !== "string" || !sourcePath.endsWith(".ts") || isAbsolute(sourcePath)) {
    throw new Error("Example sourcePath must be a relative TypeScript path")
  }

  if (examplesDirectory === undefined) {
    throw new Error("Example root is required")
  }

  const root = await realpath(fileURLToPath(examplesDirectory))
  const file = await realpath(resolve(root, sourcePath))
  const local = relative(root, file)

  if (local === ".." || local.startsWith("../") || isAbsolute(local)) {
    throw new Error("Example sourcePath escapes examples/docs")
  }

  return extractRegion(await readFile(file, "utf8"), region)
}

// Longest common subsequence keeps unchanged lines unmarked, including repeats.
// Both stages come from checked canonical regions; no display-only source copy.
export const addedLines = (before: string, after: string) => {
  const previous = before.split("\n")
  const current = after.split("\n")
  const lengths: Uint32Array[] = []
  const lengthAt = (i: number, j: number) => lengths[i]?.[j] ?? 0

  for (let i = previous.length - 1; i >= 0; i--) {
    const row = new Uint32Array(current.length)
    lengths[i] = row

    for (let j = current.length - 1; j >= 0; j--) {
      row[j] =
        previous[i] === current[j]
          ? 1 + lengthAt(i + 1, j + 1)
          : Math.max(lengthAt(i + 1, j), lengthAt(i, j + 1))
    }
  }

  const unchanged = new Set<number>()
  let i = 0
  let j = 0

  while (i < previous.length && j < current.length) {
    if (previous[i] === current[j]) {
      unchanged.add(j++)
      i++
    } else if (lengthAt(i + 1, j) >= lengthAt(i, j + 1)) {
      i++
    } else {
      j++
    }
  }

  return current.flatMap((line, index) => (unchanged.has(index) || !line.trim() ? [] : [index + 1]))
}
