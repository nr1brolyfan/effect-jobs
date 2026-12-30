// Short usage notes for exports without source JSDoc. The compiler owns all signatures.
const storage = {
  Database: "Drizzle operations required by the store, including transaction ownership.",
  layer: "Provide a store over an application-owned database.",
  make: "Construct a store service from an existing database.",
  migration: "Ordered SQL statements for the application migrator.",
  Options: "Configure the storage namespace and retention integration."
}

export const summaries: Record<string, Record<string, string>> = {
  Job: {
    children: "Return a plan that starts child runs and joins their results in input order.",
    Children: "A child plan returned by a parent handler.",
    ChildResult: "Tagged outcome of one child when collecting results.",
    Compiled: "Worker representation of a handler with resolved settings and input preparation.",
    Contract: "Job identity and schemas shared by clients and workers.",
    Current: "Access the current claim, report progress and check cancellation inside a handler.",
    Error: "Decoded domain error of a job.",
    Halted: "Signals that the current invocation should stop.",
    Handler: "Implementation bound to a specific contract and its required services.",
    HandlerError: "Domain errors and execution signals a handler can return.",
    Input: "Decoded input accepted by the handler.",
    Job: "Typed contract with submission, run lookup and handler construction.",
    make: "Declare a named job with input, success and error schemas.",
    Prepared: "Resolved execution policy and invocation for a claim.",
    Requirements: "Services needed to decode input and encode results or domain errors.",
    SubmitOptions: "Control submission identity, timing and scheduling.",
    Success: "Decoded result returned by a successful run."
  },
  Jobs: {
    AccessError: "Failures encountered when accessing a stored run.",
    add: "Extend a catalog with another contract.",
    Change: "An audited operator request with an optional revision check.",
    ChangeError: "Failures that can prevent an administrative change.",
    CleanupOptions: "Bound a cleanup pass and resume from a cursor.",
    CleanupReport: "Cleanup results and the cursor for the next page.",
    client: "Provide submission and read operations for one job or a catalog.",
    Client: "Service used by contracts and run handles to access storage.",
    ClientOptions: "Select the transaction mode for submissions.",
    Conflict: "An existing identity or revision conflicts with the request.",
    DiagnosticOptions: "Limit the scope of a queue observation.",
    Diagnostics:
      "Queue measurements at an Effect Clock timestamp. Check for truncation before interpreting counts.",
    drain: "Run one bounded pass of recovery, scheduling and execution.",
    DrainOptions: "Limit starts and set the time budget for a pass.",
    ExecutionError: "Failures accessing storage or maintaining ownership during execution.",
    Group: "A named catalog that associates contracts with their implementations.",
    Installation: "Handlers assembled for a catalog and their required services.",
    LeaseLost: "The worker can no longer write as the owner of the claim.",
    make: "Start an empty named catalog and extend it with add.",
    NotFound: "The requested record is absent from the current namespace.",
    Report: "Counts and timing observations from one worker pass.",
    RetryOptions: "Audited parameters for starting a linked successor.",
    run: "Poll continuously until interrupted or a worker operation fails.",
    Store: "Storage service shared by clients, workers and administration.",
    SubmitError: "Validation, identity or storage failures during submission.",
    TransactionRequired: "The operation lacks the required transaction context.",
    worker: "Install handlers and triggers for use by run or drain.",
    Worker: "Service that owns scheduling, claims and settlement.",
    WorkerOptions: "Configure worker capacity, polling and shutdown."
  },
  Run: {
    Address: "Job name, version and run ID together.",
    Event: "A recorded transition with its revision and attempt.",
    Failure: "Stored classification of a failed execution.",
    Filter: "Criteria for selecting runs in an administrative query.",
    Id: "Schema for a run identifier.",
    Of: "Infer the typed run handle from a job contract.",
    Progress: "Progress reported by the handler.",
    ReadError: "Possible access and validation failures when reading a run.",
    Reference: "A job name and contract version.",
    RetryReason: "Distinguish a transient failure from a retryable domain error.",
    Run: "Handle for reading status, following events, awaiting a result and controlling a run.",
    State: "All lifecycle states a run can occupy.",
    Status: "Snapshot of a run at a particular revision.",
    terminal: "Check whether a lifecycle state ends the run."
  },
  Policy: {
    Execution: "Resolved settings and allocation rules for one execution.",
    Key: "Schema for an allocation key.",
    Limit: "Schema for an integer allocation limit.",
    Limits: "Concurrency and rate constraints evaluated for an input.",
    make: "Name a set of limits to share across handlers.",
    Name: "Schema for a policy name.",
    Options: "Handler overrides for routing, retry, timing and allocation.",
    Policy: "Named allocation policy for a particular input type.",
    RateLimit: "Bound admissions over time, optionally by input key.",
    resolve: "Validate policy options and calculate execution settings.",
    Rule: "A concurrency, fixed-window or token-bucket constraint.",
    Settings: "Queue, timeout and retry configuration used during execution."
  },
  Retry: {
    after: "Request another attempt following a delay.",
    Context: "Information available when deciding how to handle a failure.",
    Decision: "Choose whether to stop or schedule another attempt.",
    defaults: "Default retry behavior for transient failures.",
    exponential: "Increase the retry delay exponentially up to a cap.",
    fixed: "Use a fixed delay between attempts.",
    immediate: "Retry without an intentional delay, subject to the attempt limit.",
    none: "Disable automatic retries.",
    Options: "Attempt and delay parameters for a retry schedule.",
    resolve: "Validate a retry policy and resolve its persisted settings.",
    Retry: "Retry policy parameterized by the domain error.",
    Schedule: "Serializable retry timing and attempt limits.",
    stop: "End retry processing for this failure.",
    while: "Restrict domain retries to errors that satisfy a predicate."
  },
  Trigger: {
    get: "Access controls and next-run lookup for a schedule ID.",
    make: "Declare a recurring schedule to install alongside the handler.",
    Options: "Select the job, cadence, input and policies for missed or overlapping occurrences.",
    Trigger: "A recurring job schedule with its service requirements."
  },
  postgres: storage,
  sqlite: storage,
  testing: {
    layer: "Provide an in-memory store. Share one installation between the test client and worker.",
    make: "Create an isolated in-memory store service."
  },
  workflow: {
    DispatchOptions: "Bound a dispatch pass and continue from a previous page.",
    Options: "Submission settings for a workflow step. The workflow supplies its identity."
  },
  alchemy: {
    Coordinator: "Arm the repair schedule and request a pass after a remote database commit.",
    CoordinatorOptions: "Configure coordinator pass bounds and the repair interval.",
    DurableJobs: "Object-local installation with scheduling and repair operations.",
    Options: "Configure the object namespace, cleanup and worker pass bounds."
  }
}
