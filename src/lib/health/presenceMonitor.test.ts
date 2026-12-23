import { vi } from 'vitest';
vi.mock('../../index', () => import('../../test/mocks/discordClient'));
vi.mock('../helpers/errors', () => ({
	gracefullyHandleError: vi.fn(async () => undefined),
}));

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from 'discord.js';
import { ActivityType } from 'discord.js';
import { gracefullyHandleError } from '../helpers/errors';
import { client, makeTextChannelStub } from '../../test/mocks/discordClient';
import { resetConfigCache } from '../../config';
import { collectorHealthPath } from './collectorHealth';
import {
	pollPresenceMonitor,
	setPresenceRuntimeReady,
	startPresenceMonitor,
	stopPresenceMonitor,
} from './presenceMonitor';
import { unhealthyAlertMessage } from './presence';

const NOW_MS = 1_700_000_000_000;

function writeHealth(
	root: string,
	server: 'green' | 'blue' | 'red',
	body: Record<string, unknown>,
) {
	mkdirSync(join(root, server), { recursive: true });
	writeFileSync(
		collectorHealthPath(root, server.toUpperCase() as 'GREEN'),
		JSON.stringify(body),
	);
}

function connectedHealth(nowSeconds: number) {
	return {
		state: 'connected',
		timestamp: nowSeconds,
		messages: 4,
		packets: 9,
		last_received_seconds: 2,
	};
}

