import { ActivityType, type Client, type TextChannel } from 'discord.js';
import { client as defaultClient } from '../../index';
import { config, enabledServers } from '../../config';
import { gracefullyHandleError } from '../helpers/errors';
import {
	healthRootPath,
	readEnabledCollectorSnapshots,
	shouldUseCollectorHealth,
} from './collectorHealth';
import {
	buildPresenceSnapshot,
	recoveryNoticeMessage,
	unhealthyAlertMessage,
	type PresenceSnapshot,
} from './presence';

//	Discord allows about five presence updates per 20 seconds. Poll slowly,
//	publish only when the coarse text changes, and wait out brief reconnects.
export const PRESENCE_POLL_MS = 15_000;
export const PRESENCE_DEBOUNCE_MS = 45_000;
export const STARTUP_ALERT_GRACE_MS = 90_000;

export type PresenceMonitorOptions = {
	client?: Client;
	now?: () => number;
	pollMs?: number;
	debounceMs?: number;
	startupGraceMs?: number;
	isRuntimeReady?: () => boolean;
	healthRoot?: string;
	setIntervalFn?: typeof setInterval;
	clearIntervalFn?: typeof clearInterval;
};

type MonitorState = {
	publishedText?: string;
	pendingText?: string;
	pendingSince?: number;
	alertedUnhealthy: boolean;
	startedAt: number;
	runtimeWasReady: boolean;
};

let intervalHandle: ReturnType<typeof setInterval> | undefined;
let activeClient: Client | undefined;
let monitorState: MonitorState | undefined;
let monitorOptions: PresenceMonitorOptions | undefined;
let runtimeReady = false;
let pollInFlight = false;

export function setPresenceRuntimeReady(ready: boolean): void {
	runtimeReady = ready;
}

export function isPresenceRuntimeReady(): boolean {
	return runtimeReady;
}

function currentNow(options: PresenceMonitorOptions): number {
	return options.now?.() ?? Date.now();
}

function currentRuntimeReady(options: PresenceMonitorOptions): boolean {
	return options.isRuntimeReady?.() ?? runtimeReady;
}

export function readPresenceSnapshot(
	options: PresenceMonitorOptions = {},
): PresenceSnapshot {
	const parsed = config();
	const healthRoot = options.healthRoot ?? healthRootPath();
	const nowMs = currentNow(options);
	const collectors = readEnabledCollectorSnapshots({
		servers: enabledServers(parsed),
		healthRoot,
		nowSeconds: Math.floor(nowMs / 1000),
		useCollectorHealth: shouldUseCollectorHealth({
			fakeLogs: parsed.FAKE_LOGS,
			healthRoot,
		}),
	});

	return buildPresenceSnapshot({
		runtimeReady: currentRuntimeReady(options),
		collectors,
	});
}

async function applyPresence(
	client: Client,
	presenceText: string,
	systemHealthy: boolean,
): Promise<void> {
	if (!client.user) return;

	await client.user.setPresence({
		status: systemHealthy ? 'online' : 'dnd',
		activities: [
			{
				name: presenceText,
				type: ActivityType.Custom,
				state: presenceText,
			},
		],
	});
}

async function postErrorChannelNotice(message: string): Promise<void> {
	const active = activeClient ?? defaultClient;
	if (!active.isReady()) {
		throw new Error(
			'Discord client is not ready; health notice was logged to console only.',
		);
	}

	const channel = await active.channels.fetch(config().ERROR_LOG_CHANNEL_ID);
	if (!channel?.isTextBased()) {
		throw new Error('Error log channel specified is invalid.');
	}

	await (channel as TextChannel).send(message);
}

async function alertUnhealthy(): Promise<void> {
	await gracefullyHandleError(new Error(unhealthyAlertMessage()));
}

async function notifyRecovery(snapshot: PresenceSnapshot): Promise<void> {
	try {
		await postErrorChannelNotice(
			recoveryNoticeMessage(snapshot.connectedServers),
		);
	} catch (error) {
		console.error('ERROR POSTING HEALTH RECOVERY NOTICE: ', error);
	}
}

