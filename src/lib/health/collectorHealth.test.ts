import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
	collectorHealthProblem,
	publicServerName,
	sortPublicServerNames,
	usesCollectorHealth,
} from './collectorHealth';

const NOW = 1_700_000_000;

function problem(overrides: Record<string, unknown> = {}) {
	return collectorHealthProblem(
		{
			state: 'connected',
			timestamp: NOW,
			messages: 12,
			packets: 40,
			last_received_seconds: 3,
			...overrides,
		},
		NOW,
	);
}

describe('collector health', () => {
	it('treats a connected, fresh, unpaused collector as healthy', () => {
		expect(problem()).toBeUndefined();
		expect(problem({ timestamp: NOW + 0.9 })).toBeUndefined();
	});

	it('names problems that an ordinary reconnect also causes', () => {
		for (const [overrides, description] of [
			[{ state: 'disconnected' }, 'not connected'],
			[{ timestamp: NOW - 61 }, 'stopped reporting'],
			[{ last_received_seconds: 60 }, 'not receiving'],
			[{ last_received_seconds: null }, 'not receiving'],
		] as const) {
			expect(problem(overrides)).toEqual({
				description: expect.stringContaining(description),
				mayBeReconnecting: true,
			});
		}
	});

	it('names problems that will not clear on their own', () => {
		expect(collectorHealthProblem(undefined, NOW)).toEqual({
			description: 'logger health is missing or unreadable',
			mayBeReconnecting: false,
		});
		//	the pause reason itself must not be revealed
		expect(problem({ paused: 'death' })).toEqual({
			description: 'logger is paused',
			mayBeReconnecting: false,
		});
	});

	it('applies only to servers whose log is in the collector volume', () => {
		const healthRoot = join('/', 'p99-logger');
		const uses = (logFilePath: string | undefined, fakeLogs = false) =>
			usesCollectorHealth({ fakeLogs, healthRoot, logFilePath });

		expect(uses(join(healthRoot, 'green', 'chat.jsonl'))).toBe(true);
		expect(uses(join('/', 'logs', 'eqlog.txt'))).toBe(false);
		expect(uses(join('/', 'p99-logger-old', 'chat.jsonl'))).toBe(false);
		expect(uses(undefined)).toBe(false);
		expect(uses(join(healthRoot, 'green', 'chat.jsonl'), true)).toBe(false);
	});

	it('exposes only public server names', () => {
		expect(publicServerName('GREEN')).toBe('Green');
		expect(sortPublicServerNames(['BLUE', 'GREEN'])).toEqual([
			'GREEN',
			'BLUE',
		]);
	});
});
