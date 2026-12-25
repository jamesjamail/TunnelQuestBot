import { describe, expect, it } from 'vitest';
import { utcBuildDate } from '../scripts/compose.mjs';
import { devVersionFromTags } from '../scripts/dev-version.mjs';
import { tunnelQuestBuildDate, versionReply } from '../src/lib/devVersion';

describe('local dev version', () => {
	it('uses the highest semver tag and appends -dev', () => {
		expect(
			devVersionFromTags([
				'v1.2.0',
				'v1.10.0',
				'v1.4.0-rc.1',
				'v1.4.0',
				'latest',
				'v1.4',
			]),
		).toBe('1.10.0-dev');
	});

	it('keeps a pre-release when it is the highest tag', () => {
		expect(devVersionFromTags(['v1.4.0', 'v1.4.1-rc.2'])).toBe(
			'1.4.1-rc.2-dev',
		);
	});

	it('is dev when the checkout has no semver tags', () => {
		expect(devVersionFromTags(['', 'latest', 'v1'])).toBe('dev');
	});
});

describe('image build date', () => {
	it('stamps UTC without milliseconds', () => {
		expect(utcBuildDate(new Date('2026-12-24T01:15:00.123Z'))).toBe(
			'2026-12-24T01:15:00Z',
		);
	});

	it('accepts only a stamped UTC build time', () => {
		expect(tunnelQuestBuildDate('2026-12-24T01:15:00Z')).toBe(
			'2026-12-24T01:15:00Z',
		);
		expect(tunnelQuestBuildDate('')).toBeUndefined();
		expect(tunnelQuestBuildDate('2026-12-24')).toBeUndefined();
	});

	it('adds the build date to /version when the image stamped one', () => {
		expect(versionReply('1.5.0', '2026-12-24T01:15:00Z')).toBe(
			'TunnelQuestBot version: 1.5.0 (built 2026-12-24T01:15:00Z)',
		);
		expect(versionReply('1.5.0', undefined)).toBe(
			'TunnelQuestBot version: 1.5.0',
		);
	});
});
