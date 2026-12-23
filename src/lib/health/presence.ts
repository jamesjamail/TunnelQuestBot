import {
	publicServerName,
	sortPublicServerNames,
	type CollectorSnapshot,
} from './collectorHealth';

export type PresenceSnapshot = {
	presenceText: string;
	systemHealthy: boolean;
	connectedServers: string[];
	offlineServers: string[];
};

export function formatPresenceText(options: {
	runtimeReady: boolean;
	connectedServers: readonly string[];
	offlineServers: readonly string[];
}): string {
	if (!options.runtimeReady || options.connectedServers.length === 0) {
		return 'Offline';
	}

	const connected = sortPublicServerNames(options.connectedServers).map(
		publicServerName,
	);
	const offline = sortPublicServerNames(options.offlineServers).map(
		publicServerName,
	);

	if (offline.length === 0) {
		return `Watching: ${connected.join(', ')}`;
	}

	return `Watching: ${connected.join(', ')} (${offline.join(', ')} offline)`;
}

export function buildPresenceSnapshot(options: {
	runtimeReady: boolean;
	collectors: readonly CollectorSnapshot[];
}): PresenceSnapshot {
	const connectedServers = options.collectors
		.filter((collector) => collector.connected)
		.map((collector) => collector.server);
	const offlineServers = options.collectors
		.filter((collector) => !collector.connected)
		.map((collector) => collector.server);

	const presenceText = formatPresenceText({
		runtimeReady: options.runtimeReady,
		connectedServers,
		offlineServers,
	});

	return {
		presenceText,
		systemHealthy: options.runtimeReady && connectedServers.length > 0,
		connectedServers:
			sortPublicServerNames(connectedServers).map(publicServerName),
		offlineServers:
			sortPublicServerNames(offlineServers).map(publicServerName),
	};
}

export function unhealthyAlertMessage(): string {
	return 'TunnelQuestBot is unhealthy: no enabled servers are connected.';
}

export function recoveryNoticeMessage(
	connectedServers: readonly string[],
): string {
	if (connectedServers.length === 0) {
		return 'TunnelQuestBot recovered.';
	}
	return `TunnelQuestBot recovered and is watching ${connectedServers.join(', ')}.`;
}
