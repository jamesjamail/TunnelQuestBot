import {
	ActivityType,
	Events,
	SnowflakeUtil,
	type Client,
	type MessageCreateOptions,
	type TextChannel,
} from 'discord.js';
import { config, enabledServers } from '../../config';
import { gracefullyHandleError } from '../helpers/errors';
import { healthRootPath } from './collectorHealth';
import { formatPresenceText, outageAlert, recoveryNotice } from './presence';
import {
	collectHealthProblems,
	SYSTEM_COMPONENTS,
	type HealthComponent,
	type HealthProblem,
	type HealthProblems,
} from './probes';

//	Discord allows about five presence updates per 20 seconds. Poll slowly,
//	publish only when the coarse text changes, and wait out brief reconnects.
export const PRESENCE_POLL_MS = 15_000;
export const PRESENCE_DEBOUNCE_MS = 45_000;
//	A dropped collector waits 30 seconds, then may take 45 to log in and 60 each
//	to enter the world and zone.
export const RECONNECT_DEBOUNCE_MS = 195_000;
//	A collector may take up to 165 seconds to log in after a deploy.
export const STARTUP_GRACE_MS = 180_000;

export type PresenceMonitorOptions = {
	now?: () => number;
	pollMs?: number;
	debounceMs?: number;
	reconnectDebounceMs?: number;
	startupGraceMs?: number;
	probeTimeoutMs?: number;
	healthRoot?: string;
	setIntervalFn?: typeof setInterval;
	clearIntervalFn?: typeof clearInterval;
};

//	Each component is debounced on its own, so one flapping server can neither
//	delay reporting another's outage nor be swept into it by a brief blip.
type ComponentState = {
	seenHealthy: boolean;
	down: boolean;
	problem?: HealthProblem;
	//	when the probes started disagreeing with `down`
	changedSince?: number;
	//	when a problem that is more than a possible reconnect began
	lastingSince?: number;
};

type Monitor = {
	client: Client;
	options: PresenceMonitorOptions;
	startedAt: number;
	components: Map<HealthComponent, ComponentState>;
	//	outages the error channel has accepted an alert for
	alerted: Set<HealthComponent>;
	publishedText?: string;
	polling: boolean;
	//	a notice is on its way to Discord and may still arrive
	posting: boolean;
	interval?: ReturnType<typeof setInterval>;
	republish: () => void;
};

let monitor: Monitor | undefined;
let runtimeReady = false;

export function setPresenceRuntimeReady(ready: boolean): void {
	runtimeReady = ready;
}

function applyPresence(client: Client, presenceText: string): void {
	client.user?.setPresence({
		status: presenceText === 'Offline' ? 'dnd' : 'online',
		activities: [
			{
				name: presenceText,
				type: ActivityType.Custom,
				state: presenceText,
			},
		],
	});
}

//	Sent directly rather than through gracefullyHandleError, whose deduping and
//	rate limit would swallow a second outage shortly after the first.
async function postNotice(
	client: Client,
	notice: MessageCreateOptions,
): Promise<boolean> {
	console.warn(`[health] ${notice.content}`);
	try {
		if (!client.isReady()) throw new Error('Discord client is not ready');
		const channel = await client.channels.fetch(
			config().ERROR_LOG_CHANNEL_ID,
		);
		if (!channel?.isTextBased()) {
			throw new Error('Error log channel specified is invalid.');
		}
		//	discord.js resends when Discord is slow to answer. The nonce lets
		//	Discord drop the copy if the first attempt did get through.
		await (channel as TextChannel).send({
			...notice,
			nonce: SnowflakeUtil.generate().toString(),
			enforceNonce: true,
		});
		return true;
	} catch (error) {
		console.error('ERROR POSTING HEALTH NOTICE, WILL RETRY: ', error);
		return false;
	}
}

function updateComponents(
	active: Monitor,
	components: readonly HealthComponent[],
	problems: HealthProblems,
	nowMs: number,
): void {
	const debounceMs = active.options.debounceMs ?? PRESENCE_DEBOUNCE_MS;
	const reconnectMs =
		active.options.reconnectDebounceMs ?? RECONNECT_DEBOUNCE_MS;
	const graceMs = active.options.startupGraceMs ?? STARTUP_GRACE_MS;
	const graceElapsed = nowMs - active.startedAt >= graceMs;

	for (const component of components) {
		const state = active.components.get(component) ?? {
			seenHealthy: false,
			down: false,
		};
		active.components.set(component, state);

		const problem = problems.get(component);
		const failing = problem !== undefined;
		if (failing) state.problem = problem;
		else state.seenHealthy = true;

		if (failing && !problem.mayBeReconnecting) state.lastingSince ??= nowMs;
		else state.lastingSince = undefined;

		if (failing === state.down) {
			state.changedSince = undefined;
			continue;
		}

		state.changedSince ??= nowMs;
		const heldFor = (since: number | undefined, durationMs: number) =>
			since !== undefined && nowMs - since >= durationMs;
		const settled = failing
			? heldFor(state.lastingSince, debounceMs) ||
				heldFor(state.changedSince, reconnectMs)
			: heldFor(state.changedSince, debounceMs);
		//	still starting up is not an outage until the grace period is over
		const mayChange = !failing || state.seenHealthy || graceElapsed;
		if (settled && mayChange) {
			state.down = failing;
			state.changedSince = undefined;
		}
	}
}

