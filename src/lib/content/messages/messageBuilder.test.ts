import { vi } from 'vitest';
vi.mock('../../../index', () => import('../../../test/mocks/discordClient'));
vi.mock('../../../prisma/init', () => import('../../../test/mocks/prisma'));
vi.mock('../../../redis/init', () => import('../../../test/mocks/redis'));
vi.mock('../../helpers/fetchHistoricalPricing', () => ({
	fetchHistoricalPricingForItem: vi.fn(async () => null),
	fetchHistoricalPricingForItems: vi.fn(async () => ({})),
}));
vi.mock('../../../prisma/dbExecutors/playerLink', () => ({
	getPlayerLink: vi.fn(async () => null),
}));
vi.mock('../../helpers/errors', () => ({
	gracefullyHandleError: vi.fn(async () => undefined),
}));

import { describe, it, expect, beforeEach } from 'vitest';
import { EmbedBuilder } from 'discord.js';
import { Server, WatchType } from '../../../prisma/client';
import {
	blockCommandResponseBuilder,
	embeddedAuctionStreamMessageBuilder,
	formatHoverText,
	formatserverEnumToReadableString,
	type HistoricalData,
	getEmbedCharacterCount,
	listCommandResponseBuilder,
	MARKETPLACE_DIGEST_ROW_LIMIT,
	marketplaceCommandResponseBuilder,
	marketplaceDigestBuilder,
	packEmbedsForDiscord,
	playerlinkCommandResponseBuilder,
	watchCommandResponseBuilder,
	watchNotificationBuilder,
} from './messageBuilder';
import {
	fetchHistoricalPricingForItem,
	fetchHistoricalPricingForItems,
} from '../../helpers/fetchHistoricalPricing';
import { getPlayerLink } from '../../../prisma/dbExecutors/playerLink';
import type {
	MarketplaceCounterpart,
	MarketplaceWatchView,
} from '../../../prisma/dbExecutors/marketplace';
import { gracefullyHandleError } from '../../helpers/errors';
import {
	makeBlockedPlayer,
	makePlayerLink,
	makeUser,
	makeWatch,
	makeWatchWithUser,
} from '../../../test/factories';

const KNOWN_ITEM = 'FLOWING BLACK SILK SASH';
const UNKNOWN_ITEM = 'SOME MADE UP THING';

function assertEmbedWithinDiscordLimits(embed: EmbedBuilder) {
	const json = embed.toJSON();
	expect(json.fields?.length ?? 0).toBeLessThanOrEqual(25);
	expect(json.description?.length ?? 0).toBeLessThanOrEqual(4096);
	expect(json.title?.length ?? 0).toBeLessThanOrEqual(256);
	expect(json.author?.name?.length ?? 0).toBeLessThanOrEqual(256);
	expect(json.footer?.text?.length ?? 0).toBeLessThanOrEqual(2048);
	for (const field of json.fields ?? []) {
		expect(field.name.length).toBeLessThanOrEqual(256);
		expect(field.value.length).toBeLessThanOrEqual(1024);
	}
	const total =
		(json.title?.length ?? 0) +
		(json.description?.length ?? 0) +
		(json.author?.name?.length ?? 0) +
		(json.footer?.text?.length ?? 0) +
		(json.fields ?? []).reduce(
			(n, f) => n + f.name.length + f.value.length,
			0,
		);
	expect(total).toBeLessThanOrEqual(6000);
}

function assertMessageWithinDiscordLimits(embeds: EmbedBuilder[]) {
	expect(embeds.length).toBeLessThanOrEqual(10);
	expect(
		embeds.reduce(
			(total, embed) => total + getEmbedCharacterCount(embed),
			0,
		),
	).toBeLessThanOrEqual(6000);
}

function makeHistoricalData(
	overrides: Partial<HistoricalData> = {},
): HistoricalData {
	return {
		eQitemId: 1,
		itemName: 'ITEM 0',
		server: 0,
		lastWTBSeen: null,
		lastWTSSeen: null,
		totalWTSAuctionCount: 0,
		totalWTSAuctionAverage: 0,
		totalWTSLast30DaysCount: 12,
		totalWTSLast30DaysAverage: 100,
		totalWTSLast60DaysCount: 0,
		totalWTSLast60DaysAverage: 0,
		totalWTSLast90DaysCount: 0,
		totalWTSLast90DaysAverage: 0,
		totalWTSLast6MonthsCount: 0,
		totalWTSLast6MonthsAverage: 0,
		totalWTSLastYearCount: 0,
		totalWTSLastYearAverage: 0,
		totalWTBAuctionCount: 0,
		totalWTBAuctionAverage: 0,
		totalWTBLast30DaysCount: 0,
		totalWTBLast30DaysAverage: 0,
		totalWTBLast60DaysCount: 0,
		totalWTBLast60DaysAverage: 0,
		totalWTBLast90DaysCount: 0,
		totalWTBLast90DaysAverage: 0,
		totalWTBLast6MonthsCount: 0,
		totalWTBLast6MonthsAverage: 0,
		totalWTBLastYearCount: 0,
		totalWTBLastYearAverage: 0,
		...overrides,
	};
}

