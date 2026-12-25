import { describe, expect, it } from 'vitest';
import { formatPresenceText, outageAlert, recoveryNotice } from './presence';

describe('presence text', () => {
	it('lists connected servers and marks the offline ones', () => {
		expect(
			formatPresenceText({
				systemHealthy: true,
				watchingServers: ['BLUE', 'GREEN'],
				offlineServers: [],
			}),
		).toBe('Watching: Green, Blue');
		expect(
			formatPresenceText({
				systemHealthy: true,
				watchingServers: ['BLUE'],
				offlineServers: ['GREEN'],
			}),
		).toBe('Watching: Blue (Green offline)');
	});

	it('is Offline when nothing can be watched', () => {
		expect(
			formatPresenceText({
				systemHealthy: false,
				watchingServers: ['GREEN', 'BLUE'],
				offlineServers: [],
			}),
		).toBe('Offline');
		expect(
			formatPresenceText({
				systemHealthy: true,
				watchingServers: [],
				offlineServers: ['GREEN', 'BLUE'],
			}),
		).toBe('Offline');
	});
});

describe('health notices', () => {
	it('mentions everyone for outages only', () => {
		const alert = outageAlert(
			new Map([
				[
					'REDIS',
					{ description: 'not responding', mayBeReconnecting: false },
				],
			]),
			'Offline',
		);
		expect(alert).toEqual({
			content: [
				'@everyone TunnelQuestBot health alert',
				'- Redis problem: not responding',
				'Nothing is being watched right now.',
			].join('\n'),
			allowedMentions: { parse: ['everyone'] },
		});

		const recovery = recoveryNotice(['REDIS'], 'Watching: Green');
		expect(recovery.content).not.toContain('@everyone');
		expect(recovery.allowedMentions).toEqual({ parse: [] });
	});
});
