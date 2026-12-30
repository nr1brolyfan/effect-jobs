export type JobState = "Awaiting request" | "Queued" | "Running" | "Retrying" | "Succeeded"
export const frames = [
  ["Queued", "Awaiting request", "Awaiting request", "Awaiting request"],
  ["Running:0", "Queued", "Awaiting request", "Awaiting request"],
  ["Running:0", "Running:1", "Awaiting request", "Awaiting request"],
  ["Running:0", "Running:1", "Queued", "Queued"],
  ["Succeeded", "Retrying", "Queued", "Queued"],
  ["Succeeded", "Retrying", "Running:0", "Running:1"],
  ["Succeeded", "Retrying", "Running:0", "Running:1"],
  ["Succeeded", "Retrying", "Succeeded", "Running:1"],
  ["Succeeded", "Retrying", "Succeeded", "Succeeded"],
  ["Succeeded", "Running:0", "Succeeded", "Succeeded"],
  ["Succeeded", "Running:0", "Succeeded", "Succeeded"],
  ["Succeeded", "Succeeded", "Succeeded", "Succeeded"]
] as const
export const explanations = {
  "Awaiting request": "The next synthetic request has not arrived. No job has been submitted.",
  Queued: "The job is persisted. A free worker slot can claim it when it is due.",
  Running:
    "A worker is executing the handler. The worker owns durable finalization; the handler does not acknowledge its own job.",
  Retrying:
    "Report 02 has a confirmed retryable failure. Its first persisted policy allows another attempt after the stored delay. This is not an unknown outcome.",
  Succeeded:
    "The worker has confirmed completion. Retention bounds how long the producer identity can prevent duplicate production."
}

export type FrameValue = (typeof frames)[number][number]

const states: Record<FrameValue, JobState> = {
  "Awaiting request": "Awaiting request",
  Queued: "Queued",
  "Running:0": "Running",
  "Running:1": "Running",
  Retrying: "Retrying",
  Succeeded: "Succeeded"
}

export const stateOf = (value: FrameValue): JobState => states[value]