function fieldValueContaining(embed: EmbedBuilder, text: string): string {
	const fields = embed.toJSON().fields ?? [];
	const match = fields.find((field) => field.value.includes(text));
	return match?.value ?? '';
}

describe('watchCommandResponseBuilder', () => {
	it('uses WTS less-than-or-equal copy for a known item with a price', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({
				watchType: WatchType.WTS,
				itemName: KNOWN_ITEM,
				priceRequirement: 500,
			}),
		);
		expect(fieldValueContaining(embed, 'less than or equal to')).toContain(
			'500pp',
		);
	});

	it('uses WTB equal-to-or-greater copy for a known item with a price', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({
				watchType: WatchType.WTB,
				itemName: KNOWN_ITEM,
				priceRequirement: 500,
			}),
		);
		expect(
			fieldValueContaining(embed, 'equal to or greater than'),
		).toContain('500pp');
	});

	it('warns about unreliable parsing for an unknown item with a price', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({
				itemName: UNKNOWN_ITEM,
				priceRequirement: 500,
			}),
		);
		expect(
			fieldValueContaining(embed, 'unreliable price parsing'),
		).toBeTruthy();
	});

	it('uses known-item price copy when the watch item is an alias', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({
				watchType: WatchType.WTS,
				itemName: 'FBSS',
				priceRequirement: 500,
			}),
		);
		expect(fieldValueContaining(embed, 'less than or equal to')).toContain(
			'500pp',
		);
		expect(fieldValueContaining(embed, 'unreliable price parsing')).toBe(
			'',
		);
	});

	it('omits price-specific copy when there is no price requirement', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({ itemName: KNOWN_ITEM, priceRequirement: null }),
		);
		const value = fieldValueContaining(embed, 'This watch will trigger');
		expect(value).not.toContain('less than or equal to');
		expect(value).not.toContain('equal to or greater than');
		expect(value).not.toContain('unreliable price parsing');
	});

	it('adds a snooze field when the watch is snoozed', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({
				snoozedUntil: new Date(Date.now() + 60 * 60 * 1000),
			}),
		);
		const names = (embed.toJSON().fields ?? []).map((field) => field.name);
		expect(names.some((name) => name.includes('💤'))).toBe(true);
	});

	it('does not add a snooze field when the watch is not snoozed', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({ snoozedUntil: null }),
		);
		const names = (embed.toJSON().fields ?? []).map((field) => field.name);
		expect(names.some((name) => name.includes('💤'))).toBe(false);
	});

	it('adds a notes field when notes are present', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({ notes: 'watch these closely' }),
		);
		const names = (embed.toJSON().fields ?? []).map((field) => field.name);
		expect(names).toContain('Notes:');
	});

	it('does not add a notes field when notes are absent', () => {
		const embed = watchCommandResponseBuilder(makeWatch({ notes: null }));
		const names = (embed.toJSON().fields ?? []).map((field) => field.name);
		expect(names).not.toContain('Notes:');
	});

	it('sets author URL and thumbnail for a known item', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({ itemName: KNOWN_ITEM }),
		);
		const json = embed.toJSON();
		expect(json.author?.url).toBeTruthy();
		expect(json.author?.icon_url).toBeTruthy();
	});

	it('leaves author URL and thumbnail unset for an unknown item', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({ itemName: UNKNOWN_ITEM }),
		);
		const json = embed.toJSON();
		expect(json.author?.url).toBeUndefined();
		expect(json.author?.icon_url).toBeUndefined();
	});

	it('sets the title to the watch type plus Auction Watch', () => {
		expect(
			watchCommandResponseBuilder(
				makeWatch({ watchType: WatchType.WTS }),
			).toJSON().title,
		).toBe('WTS Auction Watch');
		expect(
			watchCommandResponseBuilder(
				makeWatch({ watchType: WatchType.WTB }),
			).toJSON().title,
		).toBe('WTB Auction Watch');
	});

	it('stays within Discord limits under hostile input', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({
				itemName: 'x'.repeat(255),
				notes: 'n'.repeat(5000),
				priceRequirement: 999999,
			}),
		);
		assertEmbedWithinDiscordLimits(embed);
	});
});

function makeCounterpart(
	id: number,
	watchOverrides: Parameters<typeof makeWatchWithUser>[0] = {},
	userOverrides: Parameters<typeof makeWatchWithUser>[1] = {},
): MarketplaceCounterpart {
	return {
		matchId: id,
		side: 'wtb',
		notified: false,
		watch: makeWatchWithUser(
			{
				id: 1000 + id,
				discordUserId: `${200 + id}`,
				watchType: WatchType.WTB,
				...watchOverrides,
			},
			{
				discordUserId: `${200 + id}`,
				discordUsername: `Trader${id}`,
				...userOverrides,
			},
		),
	};
}

// 	everything the marketplace section put on the card, across however many
// 	fields it was split into
function marketplaceText(embed: EmbedBuilder): string {
	return (embed.toJSON().fields ?? [])
		.filter(
			(field) => field.name.startsWith('🤝') || field.name === '\u200b',
		)
		.map((field) => `${field.name}\n${field.value}`)
		.join('\n');
}