describe('presence monitor', () => {
	const tempDirs: string[] = [];
	let nowMs = NOW_MS;
	const setPresence = vi.fn(async () => undefined);
	const fakeClient = {
		user: { setPresence },
		isReady: () => true,
		channels: client.channels,
	} as unknown as Client;

	beforeEach(() => {
		nowMs = NOW_MS;
		setPresence.mockClear();
		vi.mocked(gracefullyHandleError).mockClear();
		vi.mocked(client.channels.fetch).mockResolvedValue(
			makeTextChannelStub() as never,
		);
		process.env.FAKE_LOGS = 'false';
		process.env.SERVERS_BLUE_LOG_FILE_PATH = '/p99-logger/blue/chat.jsonl';
		process.env.SERVERS_GREEN_LOG_FILE_PATH =
			'/p99-logger/green/chat.jsonl';
		delete process.env.SERVERS_RED_STREAM_CHANNEL_CLASSIC_ID;
		delete process.env.SERVERS_RED_STREAM_CHANNEL_EMBEDDED_ID;
		resetConfigCache();
		setPresenceRuntimeReady(true);
	});

	afterEach(() => {
		stopPresenceMonitor();
		process.env.FAKE_LOGS = 'true';
		delete process.env.SERVERS_BLUE_LOG_FILE_PATH;
		delete process.env.SERVERS_GREEN_LOG_FILE_PATH;
		process.env.SERVERS_RED_STREAM_CHANNEL_CLASSIC_ID = 'RED-classic';
		process.env.SERVERS_RED_STREAM_CHANNEL_EMBEDDED_ID = 'RED-embedded';
		resetConfigCache();
		for (const dir of tempDirs) {
			rmSync(dir, { recursive: true, force: true });
		}
		tempDirs.length = 0;
	});

	function start(healthRoot: string, extra: Record<string, unknown> = {}) {
		startPresenceMonitor(fakeClient, {
			healthRoot,
			now: () => nowMs,
			debounceMs: 45_000,
			startupGraceMs: 90_000,
			setIntervalFn: (() => 0) as unknown as typeof setInterval,
			clearIntervalFn: (() =>
				undefined) as unknown as typeof clearInterval,
			...extra,
		});
	}

	it('publishes Watching text when enabled collectors are connected', async () => {
		const root = mkdtempSync(join(tmpdir(), 'tqb-presence-'));
		tempDirs.push(root);
		const nowSeconds = Math.floor(nowMs / 1000);
		writeHealth(root, 'green', connectedHealth(nowSeconds));
		writeHealth(root, 'blue', connectedHealth(nowSeconds));

		start(root);
		await pollPresenceMonitor();

		expect(setPresence).toHaveBeenCalledWith({
			status: 'online',
			activities: [
				{
					name: 'Watching: Green, Blue',
					type: ActivityType.Custom,
					state: 'Watching: Green, Blue',
				},
			],
		});
		expect(gracefullyHandleError).not.toHaveBeenCalled();
	});

	it('shows remaining servers when one enabled collector drops', async () => {
		const root = mkdtempSync(join(tmpdir(), 'tqb-presence-'));
		tempDirs.push(root);
		const nowSeconds = Math.floor(nowMs / 1000);
		writeHealth(root, 'green', connectedHealth(nowSeconds));
		writeHealth(root, 'blue', connectedHealth(nowSeconds));

		start(root);
		await pollPresenceMonitor();

		writeHealth(root, 'green', {
			...connectedHealth(nowSeconds),
			state: 'disconnected',
		});
		await pollPresenceMonitor();
		expect(setPresence).toHaveBeenLastCalledWith(
			expect.objectContaining({
				activities: [
					expect.objectContaining({
						state: 'Watching: Green, Blue',
					}),
				],
			}),
		);

		nowMs += 45_000;
		const laterSeconds = Math.floor(nowMs / 1000);
		writeHealth(root, 'green', {
			state: 'disconnected',
			timestamp: laterSeconds,
			last_received_seconds: 2,
		});
		writeHealth(root, 'blue', connectedHealth(laterSeconds));
		await pollPresenceMonitor();

		expect(setPresence).toHaveBeenLastCalledWith({
			status: 'online',
			activities: [
				{
					name: 'Watching: Blue (Green offline)',
					type: ActivityType.Custom,
					state: 'Watching: Blue (Green offline)',
				},
			],
		});
		expect(gracefullyHandleError).not.toHaveBeenCalled();
	});

	it('alerts the error channel once when the system becomes unhealthy', async () => {
		const root = mkdtempSync(join(tmpdir(), 'tqb-presence-'));
		tempDirs.push(root);
		const nowSeconds = Math.floor(nowMs / 1000);
		writeHealth(root, 'green', connectedHealth(nowSeconds));
		writeHealth(root, 'blue', connectedHealth(nowSeconds));

		start(root);
		await pollPresenceMonitor();
		expect(gracefullyHandleError).not.toHaveBeenCalled();

		writeHealth(root, 'green', {
			...connectedHealth(nowSeconds),
			state: 'stopped',
			paused: 'death',
		});
		writeHealth(root, 'blue', {
			...connectedHealth(nowSeconds),
			state: 'disconnected',
		});

		await pollPresenceMonitor();
		expect(gracefullyHandleError).not.toHaveBeenCalled();

		nowMs += 45_000;
		const laterSeconds = Math.floor(nowMs / 1000);
		writeHealth(root, 'green', {
			state: 'stopped',
			paused: 'death',
			timestamp: laterSeconds,
			last_received_seconds: 2,
		});
		writeHealth(root, 'blue', {
			state: 'disconnected',
			timestamp: laterSeconds,
			last_received_seconds: 2,
		});

		await pollPresenceMonitor();
		await pollPresenceMonitor();

		expect(setPresence).toHaveBeenLastCalledWith({
			status: 'dnd',
			activities: [
				{
					name: 'Offline',
					type: ActivityType.Custom,
					state: 'Offline',
				},
			],
		});
		expect(gracefullyHandleError).toHaveBeenCalledTimes(1);
		const alert = vi.mocked(gracefullyHandleError).mock.calls[0]?.[0];
		expect(alert).toBeInstanceOf(Error);
		expect((alert as Error).message).toBe(unhealthyAlertMessage());
		expect((alert as Error).message).not.toContain('death');
	});

	it('does not treat a quiet JSONL file as unhealthy', async () => {
		const root = mkdtempSync(join(tmpdir(), 'tqb-presence-'));
		tempDirs.push(root);
		const nowSeconds = Math.floor(nowMs / 1000);
		writeHealth(root, 'green', connectedHealth(nowSeconds));
		writeHealth(root, 'blue', connectedHealth(nowSeconds));
		writeFileSync(join(root, 'green', 'chat.jsonl'), '');

		start(root);
		await pollPresenceMonitor();

		expect(setPresence).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'online' }),
		);
		expect(gracefullyHandleError).not.toHaveBeenCalled();
	});
});
