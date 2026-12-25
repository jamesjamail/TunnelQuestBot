import { vi } from 'vitest';
vi.mock('../../index', () => import('../../test/mocks/discordClient'));
vi.mock('../../prisma/init', () => import('../../test/mocks/prisma'));
vi.mock('../../redis/init', () => import('../../test/mocks/redis'));
vi.mock('../helpers/errors', () => ({
	gracefullyHandleError: vi.fn(async () => undefined),
}));

import { EventEmitter } from 'events';
import {
	appendFileSync,
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from 'discord.js';
import {
	client as mockClient,
	makeTextChannelStub,
	resetChannelCache,
} from '../../test/mocks/discordClient';
import { prisma } from '../../test/mocks/prisma';
import { redis } from '../../test/mocks/redis';
import { resetConfigCache } from '../../config';
import { collectorHealthPath } from './collectorHealth';
import {
	pollPresenceMonitor,
	setPresenceRuntimeReady,
	startPresenceMonitor,
	stopPresenceMonitor,
} from './presenceMonitor';
import {
	recordLogLine,
	recordStreamPost,
	recordWatchRefresh,
	registerLogReader,
	resetHealthSignals,
} from './signals';

type ServerName = 'GREEN' | 'BLUE';
type Notice = {
	content: string;
	allowedMentions: { parse: string[] };
	nonce: string;
	enforceNonce: boolean;
};

const NEVER = () => new Promise<never>(() => undefined);
const BOTH = 'Watching: Green, Blue';
const GREEN_DOWN = 'Watching: Blue (Green offline)';

describe('presence monitor', () => {
	let root: string;
	let nowMs: number;
	let collectors: Record<ServerName, boolean>;
	let greenHealth: Record<string, unknown>;
	const setPresence = vi.fn();
	const errorChannel = makeTextChannelStub('errors');
	const send = errorChannel.send as unknown as ReturnType<typeof vi.fn>;
	const fakeClient = Object.assign(new EventEmitter(), {
		user: { setPresence },
		isReady: () => true,
		channels: mockClient.channels,
	}) as unknown as Client;

	const logPath = (server: ServerName) =>
		join(root, server.toLowerCase(), 'chat.jsonl');
	const presence = () =>
		setPresence.mock.lastCall?.[0].activities[0].state as
			| string
			| undefined;
	const sent = () => send.mock.calls.map(([notice]) => notice as Notice);
	const notices = () =>
		sent().map(({ content, allowedMentions }) => ({
			content,
			allowedMentions,
		}));

	function useLogPath(server: ServerName, path: string) {
		process.env[`SERVERS_${server}_LOG_FILE_PATH`] = path;
		resetConfigCache();
	}

	function writeCollectorHealth() {
		for (const server of ['GREEN', 'BLUE'] as const) {
			writeFileSync(
				collectorHealthPath(root, server),
				JSON.stringify({
					state: collectors[server] ? 'connected' : 'disconnected',
					timestamp: nowMs / 1000,
					last_received_seconds: 2,
					...(server === 'GREEN' ? greenHealth : {}),
				}),
			);
		}
	}

	async function poll() {
		writeCollectorHealth();
		await pollPresenceMonitor();
		//	notices are sent in the background
		await new Promise((resolve) => setImmediate(resolve));
	}

	//	polls every 15 seconds, as production does
	async function pollFor(seconds: number) {
		for (let elapsed = 0; elapsed < seconds; elapsed += 15) {
			nowMs += 15_000;
			await poll();
		}
	}

	function start() {
		startPresenceMonitor(fakeClient, {
			healthRoot: root,
			now: () => nowMs,
			probeTimeoutMs: 20,
			setIntervalFn: (() => 0) as unknown as typeof setInterval,
			clearIntervalFn: (() =>
				undefined) as unknown as typeof clearInterval,
		});
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'tqb-presence-'));
		nowMs = 1_700_000_000_000;
		collectors = { GREEN: true, BLUE: true };
		greenHealth = {};
		process.env.FAKE_LOGS = 'false';
		for (const server of ['GREEN', 'BLUE'] as const) {
			mkdirSync(join(root, server.toLowerCase()));
			writeFileSync(logPath(server), '');
			useLogPath(server, logPath(server));
		}
		delete process.env.SERVERS_RED_STREAM_CHANNEL_CLASSIC_ID;
		delete process.env.SERVERS_RED_STREAM_CHANNEL_EMBEDDED_ID;
		resetConfigCache();
		resetChannelCache();
		vi.mocked(mockClient.channels.fetch).mockResolvedValue(
			errorChannel as never,
		);
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		setPresenceRuntimeReady(true);
	});

	afterEach(() => {
		stopPresenceMonitor();
		resetHealthSignals();
		process.env.FAKE_LOGS = 'true';
		delete process.env.SERVERS_BLUE_LOG_FILE_PATH;
		delete process.env.SERVERS_GREEN_LOG_FILE_PATH;
		process.env.SERVERS_RED_STREAM_CHANNEL_CLASSIC_ID = 'RED-classic';
		process.env.SERVERS_RED_STREAM_CHANNEL_EMBEDDED_ID = 'RED-embedded';
		redis.ping.mockImplementation(async () => 'PONG');
		prisma.watch.findFirst.mockImplementation(async () => null);
		rmSync(root, { recursive: true, force: true });
	});

	it('shows every connected server and stays quiet with no auctions', async () => {
		start();
		registerLogReader('GREEN', logPath('GREEN'));
		await poll();
		expect(presence()).toBe(BOTH);

		await pollFor(600);
		expect(presence()).toBe(BOTH);
		expect(send).not.toHaveBeenCalled();
	});

	it('pings @everyone once when one server goes offline, then posts recovery', async () => {
		start();
		await poll();
		collectors.GREEN = false;
		await pollFor(195);
		expect(presence()).toBe(BOTH);
		expect(send).not.toHaveBeenCalled();

		await pollFor(120);
		expect(presence()).toBe(GREEN_DOWN);
		expect(notices()).toEqual([
			{
				content: [
					'@everyone TunnelQuestBot health alert',
					'- Green is offline: logger is not connected to the game server',
					'Watching: Blue (Green offline).',
				].join('\n'),
				allowedMentions: { parse: ['everyone'] },
			},
		]);

		collectors.GREEN = true;
		await pollFor(120);
		expect(presence()).toBe(BOTH);
		expect(notices()).toHaveLength(2);
		expect(notices()[1]).toEqual({
			content: 'TunnelQuestBot recovered: Green. Watching: Green, Blue.',
			allowedMentions: { parse: [] },
		});
	});

	it('alerts separately when the second server also goes offline', async () => {
		start();
		await poll();
		collectors.GREEN = false;
		await pollFor(210);
		collectors.BLUE = false;
		await pollFor(210);

		expect(presence()).toBe('Offline');
		expect(notices()).toHaveLength(2);
		expect(notices()[1].content).toContain('Blue is offline');
		expect(notices()[1].content).not.toContain('Green');
	});

	it('ignores collector health for a server that reads its log elsewhere', async () => {
		const elsewhere = join(root, '..', `${Date.now()}-eqlog.txt`);
		writeFileSync(elsewhere, '');
		try {
			useLogPath('GREEN', elsewhere);
			collectors.GREEN = false;
			start();
			await poll();
			expect(presence()).toBe(BOTH);
		} finally {
			rmSync(elsewhere);
		}
	});

	it.each(['shardReady', 'shardResume'] as const)(
		'republishes presence on %s',
		async (event) => {
			const emit = () =>
				(fakeClient as unknown as EventEmitter).emit(event, 0);
			start();
			await poll();
			setPresence.mockClear();
			emit();
			expect(presence()).toBe(BOTH);

			stopPresenceMonitor();
			setPresence.mockClear();
			emit();
			expect(setPresence).not.toHaveBeenCalled();
		},
	);

	it('retries an alert that Discord did not accept', async () => {
		start();
		await poll();
		send.mockRejectedValueOnce(new Error('discord down'));
		collectors.GREEN = false;
		await pollFor(210);
		expect(send).toHaveBeenCalledTimes(1);

		await pollFor(60);
		expect(send).toHaveBeenCalledTimes(2);
	});

	it('waits for a slow alert instead of sending it twice', async () => {
		let deliver: () => void = () => undefined;
		send.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					deliver = resolve;
				}),
		);
		start();
		await poll();
		greenHealth = { paused: 'death' };
		await pollFor(300);
		expect(presence()).toBe(GREEN_DOWN);
		expect(send).toHaveBeenCalledTimes(1);

		deliver();
		await pollFor(60);
		expect(send).toHaveBeenCalledTimes(1);
		expect(sent()[0]).toMatchObject({
			nonce: expect.stringMatching(/^\d+$/),
			enforceNonce: true,
		});
	});

	it('reports a steady outage while the other server flaps', async () => {
		start();
		await poll();
		collectors.GREEN = false;
		for (let index = 0; index < 15; index += 1) {
			collectors.BLUE = !collectors.BLUE;
			await pollFor(15);
		}

		expect(presence()).toBe(GREEN_DOWN);
		expect(notices()).toHaveLength(1);
	});

	it('does not alert on a dropped session that logs back in', async () => {
		start();
		await poll();
		const droppedAt = nowMs / 1000;
		//	written once at the drop, then left alone while waiting and logging in
		greenHealth = { state: 'disconnected', timestamp: droppedAt };
		await pollFor(30);
		greenHealth = { state: 'connecting', timestamp: droppedAt + 30 };
		await pollFor(150);
		greenHealth = { last_received_seconds: null };
		await pollFor(15);
		greenHealth = {};
		await pollFor(300);

		expect(setPresence).toHaveBeenCalledTimes(1);
		expect(presence()).toBe(BOTH);
		expect(send).not.toHaveBeenCalled();
	});

	it('alerts on a paused collector without waiting for a reconnect', async () => {
		start();
		await poll();
		greenHealth = { state: 'stopped', paused: 'death' };
		await pollFor(60);
		expect(presence()).toBe(GREEN_DOWN);
		expect(notices()[0].content).toContain('logger is paused');
		expect(notices()[0].content).not.toContain('death');
	});

	it('gives a lasting problem found mid-reconnect its own debounce', async () => {
		start();
		await poll();
		collectors.GREEN = false;
		await pollFor(90);
		mockClient.channels.cache.delete('GREEN-classic');
		await pollFor(45);
		expect(presence()).toBe(BOTH);

		await pollFor(15);
		expect(presence()).toBe(GREEN_DOWN);
	});

	it('does not call a slow collector login an outage', async () => {
		collectors = { GREEN: false, BLUE: false };
		start();
		await poll();
		await pollFor(60);
		expect(setPresence).not.toHaveBeenCalled();

		collectors.BLUE = true;
		await pollFor(15);
		expect(presence()).toBe('Watching: Blue');

		await pollFor(90);
		collectors.GREEN = true;
		await pollFor(15);
		expect(presence()).toBe(BOTH);
		expect(send).not.toHaveBeenCalled();
	});

	it('alerts when startup never finishes', async () => {
		setPresenceRuntimeReady(false);
		start();
		await poll();
		await pollFor(165);
		expect(setPresence).not.toHaveBeenCalled();

		await pollFor(15);
		expect(presence()).toBe('Offline');
		expect(notices()[0].content).toContain('Bot startup problem');
	});

	it.each([
		['Redis errors', () => redis.ping.mockRejectedValue(new Error('x'))],
		['Redis hangs', () => redis.ping.mockImplementation(NEVER)],
	])('goes offline when %s', async (_name, breakIt) => {
		start();
		await poll();
		breakIt();
		await pollFor(60);
		expect(presence()).toBe('Offline');
		expect(notices()[0].content).toContain('Redis problem: not responding');
	});

	it.each([
		[
			'errors',
			() => prisma.watch.findFirst.mockRejectedValue(new Error('x')),
		],
		['hangs', () => prisma.watch.findFirst.mockImplementation(NEVER)],
	])('goes offline when the database %s', async (_name, breakIt) => {
		start();
		await poll();
		breakIt();
		await pollFor(60);
		expect(presence()).toBe('Offline');
		expect(notices()[0].content).toContain(
			'Database problem: not responding',
		);
	});

	it('goes offline when watches stop refreshing', async () => {
		start();
		recordWatchRefresh(nowMs);
		await poll();
		await pollFor(165);
		expect(presence()).toBe(BOTH);

		await pollFor(75);
		expect(presence()).toBe('Offline');
		expect(notices()[0].content).toContain(
			'watches are not being refreshed',
		);
	});

	it('takes a server offline when its log grows but is not read', async () => {
		start();
		registerLogReader('GREEN', logPath('GREEN'));
		await poll();

		appendFileSync(logPath('GREEN'), 'read\n');
		recordLogLine('GREEN');
		await pollFor(120);
		expect(presence()).toBe(BOTH);

		appendFileSync(logPath('GREEN'), 'stuck\n');
		await pollFor(120);
		expect(presence()).toBe(GREEN_DOWN);
		expect(notices()[0].content).toContain('the bot is not reading it');

		recordLogLine('GREEN');
		await pollFor(60);
		expect(presence()).toBe(BOTH);
	});

	it('does not wait for a line that log rotation removed', async () => {
		start();
		registerLogReader('GREEN', logPath('GREEN'));
		await poll();
		appendFileSync(logPath('GREEN'), 'rotated away before it was read\n');
		await pollFor(15);
		writeFileSync(logPath('GREEN'), '');
		await pollFor(300);
		expect(presence()).toBe(BOTH);
		expect(send).not.toHaveBeenCalled();
	});

	it('takes a server offline when its log file disappears', async () => {
		start();
		registerLogReader('GREEN', logPath('GREEN'));
		await poll();
		rmSync(logPath('GREEN'));
		await pollFor(60);
		expect(presence()).toBe(GREEN_DOWN);
		expect(notices()[0].content).not.toContain(root);
	});

	it('takes a server offline after repeated posting failures', async () => {
		start();
		await poll();
		recordStreamPost('GREEN', 'classic', false, nowMs);
		recordStreamPost('GREEN', 'classic', false, nowMs);
		await pollFor(60);
		expect(presence()).toBe(BOTH);

		recordStreamPost('GREEN', 'classic', false, nowMs);
		await pollFor(60);
		expect(presence()).toBe(GREEN_DOWN);
		expect(notices()[0].content).toContain(
			'posting to the classic stream channel is failing',
		);

		recordStreamPost('GREEN', 'classic', true);
		await pollFor(60);
		expect(presence()).toBe(BOTH);
	});

	it('recovers from posting failures without needing an auction', async () => {
		start();
		await poll();
		const fail = () => recordStreamPost('GREEN', 'classic', false, nowMs);
		for (let index = 0; index < 3; index += 1) fail();
		await pollFor(60);
		expect(presence()).toBe(GREEN_DOWN);

		await pollFor(300);
		expect(presence()).toBe(BOTH);
		expect(notices()).toHaveLength(2);
		expect(notices()[1].content).toContain('recovered');

		fail();
		await pollFor(60);
		expect(presence()).toBe(BOTH);
	});

	it('takes a server offline when a stream channel is gone or forbidden', async () => {
		start();
		await poll();
		mockClient.channels.cache.delete('GREEN-embedded');
		await pollFor(60);
		expect(presence()).toBe(GREEN_DOWN);

		const forbidden = makeTextChannelStub('GREEN-embedded');
		forbidden.permissionsFor.mockReturnValue({ has: () => false });
		mockClient.channels.cache.set('GREEN-embedded', forbidden);
		await pollFor(60);
		expect(presence()).toBe(GREEN_DOWN);
		expect(notices()).toHaveLength(1);
	});
});