describe('marketplaceDigestBuilder', () => {
	const mine = makeWatchWithUser({
		itemName: KNOWN_ITEM,
		server: Server.GREEN,
		watchType: WatchType.WTS,
	});

	it('is the watch card with who to contact added to it', () => {
		const embed = marketplaceDigestBuilder(
			mine,
			[makeCounterpart(1)],
			'New traders',
		);
		const json = embed.toJSON();

		expect(json.title).toBe("Auction Watch (you're buying)");
		expect(json.author?.name).toBe(KNOWN_ITEM);
		expect(json.fields?.[0]?.name).toBe('No Price Criteria');
		expect(json.fields?.[1]?.name).toBe('Project 1999 Green Server');
		expect(marketplaceText(embed)).toContain('<@201>');
		expect(marketplaceText(embed)).toContain('Trader1');
		assertEmbedWithinDiscordLimits(embed);
	});

	it('keeps the watch notes on the card', () => {
		const json = marketplaceDigestBuilder(
			{ ...mine, notes: 'need it for my monk' },
			[makeCounterpart(1)],
			'x',
		).toJSON();

		expect(json.fields?.some((field) => field.name === 'Notes:')).toBe(
			true,
		);
	});

	it("says what the viewer is doing in the title, and uses the caller's heading", () => {
		const embed = marketplaceDigestBuilder(
			mine,
			[makeCounterpart(1)],
			'New traders matching your watch',
		);

		expect(embed.toJSON().title).toBe("Auction Watch (you're buying)");
		expect(marketplaceText(embed)).toContain(
			'🤝 New traders matching your watch',
		);
	});

	it.each([
		[
			WatchType.WTS,
			KNOWN_ITEM,
			4500,
			"You'll be alerted to anyone selling this for 4.5k or less.",
		],
		[
			WatchType.WTB,
			KNOWN_ITEM,
			4500,
			"You'll be alerted to anyone buying this for 4.5k or more.",
		],
		[
			WatchType.WTS,
			KNOWN_ITEM,
			null,
			"You'll be alerted to anyone selling this.",
		],
		[
			WatchType.WTB,
			UNKNOWN_ITEM,
			4500,
			"You'll be alerted to anyone buying this. Due to unreliable price parsing",
		],
	])(
		'never prints a raw watch type anywhere on the card (%s, %s, price %s)',
		(watchType, itemName, priceRequirement, priceText) => {
			const embed = marketplaceDigestBuilder(
				makeWatchWithUser({ watchType, itemName, priceRequirement }),
				[makeCounterpart(1, { priceRequirement: 500 })],
				'x',
			);
			const json = embed.toJSON();

			expect(json.fields?.[0]?.value).toContain(priceText);
			expect(JSON.stringify(json)).not.toMatch(/WTB|WTS/);
		},
	);

	it('calls the owner of a WTB watch the seller and never prints a raw watch type', () => {
		const text = marketplaceText(
			marketplaceDigestBuilder(
				mine,
				[
					makeCounterpart(1, {
						watchType: WatchType.WTB,
						priceRequirement: 500,
					}),
				],
				'x',
			),
		);

		expect(text).toContain('selling, asking 500');
		expect(text).not.toMatch(/WTB|WTS/);
	});

	it('calls the owner of a WTS watch the buyer and never prints a raw watch type', () => {
		const text = marketplaceText(
			marketplaceDigestBuilder(
				makeWatchWithUser({ watchType: WatchType.WTB }),
				[
					makeCounterpart(1, {
						watchType: WatchType.WTS,
						priceRequirement: 500,
					}),
				],
				'x',
			),
		);

		expect(text).toContain('buying, offering up to 500');
		expect(text).not.toMatch(/WTB|WTS/);
	});

	it("titles a WTB watch's card with the owner as the seller", () => {
		const embed = marketplaceDigestBuilder(
			makeWatchWithUser({ watchType: WatchType.WTB }),
			[makeCounterpart(1)],
			'x',
		);

		expect(embed.toJSON().title).toBe("Auction Watch (you're selling)");
	});

	it('says so when the counterpart set no price', () => {
		const text = marketplaceText(
			marketplaceDigestBuilder(
				mine,
				[makeCounterpart(1, { priceRequirement: null })],
				'x',
			),
		);

		expect(text).toContain('no price set');
	});

	it('caps the rows and points at /marketplace for the rest', () => {
		const counterparts = Array.from({ length: 50 }, (_, i) =>
			makeCounterpart(i + 1),
		);

		const embed = marketplaceDigestBuilder(mine, counterparts, 'x');
		const text = marketplaceText(embed);

		expect(text.match(/<@\d+>/g)).toHaveLength(
			MARKETPLACE_DIGEST_ROW_LIMIT,
		);
		expect(text).toContain(
			`…and ${50 - MARKETPLACE_DIGEST_ROW_LIMIT} more. Use /marketplace`,
		);
		assertEmbedWithinDiscordLimits(embed);
	});

	it('splits rows across fields rather than overflowing one, with long notes and usernames', () => {
		const counterparts = Array.from({ length: 50 }, (_, i) =>
			makeCounterpart(
				i + 1,
				{ priceRequirement: 123456 },
				{ discordUsername: 'u'.repeat(32) },
			),
		);

		const embed = marketplaceDigestBuilder(
			{ ...mine, notes: 'n'.repeat(5000) },
			counterparts,
			'New traders matching your watch',
		);
		const sectionFields = (embed.toJSON().fields ?? []).filter(
			(field) => field.name.startsWith('🤝') || field.name === '\u200b',
		);

		expect(sectionFields.length).toBeGreaterThan(1);
		expect(sectionFields[0].name).toMatch(/^🤝 /);
		expect(marketplaceText(embed).match(/<@\d+>/g)).toHaveLength(
			MARKETPLACE_DIGEST_ROW_LIMIT,
		);
		assertEmbedWithinDiscordLimits(embed);
		assertMessageWithinDiscordLimits([embed]);
	});

	it('shows the newest counterparts, in the order given', () => {
		const text = marketplaceText(
			marketplaceDigestBuilder(
				mine,
				[makeCounterpart(9), makeCounterpart(3)],
				'x',
			),
		);

		expect(text.indexOf('Trader9')).toBeLessThan(text.indexOf('Trader3'));
	});

	it('spells out that a listed watch can be contacted, in the footer', () => {
		const footer = marketplaceDigestBuilder(
			mine,
			[makeCounterpart(1)],
			'x',
		).toJSON().footer?.text;

		expect(footer).toContain(
			'Listed: traders with a matching watch can see and contact you',
		);
		expect(footer).toContain('/marketplace hide');
	});

	it('leaves the marketplace section off an unlisted watch, and says it is hidden in the footer', () => {
		const embed = marketplaceDigestBuilder(
			{ ...mine, isPublicallyTradeable: false },
			[makeCounterpart(1)],
			'x',
		);

		expect(embed.toJSON().footer?.text).toContain(
			'Not listed: other traders cannot see this watch',
		);
		expect(marketplaceText(embed)).toBe('');
		expect(JSON.stringify(embed.toJSON())).not.toContain('<@201>');
	});

	it('spells out that a snoozed watch stays listed but is not messaged', () => {
		const footer = marketplaceDigestBuilder(
			{ ...mine, snoozedUntil: new Date(Date.now() + 60 * 60 * 1000) },
			[makeCounterpart(1)],
			'x',
		).toJSON().footer?.text;

		expect(footer).toContain(
			'Snoozed: you stay listed, but will not be messaged',
		);
	});

	it('leaves the marketplace section off an ended watch and offers to restore it', () => {
		const embed = marketplaceDigestBuilder(
			{ ...mine, active: false },
			[makeCounterpart(1)],
			'x',
		);

		expect(marketplaceText(embed)).toBe('');
		expect(embed.toJSON().footer?.text).toContain('has ended');
		expect(embed.toJSON().footer?.text).toContain('restore');
	});

	it('says so when nothing matches', () => {
		const text = marketplaceText(marketplaceDigestBuilder(mine, [], 'x'));

		expect(text).toContain('No traders match');
	});
});

