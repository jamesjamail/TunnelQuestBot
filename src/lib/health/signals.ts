import { statSync } from 'fs';
import type { Server } from '../../prisma/client';

//	What the running bot has observed about itself. The parser and stream code
//	record into this module and the health probes read from it, so it must not
//	import either side.

//	The tailer polls every five seconds, so growth that has produced no line
//	after this long means the reader is stuck rather than slow.
export const READER_STALL_MS = 30_000;
//	Watches are reloaded every minute; allow two misses before complaining.
export const WATCH_REFRESH_STALE_MS = 180_000;
export const POST_FAILURE_LIMIT = 3;
//	Only an auction can prove posting works again, and there may not be one for
//	hours. Lasting channel and permission faults are caught by their own probe.
export const POST_FAILURE_EXPIRY_MS = 300_000;

export type StreamKind = 'classic' | 'embedded';

type ReaderState = {
	path: string;
	linesRead: number;
	probedSize: number;
	probedLines: number;
	waitingSince?: number;
};

const readers = new Map<Server, ReaderState>();
const postFailures = new Map<string, { count: number; lastAt: number }>();
let watchRefreshedAt: number | undefined;

function fileSize(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch {
		return undefined;
	}
}

export function registerLogReader(server: Server, path: string): void {
	readers.set(server, {
		path,
		linesRead: 0,
		probedSize: fileSize(path) ?? 0,
		probedLines: 0,
	});
}

export function recordLogLine(server: Server): void {
	const reader = readers.get(server);
	if (reader) reader.linesRead += 1;
}

//	A quiet log never grows, so it can never be reported as stalled.
export function logReaderProblem(
	server: Server,
	nowMs: number,
): string | undefined {
	const reader = readers.get(server);
	if (!reader) return undefined;

	const size = fileSize(reader.path);
	if (size === undefined) return 'log file is missing or unreadable';

	//	after a rotation, whatever was waiting to be read no longer exists
	if (reader.linesRead > reader.probedLines || size < reader.probedSize) {
		reader.waitingSince = undefined;
	} else if (size > reader.probedSize) {
		reader.waitingSince ??= nowMs;
	}
	reader.probedSize = size;
	reader.probedLines = reader.linesRead;

	return reader.waitingSince !== undefined &&
		nowMs - reader.waitingSince >= READER_STALL_MS
		? 'log is growing but the bot is not reading it'
		: undefined;
}

export function recordStreamPost(
	server: Server,
	kind: StreamKind,
	succeeded: boolean,
	nowMs: number = Date.now(),
): void {
	const key = `${server}:${kind}`;
	if (succeeded) {
		postFailures.delete(key);
		return;
	}
	postFailures.set(key, {
		count: (postFailures.get(key)?.count ?? 0) + 1,
		lastAt: nowMs,
	});
}

export function streamPostProblem(
	server: Server,
	nowMs: number = Date.now(),
): string | undefined {
	const failing = (['classic', 'embedded'] as const).filter((kind) => {
		const key = `${server}:${kind}`;
		const failures = postFailures.get(key);
		if (!failures || failures.count < POST_FAILURE_LIMIT) return false;
		if (nowMs - failures.lastAt < POST_FAILURE_EXPIRY_MS) return true;
		//	start counting again, so one later failure is not another outage
		postFailures.delete(key);
		return false;
	});
	return failing.length > 0
		? `posting to the ${failing.join(' and ')} stream channel is failing`
		: undefined;
}

export function recordWatchRefresh(nowMs: number = Date.now()): void {
	watchRefreshedAt = nowMs;
}

export function watchRefreshIsStale(nowMs: number): boolean {
	return (
		watchRefreshedAt !== undefined &&
		nowMs - watchRefreshedAt >= WATCH_REFRESH_STALE_MS
	);
}

export function resetHealthSignals(): void {
	readers.clear();
	postFailures.clear();
	watchRefreshedAt = undefined;
}
