// One reading order for the custom sidebar and Starlight's previous/next links.
const guide = (label: string, slug: string) => ({ label, link: `/docs/${slug}` })

export const guides = [
  {
    label: "Introduction",
    items: [
      guide("Why background jobs?", "start/why-background-jobs"),
      guide("Local playground", "playground")
    ]
  },
  {
    label: "Job model",
    items: [
      guide("Contracts & runs", "concepts/model"),
      guide("Catalogs & handlers", "concepts/handlers"),
      guide("Payloads & versioning", "concepts/payloads"),
      guide("Lifecycle & outcomes", "concepts/lifecycle"),
      guide("API design decisions", "concepts/api-design-decisions")
    ]
  },
  {
    label: "Storage",
    items: [
      guide("Transactions", "persistence/transactions"),
      guide("Deduplication", "persistence/deduplication"),
      guide("PostgreSQL & migrations", "persistence/postgresql"),
      guide("Using Drizzle", "persistence/drizzle"),
      guide("Bun SQLite", "persistence/sqlite")
    ]
  },
  {
    label: "Execution",
    items: [
      guide("Running workers", "execution/workers"),
      guide("Retries & failure outcomes", "execution/retries"),
      guide("Crash recovery", "execution/recovery"),
      guide("Repeatable jobs", "execution/repeatable-jobs"),
      guide("Parent–child flows", "execution/flows"),
      guide("Effect Workflow", "execution/workflow")
    ]
  },
  {
    label: "Deployment",
    items: [
      guide("Choose a deployment", "deployment"),
      guide("Node.js / Bun + PostgreSQL", "deployment/postgresql"),
      guide("Cloudflare + PostgreSQL", "deployment/cloudflare-postgresql"),
      guide("Cloudflare + DO SQLite", "deployment/cloudflare-sqlite")
    ]
  },
  {
    label: "Operations",
    items: [
      guide("Build an admin dashboard", "operations/dashboard"),
      guide("Observability", "operations/telemetry"),
      guide("Troubleshooting", "operations/troubleshooting"),
      guide("Production checklist", "operations/production-checklist")
    ]
  },
  {
    label: "Interactive labs",
    items: [
      guide("Job states & failure outcomes", "deep-dives/job-states"),
      guide("Durable retries, step by step", "deep-dives/durable-retries"),
      guide("Worker limits & throughput", "deep-dives/worker-limits"),
      guide("Leases & heartbeats", "deep-dives/budgets"),
      guide("Migrations & rolling upgrades", "deep-dives/migrations"),
      guide("Payload encryption", "deep-dives/encryption")
    ]
  }
]