describe('marketplaceCommandResponseBuilder', () => {
	const user = makeUser();

	function makeView(
		id: number,
		counterparts: MarketplaceCounterpart[] = [],
		overrides: Parameters<typeof makeWatchWithUser>[0] = {},
	): MarketplaceWatchView {
		return {
			watch: makeWatchWithUser({
				id,
				itemName: `ITEM ${id}`,
				watchType: WatchType.WTS,
				server: Server.GREEN,
				...overrides,
			}),
			counterparts,
		};
	}

	it('has a field per watch, grouped under its server', () => {
		const embeds = marketplaceCommandResponseBuilder(
			[
				makeView(1, [makeCounterpart(1)]),
				makeView(2, [], { server: Server.BLUE }),
			],
			user,
			[],
		).map((e) => e.toJSON());

		expect(embeds.map((e) => e.author?.name)).toEqual([
			'Project 1999 Green Server',
			'Project 1999 Blue Server',
		]);
		expect(embeds[0].fields?.[0]?.name).toContain('Item 1');
		expect(embeds[0].fields?.[0]?.name).toContain('buying');
		expect(embeds[0].fields?.[0]?.value).toContain('<@201>');
	});

	it('marks listed, snoozed and unlisted watches differently, and says why for unlisted', () => {
		const fields = marketplaceCommandResponseBuilder(
			[
				makeView(1),
				makeView(2, [], {
					snoozedUntil: new Date(Date.now() + 60 * 60 * 1000),
				}),
				makeView(3, [], { isPublicallyTradeable: false }),
			],
			user,
			[],
		)[0].toJSON().fields;

		expect(fields?.[0].name).toContain('🤝');
		expect(fields?.[0].value).toBe('No matching traders yet.');
		expect(fields?.[1].name).toContain('💤');
		expect(fields?.[2].name).toContain('🚫');
		expect(fields?.[2].value).toContain('Not listed');
	});

	it('splits a watch with more counterparts than fit in one field into continuation fields', () => {
		const counterparts = Array.from({ length: 12 }, (_, i) =>
			makeCounterpart(i + 1),
		);

		const fields = marketplaceCommandResponseBuilder(
			[makeView(1, counterparts)],
			user,
			[],
		)[0].toJSON().fields;

		expect(fields).toHaveLength(2);
		expect(fields?.[0].value.match(/<@\d+>/g)).toHaveLength(8);
		expect(fields?.[1].name).toContain('cont.');
		expect(fields?.[1].value.match(/<@\d+>/g)).toHaveLength(4);
		// 	every counterpart is reachable somewhere, not merely counted
		for (const counterpart of counterparts) {
			expect(
				fields?.some((field) =>
					field.value.includes(
						`<@${counterpart.watch.discordUserId}>`,
					),
				),
			).toBe(true);
		}
	});

	it('reaches every counterpart across multiple watches with large backlogs', () => {
		const counterpartsA = Array.from({ length: 20 }, (_, i) =>
			makeCounterpart(i + 1),
		);
		const counterpartsB = Array.from({ length: 20 }, (_, i) =>
			makeCounterpart(i + 21),
		);

		const embeds = marketplaceCommandResponseBuilder(
			[
				makeView(1, counterpartsA),
				makeView(2, counterpartsB, { server: Server.BLUE }),
			],
			user,
			[],
		);

		for (const embed of embeds) {
			assertEmbedWithinDiscordLimits(embed);
		}
		const allValues = embeds
			.flatMap((embed) => embed.toJSON().fields ?? [])
			.map((field) => field.value)
			.join('\n');
		for (const counterpart of [...counterpartsA, ...counterpartsB]) {
			expect(allValues).toContain(
				`<@${counterpart.watch.discordUserId}>`,
			);
		}
	});

	it('notes a global snooze without hiding the listings', () => {
		const embeds = marketplaceCommandResponseBuilder(
			[makeView(1)],
			makeUser({ snoozedUntil: new Date(Date.now() + 60 * 60 * 1000) }),
			[],
		).map((e) => e.toJSON());

		expect(embeds[0].fields?.[0].value).toContain(
			'Global snooze is active',
		);
		expect(embeds[0].fields?.[0].value).toContain('you stay listed');
		expect(embeds).toHaveLength(2);
	});

	it('lists hidden traders, and how to undo it, so the state is readable', () => {
		const embeds = marketplaceCommandResponseBuilder([makeView(1)], user, [
			'300',
			'400',
		]).map((e) => e.toJSON());

		const hidden = embeds[embeds.length - 1]?.fields?.[0];
		expect(hidden?.name).toBe('Hidden traders');
		expect(hidden?.value).toContain('<@300>');
		expect(hidden?.value).toContain('<@400>');
		expect(hidden?.value).toContain('/marketplace unhide');
	});

	it('shows no hidden section when nothing is hidden', () => {
		const embeds = marketplaceCommandResponseBuilder(
			[makeView(1)],
			user,
			[],
		);

		expect(
			embeds.some(
				(e) => e.toJSON().fields?.[0]?.name === 'Hidden traders',
			),
		).toBe(false);
	});

	it('ends with the hint for hiding a trader', () => {
		const embeds = marketplaceCommandResponseBuilder(
			[makeView(1)],
			user,
			[],
		);

		expect(embeds[embeds.length - 1]?.toJSON().footer?.text).toContain(
			'/marketplace hide',
		);
	});

	it('always fits Discord, however many watches and counterparts there are', () => {
		const counterparts = Array.from({ length: 8 }, (_, i) =>
			makeCounterpart(
				i + 1,
				{ priceRequirement: 1_500_000 },
				{
					discordUsername: 'A'.repeat(32),
				},
			),
		);
		const views = Array.from({ length: 60 }, (_, i) =>
			makeView(i + 1, counterparts, { itemName: 'X'.repeat(200) }),
		);

		const embeds = marketplaceCommandResponseBuilder(views, user, []);

		for (const embed of embeds) {
			assertEmbedWithinDiscordLimits(embed);
		}
		expect(() => packEmbedsForDiscord(embeds)).not.toThrow();
	});

	it('returns nothing for a user with no watches', () => {
		expect(marketplaceCommandResponseBuilder([], user, [])).toEqual([]);
	});
});

