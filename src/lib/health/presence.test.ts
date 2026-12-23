import { describe, expect, it } from 'vitest';
import {
	buildPresenceSnapshot,
	formatPresenceText,
	recoveryNoticeMessage,
	unhealthyAlertMessage,
} from './presence';

describe('presence text', () => {
	it('lists connected enabled servers', () => {
		expect(
			formatPresenceText({
				runtimeReady: true,
				connectedServers: ['GREEN', 'BLUE'],
				offlineServers: [],
			}),
		).toBe('Watching: Green, Blue');
	});

	it('marks a single enabled server offline without dropping the rest', () => {
		expect(
			formatPresenceText({
				runtimeReady: true,
				connectedServers: ['BLUE'],
				offlineServers: ['GREEN'],
			}),
		).toBe('Watching: Blue (Green offline)');
	});

	it('is Offline when the system cannot watch', () => {
		expect(
			formatPresenceText({
				runtimeReady: false,
				connectedServers: ['GREEN', 'BLUE'],
				offlineServers: [],
			}),
		).toBe('Offline');
		expect(
			formatPresenceText({
				runtimeReady: true,
				connectedServers: [],
				offlineServers: ['GREEN', 'BLUE'],
			}),
		).toBe('Offline');
	});

	it('builds a snapshot from collector connectivity', () => {
		expect(
			buildPresenceSnapshot({
				runtimeReady: true,
				collectors: [
					{ server: 'GREEN', connected: false },
					{ server: 'BLUE', connected: true },
				],
			}),
		).toEqual({
			presenceText: 'Watching: Blue (Green offline)',
			systemHealthy: true,
			connectedServers: ['Blue'],
			offlineServers: ['Green'],
		});
	});

	it('keeps alert text free of private collector details', () => {
		const leaked = [
			'ExampleGreenCharacter',
			'EXAMPLE_GREEN_LOGIN_ACCOUNT',
			'death',
			'ecommons',
			'999000999',
			'/p99-logger',
		];
		const messages = [
			unhealthyAlertMessage(),
			recoveryNoticeMessage(['Green', 'Blue']),
			formatPresenceText({
				runtimeReady: true,
				connectedServers: ['BLUE'],
				offlineServers: ['GREEN'],
			}),
		];

		for (const message of messages) {
			for (const secret of leaked) {
				expect(message).not.toContain(secret);
			}
		}
	});
});
