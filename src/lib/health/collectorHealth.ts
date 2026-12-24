import { readFileSync } from 'fs';
import { isAbsolute, join, relative } from 'path';
import type { Server } from '../../prisma/client';

//	Matches the collector container healthcheck: connected, health file written
//	within 60s, and recent server traffic. Auction JSONL age is ignored because
//	quiet tunnels are normal.
export const HEALTH_FRESHNESS_SECONDS = 60;
//	The collector and bot share a host clock; this only absorbs rounding.
const CLOCK_SKEW_SECONDS = 5;
export const DEFAULT_HEALTH_ROOT = '/p99-logger';

const PUBLIC_SERVER_ORDER = ['GREEN', 'BLUE', 'RED'] as const;

export function publicServerName(server: string): string {
	const upper = server.toUpperCase();
	if (upper === 'GREEN' || upper === 'BLUE' || upper === 'RED') {
		return `${upper.charAt(0)}${upper.slice(1).toLowerCase()}`;
	}
	return 'Unknown';
}

export function sortPublicServerNames(servers: readonly string[]): string[] {
	return [...servers].sort((left, right) => {
		const leftIndex = PUBLIC_SERVER_ORDER.indexOf(
			left.toUpperCase() as (typeof PUBLIC_SERVER_ORDER)[number],
		);
		const rightIndex = PUBLIC_SERVER_ORDER.indexOf(
			right.toUpperCase() as (typeof PUBLIC_SERVER_ORDER)[number],
		);
		const leftRank =
			leftIndex === -1 ? PUBLIC_SERVER_ORDER.length : leftIndex;
		const rightRank =
			rightIndex === -1 ? PUBLIC_SERVER_ORDER.length : rightIndex;
		return leftRank - rightRank;
	});
}

export function healthRootPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.P99_LOGGER_HEALTH_ROOT;
	return override && override.length > 0 ? override : DEFAULT_HEALTH_ROOT;
}

export function collectorHealthPath(
	healthRoot: string,
	server: Server,
): string {
	return join(healthRoot, server.toLowerCase(), 'health.json');
}

//	Compose always mounts the collector volume, so its presence says nothing
//	about a given server. Only a server whose log lives there has a collector.
export function usesCollectorHealth(options: {
	fakeLogs: boolean;
	healthRoot: string;
	logFilePath: string | undefined;
}): boolean {
	if (options.fakeLogs || !options.logFilePath) return false;
	const fromRoot = relative(options.healthRoot, options.logFilePath);
	return (
		fromRoot !== '' && !fromRoot.startsWith('..') && !isAbsolute(fromRoot)
	);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

export type CollectorProblem = {
	description: string;
	//	Also true of a collector that is only logging back in. It writes nothing
	//	while waiting to retry, so a stale file belongs here too.
	mayBeReconnecting: boolean;
};

function lasting(description: string): CollectorProblem {
	return { description, mayBeReconnecting: false };
}

function reconnecting(description: string): CollectorProblem {
	return { description, mayBeReconnecting: true };
}

//	Undefined when healthy. The collector's own pause reason is deliberately
//	left out because these descriptions are posted to Discord.
export function collectorHealthProblem(
	health: unknown,
	nowSeconds: number,
): CollectorProblem | undefined {
	if (health === null || typeof health !== 'object') {
		return lasting('logger health is missing or unreadable');
	}

	const record = health as {
		state?: unknown;
		paused?: unknown;
		timestamp?: unknown;
		last_received_seconds?: unknown;
	};

	if (record.paused !== undefined && record.paused !== null) {
		return lasting('logger is paused');
	}
	if (!isFiniteNumber(record.timestamp)) {
		return lasting('logger health is missing or unreadable');
	}

	const ageSeconds = nowSeconds - record.timestamp;
	if (
		ageSeconds < -CLOCK_SKEW_SECONDS ||
		ageSeconds > HEALTH_FRESHNESS_SECONDS
	) {
		return reconnecting('logger stopped reporting its health');
	}
	if (record.state !== 'connected') {
		return reconnecting('logger is not connected to the game server');
	}
	if (
		!isFiniteNumber(record.last_received_seconds) ||
		record.last_received_seconds < 0 ||
		record.last_received_seconds + Math.max(0, ageSeconds) >=
			HEALTH_FRESHNESS_SECONDS
	) {
		return reconnecting('logger is not receiving game traffic');
	}
	return undefined;
}

export function readCollectorHealthFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as unknown;
	} catch {
		return undefined;
	}
}