describe('watchNotificationBuilder', () => {
	beforeEach(() => {
		vi.mocked(fetchHistoricalPricingForItem).mockResolvedValue(null);
		vi.mocked(getPlayerLink).mockResolvedValue(null);
	});

	it('describes a WTS watch as selling with player, item, and server', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser({
				watchType: WatchType.WTS,
				itemName: KNOWN_ITEM,
				server: Server.BLUE,
			}),
			'Soandso',
			undefined,
			'auction line',
		);
		const description = embed.toJSON().description ?? '';
		expect(description).toContain('**Soandso**');
		expect(description).toContain('selling');
		expect(description).toContain('Flowing Black Silk Sash');
		expect(description).toContain('Blue Server');
	});

	it('describes a WTB watch as buying', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser({ watchType: WatchType.WTB }),
			'Soandso',
			undefined,
			'auction line',
		);
		expect(embed.toJSON().description ?? '').toContain('buying');
	});

	it('includes formatted price when a price is provided', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser(),
			'Soandso',
			1500,
			'auction line',
		);
		expect(embed.toJSON().description ?? '').toContain('for **1.5k**');
	});

	it('omits the price clause when no price is provided', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser(),
			'Soandso',
			undefined,
			'auction line',
		);
		const description = embed.toJSON().description ?? '';
		expect(description).not.toMatch(/for \*\*/);
	});

	it('logs and falls back to unknown item when itemName is empty', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser({ itemName: '   ' }),
			'Soandso',
			undefined,
			'auction line',
		);
		expect(gracefullyHandleError).toHaveBeenCalled();
		expect(embed.toJSON().author?.name).toBe('unknown item');
		expect(embed.toJSON().description ?? '').toContain('Unknown Item');
	});

	it('adds historical pricing fields when data is present', async () => {
		vi.mocked(fetchHistoricalPricingForItem).mockResolvedValue(
			makeHistoricalData(),
		);
		const embed = await watchNotificationBuilder(
			makeWatchWithUser(),
			'Soandso',
			100,
			'auction line',
		);
		const names = (embed.toJSON().fields ?? []).map((field) => field.name);
		expect(names).toContain('Historical Pricing (WTS)');
		expect(names).toContain('Historical Pricing (WTB)');
	});

	it('adds no historical pricing fields when data is null', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser(),
			'Soandso',
			100,
			'auction line',
		);
		const names = (embed.toJSON().fields ?? []).map((field) => field.name);
		expect(names).not.toContain('Historical Pricing (WTS)');
		expect(names).not.toContain('Historical Pricing (WTB)');
	});

	it('formats the player link mention without a stray slash', async () => {
		vi.mocked(getPlayerLink).mockResolvedValue({
			id: 1,
			discordUserId: '42',
			server: Server.BLUE,
			player: 'Soandso',
			linkCode: null,
			linkCodeExpiry: null,
		});

		const embed = await watchNotificationBuilder(
			makeWatchWithUser(),
			'Soandso',
			undefined,
			'msg',
		);

		const description = embed.toJSON().description ?? '';
		expect(description).toContain('**Soandso** (<@42>)');
		expect(description).not.toContain('/<@42>');
	});

	it('keeps the title within 256 characters for a 255-character item name', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser({ itemName: 'x'.repeat(255) }),
			'Soandso',
			undefined,
			'auction line',
		);
		expect((embed.toJSON().title ?? '').length).toBeLessThanOrEqual(256);
	});

	it('truncates description when auctionMessage exceeds 4096 characters', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser(),
			'Soandso',
			100,
			'm'.repeat(5000),
		);
		expect((embed.toJSON().description ?? '').length).toBeLessThanOrEqual(
			4096,
		);
	});

	it('stays within Discord limits under hostile input', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser({
				itemName: 'x'.repeat(255),
				notes: 'n'.repeat(5000),
			}),
			'Soandso',
			999999,
			'a'.repeat(5000),
		);
		assertEmbedWithinDiscordLimits(embed);
	});
});

