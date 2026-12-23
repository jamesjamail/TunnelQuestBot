import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	collectorHealthPath,
	isCollectorHealthFresh,
	publicServerName,
	readEnabledCollectorSnapshots,
	shouldUseCollectorHealth,
	sortPublicServerNames,
} from './collectorHealth';

const NOW = 1_700_000_000;

function healthyFile(overrides: Record<string, unknown> = {}) {
	return {
		state: 'connected',
		timestamp: NOW,
		messages: 12,
		packets: 40,
		last_received_seconds: 3,
		...overrides,
	};
}

describe('collector health', () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs) {
			rmSync(dir, { recursive: true, force: true });
		}
		tempDirs.length = 0;
	});

	it('treats a connected, fresh, unpaused collector as healthy', () => {
		expect(isCollectorHealthFresh(healthyFile(), NOW)).toBe(true);
	});

	it('treats pause, disconnect, and stale health as unhealthy', () => {
		expect(
			isCollectorHealthFresh(healthyFile({ paused: 'death' }), NOW),
		).toBe(false);
		expect(
			isCollectorHealthFresh(healthyFile({ state: 'disconnected' }), NOW),
		).toBe(false);
		expect(
			isCollectorHealthFresh(healthyFile({ timestamp: NOW - 61 }), NOW),
		).toBe(false);
		expect(
			isCollectorHealthFresh(
				healthyFile({ last_received_seconds: 60 }),
				NOW,
			),
		).toBe(false);
	});

	it('does not use JSONL age when deciding collector health', () => {
		const root = mkdtempSync(join(tmpdir(), 'tqb-health-'));
		tempDirs.push(root);
		mkdirSync(join(root, 'green'));
		writeFileSync(
			collectorHealthPath(root, 'GREEN'),
			JSON.stringify(healthyFile()),
		);
		writeFileSync(join(root, 'green', 'chat.jsonl'), '');

		expect(
			shouldUseCollectorHealth({ fakeLogs: false, healthRoot: root }),
		).toBe(true);
		expect(
			readEnabledCollectorSnapshots({
				servers: ['GREEN'],
				healthRoot: root,
				nowSeconds: NOW,
				useCollectorHealth: true,
			}),
		).toEqual([{ server: 'GREEN', connected: true }]);
	});

	it('skips collector files when fake logs are enabled', () => {
		expect(
			shouldUseCollectorHealth({
				fakeLogs: true,
				healthRoot: '/p99-logger',
			}),
		).toBe(false);
	});

	it('exposes only public server names', () => {
		expect(publicServerName('GREEN')).toBe('Green');
		expect(sortPublicServerNames(['BLUE', 'GREEN'])).toEqual([
			'GREEN',
			'BLUE',
		]);
	});
});
