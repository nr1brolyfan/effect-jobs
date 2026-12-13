import type * as Read from "../server/read/HttpRead.js"

export const reads: ReadonlyMap<string, Parameters<typeof Read.handle>[2]> = new Map([
  ["/api/demo/jobs", "list"],
  ["/api/demo/jobs/detail", "detail"],
  ["/api/demo/jobs/problems", "problems"],
  ["/api/demo/jobs/history", "history"],
  ["/api/demo/jobs/related", "related"]
])