describe('listCommandResponseBuilder', () => {
	it('groups watches by server with one field per watch', () => {
		const embeds = listCommandResponseBuilder(
			[
				makeWatch({ id: 1, server: Server.BLUE, itemName: 'BLUE ONE' }),
				makeWatch({
					id: 2,
					server: Server.GREEN,
					itemName: 'GREEN ONE',
				}),
			],
			makeUser(),
		);
		const authors = embeds.map((embed) => embed.toJSON().author?.name);
		expect(authors).toContain('Project 1999 Blue Server');
		expect(authors).toContain('Project 1999 Green Server');
		expect(
			embeds.reduce((n, e) => n + (e.toJSON().fields ?? []).length, 0),
		).toBe(2);
	});

	it('does not produce embeds with empty fields and respects the 25-field limit', () => {
		const blueWatches = Array.from({ length: 30 }, (_, i) =>
			makeWatch({
				id: i + 1,
				server: Server.BLUE,
				itemName: `BLUE ITEM ${i}`,
			}),
		);
		const greenWatches = Array.from({ length: 5 }, (_, i) =>
			makeWatch({
				id: 100 + i,
				server: Server.GREEN,
				itemName: `GREEN ITEM ${i}`,
			}),
		);

		const embeds = listCommandResponseBuilder(
			[...blueWatches, ...greenWatches],
			makeUser(),
		);

		for (const embed of embeds) {
			const fields = embed.toJSON().fields ?? [];
			expect(fields.length).toBeGreaterThan(0);
			expect(fields.length).toBeLessThanOrEqual(25);
		}
	});

	it('prepends a global snooze embed when the user is snoozed', () => {
		const embeds = listCommandResponseBuilder(
			[makeWatch()],
			makeUser({ snoozedUntil: new Date(Date.now() + 60 * 60 * 1000) }),
		);
		expect((embeds[0].toJSON().fields ?? [])[0]?.value).toContain(
			'Global snooze is active',
		);
	});

	it('does not prepend a global snooze embed when the user is not snoozed', () => {
		const embeds = listCommandResponseBuilder([makeWatch()], makeUser());
		expect((embeds[0].toJSON().fields ?? [])[0]?.value).not.toContain(
			'Global snooze is active',
		);
	});

	it('caps the message with a truncation notice when watches exceed Discord limits', () => {
		const watches = Array.from({ length: 230 }, (_, i) =>
			makeWatch({
				id: i + 1,
				server: Server.BLUE,
				itemName: `ITEM ${i}`,
			}),
		);
		const embeds = listCommandResponseBuilder(watches, makeUser());
		assertMessageWithinDiscordLimits(embeds);
		const lastField = (embeds[embeds.length - 1]?.toJSON().fields ?? [])[0];
		expect(lastField?.value).toContain('Some have been omitted');
	});

	it('does not throw on empty watches', () => {
		expect(() => listCommandResponseBuilder([], makeUser())).not.toThrow();
		expect(listCommandResponseBuilder([], makeUser())).toEqual([]);
	});

	it('stays within Discord limits under hostile input', () => {
		const watches = Array.from({ length: 200 }, (_, i) =>
			makeWatch({
				id: i + 1,
				itemName: `HOSTILE ITEM ${i}`,
				priceRequirement: 999999,
			}),
		);
		const embeds = listCommandResponseBuilder(watches, makeUser());
		for (const embed of embeds) {
			assertEmbedWithinDiscordLimits(embed);
		}
		assertMessageWithinDiscordLimits(embeds);
	});
});

