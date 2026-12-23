import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import type { Server } from '../../prisma/client';

//	Matches the collector container healthcheck: connected, health file written
//	within 60s, and recent server traffic. Auction JSONL age is ignored because
//	quiet tunnels are normal.
export const HEALTH_FRESHNESS_SECONDS = 60;
export const DEFAULT_HEALTH_ROOT = '/p99-logger';

const PUBLIC_SERVER_ORDER = ['GREEN', 'BLUE', 'RED'] as const;

export type CollectorSnapshot = {
	server: Server;
	connected: boolean;
};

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

export function shouldUseCollectorHealth(options: {
	fakeLogs: boolean;
	healthRoot: string;
}): boolean {
	if (options.fakeLogs) return false;
	return existsSync(options.healthRoot);
}

export function isCollectorHealthFresh(
	health: unknown,
	nowSeconds: number,
): boolean {
	if (health === null || typeof health !== 'object') return false;

	const record = health as {
		state?: unknown;
		paused?: unknown;
		timestamp?: unknown;
		last_received_seconds?: unknown;
	};

	if (record.state !== 'connected') return false;
	if (record.paused !== undefined && record.paused !== null) return false;
	if (
		typeof record.timestamp !== 'number' ||
		!Number.isFinite(record.timestamp)
	) {
		return false;
	}

	const ageSeconds = nowSeconds - record.timestamp;
	if (ageSeconds < 0 || ageSeconds > HEALTH_FRESHNESS_SECONDS) return false;

	if (
		typeof record.last_received_seconds !== 'number' ||
		!Number.isFinite(record.last_received_seconds) ||
		record.last_received_seconds < 0
	) {
		return false;
	}

	return record.last_received_seconds + ageSeconds < HEALTH_FRESHNESS_SECONDS;
}

export function readCollectorHealthFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as unknown;
	} catch {
		return undefined;
	}
}

export function readEnabledCollectorSnapshots(options: {
	servers: readonly Server[];
	healthRoot: string;
	nowSeconds: number;
	useCollectorHealth: boolean;
}): CollectorSnapshot[] {
	return options.servers.map((server) => {
		if (!options.useCollectorHealth) {
			return { server, connected: true };
		}

		const health = readCollectorHealthFile(
			collectorHealthPath(options.healthRoot, server),
		);
		return {
			server,
			connected: isCollectorHealthFresh(health, options.nowSeconds),
		};
	});
}