//	Undefined while startup leaves nothing truthful to show yet.
function currentPresenceText(active: Monitor): string | undefined {
	const servers = enabledServers();
	const starting = (component: HealthComponent) => {
		const state = active.components.get(component);
		return !state?.seenHealthy && !state?.down;
	};
	const isDown = (component: HealthComponent) =>
		active.components.get(component)?.down === true;

	const systemHealthy = !SYSTEM_COMPONENTS.some(isDown);
	const watchingServers = servers.filter(
		(server) => !isDown(server) && !starting(server),
	);

	if (systemHealthy) {
		if (SYSTEM_COMPONENTS.some(starting)) return undefined;
		if (watchingServers.length === 0 && servers.some(starting)) {
			return undefined;
		}
	}

	return formatPresenceText({
		systemHealthy,
		watchingServers,
		offlineServers: servers.filter(isDown),
	});
}

async function postNotices(
	active: Monitor,
	presenceText: string,
): Promise<void> {
	const newOutages: HealthProblems = new Map();
	const recovered: HealthComponent[] = [];
	for (const [component, state] of active.components) {
		if (state.down && state.problem && !active.alerted.has(component)) {
			newOutages.set(component, state.problem);
		} else if (!state.down && active.alerted.has(component)) {
			recovered.push(component);
		}
	}

	//	Record only what Discord accepted; anything else is retried next poll.
	if (
		newOutages.size > 0 &&
		(await postNotice(active.client, outageAlert(newOutages, presenceText)))
	) {
		for (const component of newOutages.keys()) {
			active.alerted.add(component);
		}
	}
	if (
		recovered.length > 0 &&
		(await postNotice(
			active.client,
			recoveryNotice(recovered, presenceText),
		))
	) {
		for (const component of recovered) active.alerted.delete(component);
	}
}

export async function pollPresenceMonitor(): Promise<void> {
	const active = monitor;
	if (!active || active.polling) return;
	active.polling = true;

	try {
		const nowMs = active.options.now?.() ?? Date.now();
		const servers = enabledServers();
		const problems = await collectHealthProblems({
			client: active.client,
			servers,
			healthRoot: active.options.healthRoot ?? healthRootPath(),
			nowMs,
			runtimeReady,
			timeoutMs: active.options.probeTimeoutMs,
		});
		//	stopped or restarted while the probes were running
		if (monitor !== active) return;

		updateComponents(
			active,
			[...SYSTEM_COMPONENTS, ...servers],
			problems,
			nowMs,
		);

		const presenceText = currentPresenceText(active);
		if (presenceText === undefined) return;

		if (presenceText !== active.publishedText) {
			applyPresence(active.client, presenceText);
			active.publishedText = presenceText;
		}
		//	Not awaited, so slow sends cannot hold up the checks. discord.js
		//	bounds each attempt itself; giving up sooner would ping twice when an
		//	abandoned send still arrived.
		if (!active.posting) {
			active.posting = true;
			void postNotices(active, presenceText).finally(() => {
				active.posting = false;
			});
		}
	} finally {
		active.polling = false;
	}
}

export function startPresenceMonitor(
	client: Client,
	options: PresenceMonitorOptions = {},
): void {
	stopPresenceMonitor();

	const active: Monitor = {
		client,
		options,
		startedAt: options.now?.() ?? Date.now(),
		components: new Map(),
		alerted: new Set(),
		polling: false,
		posting: false,
		//	Discord forgets our presence when the gateway re-identifies, and an
		//	update made while disconnected is lost even if the session resumes
		republish: () => {
			if (active.publishedText !== undefined) {
				applyPresence(client, active.publishedText);
			}
		},
	};
	monitor = active;
	client.on(Events.ShardReady, active.republish);
	client.on(Events.ShardResume, active.republish);

	const setIntervalFn = options.setIntervalFn ?? setInterval;
	active.interval = setIntervalFn(() => {
		void pollPresenceMonitor().catch((error) =>
			gracefullyHandleError(error),
		);
	}, options.pollMs ?? PRESENCE_POLL_MS);
}

export function stopPresenceMonitor(): void {
	if (!monitor) return;
	const clearIntervalFn = monitor.options.clearIntervalFn ?? clearInterval;
	clearIntervalFn(monitor.interval);
	monitor.client.off(Events.ShardReady, monitor.republish);
	monitor.client.off(Events.ShardResume, monitor.republish);
	monitor = undefined;
}
