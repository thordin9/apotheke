// Citations (D168/D172): every `modules/` and `tests/Modules` path below is read at `5d65939e^`, the
// last commit before the PHP app was retired.
//
// Running one job (plan §5 Phase 5 S4, D242): v3's `modules/Core/Jobs/JobRunner.php` (107 lines) and
// `JobContext.php` (46), ported onto the queue.
//
// A handler gets a `JobContext` — the checkpoint it started with, a checkpoint writer that is also a
// lease renewal, and a stop request. That is one mechanism in v3 rather than three: `checkpoint()`
// renews the lease and throws `JobLeaseLost` when another worker has the row, and `stopRequested()` is
// read at the handler's own steps. Splitting them would invent two lifetimes where v3 has one.
//
// **Five endings, v3's:** a handler's result completes the job (`done`); an unknown type fails without a
// retry (`UNKNOWN_TYPE`); `JobFailed` is final and stores the handler's own message; `JobInterrupted`
// hands the row back to `queued` without spending an attempt; `JobLeaseLost` records `lost` and touches
// nothing; any other `Throwable` is retried while attempts remain, with its class and message going to
// the log and **never into the row** (`INTERNAL_ERROR` is stored instead).
//
// **`work()` has no v4 subject.** v3's `work($maxJobs, $maxSeconds, $idleMs) === is the CLI worker's
// loop (`php spark jobs:work`), polling until it is told to stop; v4 has no CLI worker — an alarm runs
// one job and decides whether to ask for another (`trigger.ts`), and `JobRunnerTest:143` is named as
// having no case for that reason. `runOnce()` is the whole surface here.

import { type Job, JobFailed, JobInterrupted, JobLeaseLost, type JobQueue } from "./queue";

/** `JobRunner::UNKNOWN_TYPE`. */
export const UNKNOWN_TYPE = "Unknown job type.";
/** `JobRunner::INTERNAL_ERROR`: stored for anything unplanned; the detail goes to the log only. */
export const INTERNAL_ERROR = "The job stopped on an internal error. The server log has the details.";

/** `Core\Jobs\JobHandler`: one type of job. */
export interface Handler {
	/** Returns the job's result. Throw `JobFailed` for a failure a retry cannot fix. */
	run(job: Job, context: JobContext): Promise<Record<string, unknown>>;
}

/** What a running handler may do with its job (`Core\Jobs\JobContext`). */
export class JobContext {
	private current: Record<string, unknown> | null;

	constructor(
		private readonly queue: JobQueue,
		private readonly job: Job,
		private readonly stop: () => boolean,
	) {
		this.current = job.checkpoint;
	}

	/** The last checkpoint, of this attempt or an earlier one. */
	state(): Record<string, unknown> | null {
		return this.current;
	}

	/** Saves `state` and renews the lease; throws `JobLeaseLost` when the job is no longer this worker's. */
	async checkpoint(state: Record<string, unknown>): Promise<void> {
		if (!(await this.queue.checkpoint(this.job, state))) {
			throw new JobLeaseLost(`job ${this.job.id}: lease lost`);
		}
		this.current = state;
	}

	/** Whether the worker was asked to stop: checkpoint, then throw `JobInterrupted`. */
	stopRequested(): boolean {
		return this.stop();
	}
}

/** Where one attempt ended: `queued`, `done`, `failed` or `lost`. */
export type Ending = "queued" | "done" | "failed" | "lost";

/** What `runOnce()` answers: the job it ran and where it ended; null when none was due. */
export interface Ran {
	readonly id: number;
	readonly type: string;
	readonly status: Ending;
}

export interface RunnerOptions {
	/** True once the worker should stop (v3's SIGTERM closure). */
	readonly stop?: () => boolean;
	/** Where an unexpected error's detail goes (never the row). */
	readonly log?: (line: string) => void;
	/** Reconciliation before a claim (`JobRecovery`): a previous run that died without saying so. */
	readonly recovery?: { sweep(queue: JobQueue): Promise<void> };
}

export class JobRunner {
	constructor(
		private readonly queue: JobQueue,
		private readonly handlers: Readonly<Record<string, Handler>>,
		private readonly owner: string,
		private readonly options: RunnerOptions = {},
	) {}

	/** Sweep, claim one due job and run it; null when none was due. */
	async runOnce(): Promise<Ran | null> {
		await this.options.recovery?.sweep(this.queue);
		const job = await this.queue.claim(this.owner);
		if (job === null) {
			return null;
		}
		return { id: job.id, type: job.type, status: await this.run(job) };
	}

	/** `JobRunner::run()`: one attempt, and v3's five endings. */
	async run(job: Job): Promise<Ending> {
		const handler = this.handlers[job.type];
		if (handler === undefined) {
			return (await this.queue.fail(job, UNKNOWN_TYPE, false)) ? "failed" : "lost";
		}
		const stop = this.options.stop ?? (() => false);
		let result: Record<string, unknown>;
		try {
			result = await handler.run(job, new JobContext(this.queue, job, stop));
		} catch (error) {
			if (error instanceof JobLeaseLost) {
				return "lost";
			}
			if (error instanceof JobInterrupted) {
				return (await this.queue.release(job)) ? "queued" : "lost";
			}
			if (error instanceof JobFailed) {
				return (await this.queue.fail(job, error.message, false)) ? "failed" : "lost";
			}
			const line =
				error instanceof Error
					? `job ${job.id} (${job.type}) attempt ${job.attempts}: ${error.name}: ${error.message}`
					: `job ${job.id} (${job.type}) attempt ${job.attempts}: ${String(error)}`;
			(this.options.log ?? ((text: string) => console.error(text)))(line);
			if (!(await this.queue.fail(job, INTERNAL_ERROR, true))) {
				return "lost";
			}
			return job.attempts < job.maxAttempts ? "queued" : "failed";
		}
		return (await this.queue.complete(job, result)) ? "done" : "lost";
	}
}