function shouldPublish(
	state: MonitorState,
	snapshot: PresenceSnapshot,
	nowMs: number,
	debounceMs: number,
	runtimeReady: boolean,
	graceElapsed: boolean,
): boolean {
	if (snapshot.presenceText === state.publishedText) {
		state.pendingText = undefined;
		state.pendingSince = undefined;
		return false;
	}

	//	Healthy watching states can appear as soon as they are observed. Offline
	//	and partial-outage texts wait out brief reconnects, including startup.
	if (snapshot.systemHealthy && snapshot.offlineServers.length === 0) {
		return true;
	}

	if (state.publishedText === undefined && !runtimeReady && !graceElapsed) {
		return false;
	}

	if (state.pendingText !== snapshot.presenceText) {
		state.pendingText = snapshot.presenceText;
		state.pendingSince = nowMs;
		return false;
	}

	return (
		state.pendingSince !== undefined &&
		nowMs - state.pendingSince >= debounceMs
	);
}

export async function pollPresenceMonitor(): Promise<void> {
	if (!activeClient || !monitorState || !monitorOptions) return;
	if (pollInFlight) return;
	pollInFlight = true;

	try {
		await pollPresenceMonitorOnce();
	} finally {
		pollInFlight = false;
	}
}

async function pollPresenceMonitorOnce(): Promise<void> {
	if (!activeClient || !monitorState || !monitorOptions) return;

	const options = monitorOptions;
	const state = monitorState;
	const nowMs = currentNow(options);
	const snapshot = readPresenceSnapshot(options);
	const debounceMs = options.debounceMs ?? PRESENCE_DEBOUNCE_MS;
	const startupGraceMs = options.startupGraceMs ?? STARTUP_ALERT_GRACE_MS;
	const runtimeReadyNow = currentRuntimeReady(options);
	const graceElapsed = nowMs - state.startedAt >= startupGraceMs;

	if (runtimeReadyNow) {
		state.runtimeWasReady = true;
	}

	if (
		shouldPublish(
			state,
			snapshot,
			nowMs,
			debounceMs,
			runtimeReadyNow,
			graceElapsed,
		)
	) {
		await applyPresence(
			activeClient,
			snapshot.presenceText,
			snapshot.systemHealthy,
		);
		state.publishedText = snapshot.presenceText;
		state.pendingText = undefined;
		state.pendingSince = undefined;
	}

	const publishedUnhealthy = state.publishedText === 'Offline';
	const mayAlert = state.runtimeWasReady || graceElapsed;

	if (publishedUnhealthy && mayAlert && !state.alertedUnhealthy) {
		state.alertedUnhealthy = true;
		await alertUnhealthy();
		return;
	}

	if (
		!publishedUnhealthy &&
		state.publishedText !== undefined &&
		state.alertedUnhealthy
	) {
		state.alertedUnhealthy = false;
		await notifyRecovery(snapshot);
	}
}

export function startPresenceMonitor(
	client: Client,
	options: PresenceMonitorOptions = {},
): void {
	stopPresenceMonitor();

	activeClient = client;
	monitorOptions = { ...options, client };
	monitorState = {
		alertedUnhealthy: false,
		startedAt: currentNow(monitorOptions),
		runtimeWasReady: currentRuntimeReady(monitorOptions),
	};

	const pollMs = options.pollMs ?? PRESENCE_POLL_MS;
	const setIntervalFn = options.setIntervalFn ?? setInterval;
	intervalHandle = setIntervalFn(() => {
		void pollPresenceMonitor().catch((error) =>
			gracefullyHandleError(error),
		);
	}, pollMs);
}

export function stopPresenceMonitor(): void {
	if (intervalHandle !== undefined) {
		const clearIntervalFn =
			monitorOptions?.clearIntervalFn ?? clearInterval;
		clearIntervalFn(intervalHandle);
		intervalHandle = undefined;
	}
	activeClient = undefined;
	monitorState = undefined;
	monitorOptions = undefined;
	pollInFlight = false;
}