describe('embeddedAuctionStreamMessageBuilder', () => {
	beforeEach(() => {
		vi.mocked(fetchHistoricalPricingForItems).mockResolvedValue({});
		vi.mocked(getPlayerLink).mockResolvedValue(null);
	});

	it('chunks item fields across embeds when there are more than 25 items', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS lots of stuff',
			{
				selling: Array.from({ length: 30 }, (_, i) => ({
					item: `ITEM ${i}`,
				})),
				buying: [],
			},
		);

		for (const embed of embeds) {
			expect((embed.toJSON().fields ?? []).length).toBeLessThanOrEqual(
				25,
			);
		}
		expect(embeds.length).toBeLessThanOrEqual(10);
		const totalFields = embeds.reduce(
			(sum, embed) => sum + (embed.toJSON().fields ?? []).length,
			0,
		);
		expect(totalFields).toBe(30);
	});

	it('caps at 10 embeds and drops excess items beyond 250', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS lots of stuff',
			{
				selling: Array.from({ length: 260 }, (_, i) => ({
					item: `ITEM ${i}`,
				})),
				buying: [],
			},
		);
		expect(embeds).toHaveLength(10);
		const totalFields = embeds.reduce(
			(sum, embed) => sum + (embed.toJSON().fields ?? []).length,
			0,
		);
		expect(totalFields).toBe(250);
	});

	it('puts author and description only on the first embed and footer only on the last', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS ITEM 0',
			{
				selling: Array.from({ length: 30 }, (_, i) => ({
					item: `ITEM ${i}`,
				})),
				buying: [],
			},
		);
		expect(embeds[0].toJSON().author?.name).toContain('[ WTS ]');
		expect(embeds[0].toJSON().description).toBeTruthy();
		expect(embeds[1].toJSON().author).toBeUndefined();
		expect(embeds[1].toJSON().description).toBeUndefined();
		expect(embeds[0].toJSON().footer).toBeUndefined();
		expect(embeds[embeds.length - 1]?.toJSON().footer?.text).toContain(
			'Blue',
		);
	});

	it('returns one embed and infers WTS from raw text when no items parsed', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS nothing parsed here',
			{ selling: [], buying: [] },
		);
		expect(embeds).toHaveLength(1);
		expect(embeds[0].toJSON().author?.name).toContain('[ WTS ]');
	});

	it('infers WTB from raw text when no items parsed', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTB nothing parsed here',
			{ selling: [], buying: [] },
		);
		expect(embeds[0].toJSON().author?.name).toContain('[ WTB ]');
	});

	it('infers WTS/WTB from raw text when both appear and no items parsed', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS foo WTB bar',
			{ selling: [], buying: [] },
		);
		expect(embeds[0].toJSON().author?.name).toContain('[ WTS/WTB ]');
	});

	it('prefixes field names when both buying and selling items are present', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS ITEM A WTB ITEM B',
			{
				selling: [{ item: 'ITEM A', price: 100 }],
				buying: [{ item: 'ITEM B', price: 200 }],
			},
		);
		const names = (embeds[0].toJSON().fields ?? []).map(
			(field) => field.name,
		);
		expect(names.some((name) => name.startsWith('WTS:'))).toBe(true);
		expect(names.some((name) => name.startsWith('WTB:'))).toBe(true);
	});

	it('does not prefix field names when only one type is present', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS ITEM A',
			{
				selling: [{ item: 'ITEM A', price: 100 }],
				buying: [],
			},
		);
		const names = (embeds[0].toJSON().fields ?? []).map(
			(field) => field.name,
		);
		expect(names.every((name) => !name.startsWith('WTS:'))).toBe(true);
		expect(names.every((name) => !name.startsWith('WTB:'))).toBe(true);
	});

	it('assigns the same timestamp and server color to every embed', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.GREEN,
			'WTS lots of stuff',
			{
				selling: Array.from({ length: 30 }, (_, i) => ({
					item: `ITEM ${i}`,
				})),
				buying: [],
			},
		);
		const timestamps = embeds.map((embed) => embed.toJSON().timestamp);
		const colors = embeds.map((embed) => embed.toJSON().color);
		expect(new Set(timestamps).size).toBe(1);
		expect(new Set(colors).size).toBe(1);
	});

	it('truncates description when auctionText exceeds 4096 characters', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			't'.repeat(5000),
			{ selling: [], buying: [] },
		);
		expect(
			(embeds[0].toJSON().description ?? '').length,
		).toBeLessThanOrEqual(4096);
	});

	it('renders a zero average as a price rather than a dash', async () => {
		const historicalData = makeHistoricalData({
			totalWTSLast30DaysAverage: 0,
		});
		vi.mocked(fetchHistoricalPricingForItems).mockResolvedValue({
			'ITEM 0': historicalData,
		});

		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS ITEM 0',
			{ selling: [{ item: 'ITEM 0' }], buying: [] },
		);

		const allValues = embeds.flatMap((embed) =>
			(embed.toJSON().fields ?? []).map((field) => field.value ?? ''),
		);
		expect(allValues.some((value) => value.includes('Avg: -'))).toBe(false);
	});

	it('stays within Discord limits under hostile input', async () => {
		const embeds = await embeddedAuctionStreamMessageBuilder(
			'Soandso',
			Server.BLUE,
			'WTS lots of expensive stuff',
			{
				selling: Array.from({ length: 200 }, (_, i) => ({
					item: `ITEM ${i}`,
					price: 999999,
				})),
				buying: [],
			},
		);
		for (const embed of embeds) {
			assertEmbedWithinDiscordLimits(embed);
		}
		const batches = packEmbedsForDiscord(embeds);
		expect(batches.length).toBeGreaterThan(1);
		for (const batch of batches) {
			assertMessageWithinDiscordLimits(batch);
		}
	});
});

