import { ChannelType, PermissionFlagsBits, type Client } from 'discord.js';
import { config, serverEnvKeys } from '../../config';
import type { Server } from '../../prisma/client';
import { prisma } from '../../prisma/init';
import { redis } from '../../redis/init';
import {
	collectorHealthPath,
	collectorHealthProblem,
	readCollectorHealthFile,
	usesCollectorHealth,
} from './collectorHealth';
import {
	logReaderProblem,
	streamPostProblem,
	watchRefreshIsStale,
} from './signals';

export const PROBE_TIMEOUT_MS = 5_000;

export const SYSTEM_COMPONENTS = ['STARTUP', 'REDIS', 'DATABASE'] as const;
export type SystemComponent = (typeof SYSTEM_COMPONENTS)[number];
export type HealthComponent = Server | SystemComponent;

//	Component to a public description of what is wrong with it. Descriptions are
//	posted to Discord, so they never carry paths, ids, or raw error text.
export type HealthProblems = Map<HealthComponent, string>;

export async function withTimeout<T>(
	work: Promise<T>,
	timeoutMs: number,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`timed out after ${timeoutMs}ms`)),
					timeoutMs,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function responds(
	check: () => Promise<unknown>,
	timeoutMs: number,
): Promise<boolean> {
	try {
		await withTimeout(check(), timeoutMs);
		return true;
	} catch {
		return false;
	}
}

function collectorProblem(
	server: Server,
	healthRoot: string,
	nowMs: number,
): string | undefined {
	const parsed = config();
	const usesCollector = usesCollectorHealth({
		fakeLogs: parsed.FAKE_LOGS,
		healthRoot,
		logFilePath: parsed[serverEnvKeys(server).logFile],
	});
	if (!usesCollector) return undefined;

	return collectorHealthProblem(
		readCollectorHealthFile(collectorHealthPath(healthRoot, server)),
		nowMs / 1000,
	);
}

//	Catches a deleted channel or revoked permission before the next auction.
function streamChannelProblem(
	client: Client,
	server: Server,
): string | undefined {
	const parsed = config();
	const keys = serverEnvKeys(server);

	for (const kind of ['classic', 'embedded'] as const) {
		const id = parsed[keys[`${kind}Channel`]];
		const channel = id ? client.channels.cache.get(id) : undefined;
		if (channel?.type !== ChannelType.GuildText) {
			return `${kind} stream channel is not available`;
		}

		const required = [
			PermissionFlagsBits.ViewChannel,
			PermissionFlagsBits.SendMessages,
			...(kind === 'embedded' ? [PermissionFlagsBits.EmbedLinks] : []),
		];
		if (
			client.user &&
			!channel.permissionsFor(client.user)?.has(required)
		) {
			return `bot lacks permission to post in the ${kind} stream channel`;
		}
	}
	return undefined;
}

export async function collectHealthProblems(options: {
	client: Client;
	servers: readonly Server[];
	healthRoot: string;
	nowMs: number;
	runtimeReady: boolean;
	timeoutMs?: number;
}): Promise<HealthProblems> {
	const { client, servers, healthRoot, nowMs } = options;
	const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
	const problems: HealthProblems = new Map();

	const [redisResponds, databaseResponds] = await Promise.all([
		responds(() => redis.ping(), timeoutMs),
		//	reads a real table, so a missing or unmigrated database fails too
		responds(
			() => prisma.watch.findFirst({ select: { id: true } }),
			timeoutMs,
		),
	]);

	if (!options.runtimeReady) {
		problems.set('STARTUP', 'startup has not finished');
	}
	if (!redisResponds) {
		problems.set('REDIS', 'not responding');
	}
	if (!databaseResponds) {
		problems.set('DATABASE', 'not responding');
	} else if (watchRefreshIsStale(nowMs)) {
		problems.set('DATABASE', 'watches are not being refreshed');
	}

	for (const server of servers) {
		const found = [
			collectorProblem(server, healthRoot, nowMs),
			logReaderProblem(server, nowMs),
			streamPostProblem(server) ?? streamChannelProblem(client, server),
		].filter((problem) => problem !== undefined);
		if (found.length > 0) problems.set(server, found.join('; '));
	}

	return problems;
}
