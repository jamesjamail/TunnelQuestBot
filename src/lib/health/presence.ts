import type { MessageCreateOptions } from 'discord.js';
import { publicServerName, sortPublicServerNames } from './collectorHealth';
import type { HealthComponent, HealthProblems } from './probes';

const SYSTEM_LABELS: Partial<Record<HealthComponent, string>> = {
	STARTUP: 'Bot startup',
	REDIS: 'Redis',
	DATABASE: 'Database',
};

function publicNames(servers: readonly string[]): string[] {
	return sortPublicServerNames(servers).map(publicServerName);
}

export function formatPresenceText(options: {
	systemHealthy: boolean;
	watchingServers: readonly string[];
	offlineServers: readonly string[];
}): string {
	if (!options.systemHealthy || options.watchingServers.length === 0) {
		return 'Offline';
	}

	const watching = `Watching: ${publicNames(options.watchingServers).join(', ')}`;
	return options.offlineServers.length === 0
		? watching
		: `${watching} (${publicNames(options.offlineServers).join(', ')} offline)`;
}

function componentLabel(component: HealthComponent): string {
	return SYSTEM_LABELS[component] ?? publicServerName(component);
}

function watchingSummary(presenceText: string): string {
	return presenceText === 'Offline'
		? 'Nothing is being watched right now.'
		: `${presenceText}.`;
}

//	Discord pings @everyone only when the literal text is in the message content
//	and allowedMentions opts in to it. The bot also needs the Mention Everyone
//	permission in the channel; without it the message posts but pings nobody.
export function outageAlert(
	problems: HealthProblems,
	presenceText: string,
): MessageCreateOptions {
	const lines = [...problems].map(([component, { description }]) => {
		const state = SYSTEM_LABELS[component] ? 'problem' : 'is offline';
		return `- ${componentLabel(component)} ${state}: ${description}`;
	});
	return {
		content: [
			'@everyone TunnelQuestBot health alert',
			...lines,
			watchingSummary(presenceText),
		].join('\n'),
		allowedMentions: { parse: ['everyone'] },
	};
}

export function recoveryNotice(
	components: readonly HealthComponent[],
	presenceText: string,
): MessageCreateOptions {
	return {
		content: `TunnelQuestBot recovered: ${components
			.map(componentLabel)
			.join(', ')}. ${watchingSummary(presenceText)}`,
		allowedMentions: { parse: [] },
	};
}