describe('playerlinkCommandResponseBuilder', () => {
	it('returns an embed when the link has a server', () => {
		const embed = playerlinkCommandResponseBuilder(makePlayerLink());
		expect(embed).toBeInstanceOf(EmbedBuilder);
		expect(embed?.toJSON().title).toBe('Soandso (BLUE)');
	});

	it('returns undefined when the link has no server', () => {
		expect(
			playerlinkCommandResponseBuilder(makePlayerLink({ server: null })),
		).toBeUndefined();
	});

	it('stays within Discord limits under hostile input', () => {
		const embed = playerlinkCommandResponseBuilder(
			makePlayerLink({ player: 'x'.repeat(240) }),
		);
		if (embed) {
			assertEmbedWithinDiscordLimits(embed);
		}
	});
});

describe('blockCommandResponseBuilder', () => {
	it('names the blocked player in the title', () => {
		const embed = blockCommandResponseBuilder(
			makeBlockedPlayer({ player: 'BLOCKEDGUY', server: Server.RED }),
		);
		expect(embed.toJSON().title).toBe('--- BLOCKEDGUY ---');
		expect(embed.toJSON().author?.name).toBe('Player Block');
	});

	it('stays within Discord limits under hostile input', () => {
		assertEmbedWithinDiscordLimits(
			blockCommandResponseBuilder(
				makeBlockedPlayer({ player: 'x'.repeat(240) }),
			),
		);
	});
});

describe('formatHoverText', () => {
	it('produces markdown link syntax with hover text', () => {
		expect(
			formatHoverText('Item', 'https://wiki.example.com/item', 'hover'),
		).toBe('[Item](https://wiki.example.com/item "hover")');
	});

	it('escapes double quotes inside hover text', () => {
		expect(
			formatHoverText(
				'Item',
				'https://wiki.example.com/item',
				'say "hi"',
			),
		).toBe('[Item](https://wiki.example.com/item "say \'hi\'")');
	});

	it('falls back to WIKI_BASE_URL when wikiUrl is empty', () => {
		expect(formatHoverText('Item', '', 'hover')).toBe(
			'[Item](https://wiki.example.com "hover")',
		);
	});

	it('uses the default hover text when none is provided', () => {
		expect(formatHoverText('Item', 'https://wiki.example.com/item')).toBe(
			'[Item](https://wiki.example.com/item " ")',
		);
	});
});

describe('formatserverEnumToReadableString', () => {
	it('formats BLUE as Blue', () => {
		expect(formatserverEnumToReadableString(Server.BLUE)).toBe('Blue');
	});

	it('formats GREEN as Green', () => {
		expect(formatserverEnumToReadableString(Server.GREEN)).toBe('Green');
	});

	it('formats RED as Red', () => {
		expect(formatserverEnumToReadableString(Server.RED)).toBe('Red');
	});
});

describe('notes field length', () => {
	beforeEach(() => {
		vi.mocked(fetchHistoricalPricingForItem).mockResolvedValue(null);
	});

	it('truncates long notes in watchCommandResponseBuilder', () => {
		const embed = watchCommandResponseBuilder(
			makeWatch({ notes: 'x'.repeat(2000) }),
		);
		for (const field of embed.toJSON().fields ?? []) {
			expect(field.value?.length ?? 0).toBeLessThanOrEqual(1024);
		}
	});

	it('truncates long notes in watchNotificationBuilder', async () => {
		const embed = await watchNotificationBuilder(
			makeWatchWithUser({ notes: 'x'.repeat(2000) }),
			'Soandso',
			100,
			'msg',
		);
		for (const field of embed.toJSON().fields ?? []) {
			expect(field.value?.length ?? 0).toBeLessThanOrEqual(1024);
		}
	});
});
