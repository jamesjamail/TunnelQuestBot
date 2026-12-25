import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Host runs have no baked version. The release image always sets
// TUNNELQUESTBOT_VERSION, including the explicit "dev" used for CI builds.
export function localDevVersion(): string {
	const script = join(process.cwd(), 'scripts', 'dev-version.mjs');
	if (!existsSync(script)) return 'dev';
	try {
		const output = execFileSync(process.execPath, [script], {
			encoding: 'utf8',
			timeout: 5000,
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
		return output || 'dev';
	} catch {
		return 'dev';
	}
}

export function tunnelQuestVersion(baked: string | undefined): string {
	if (baked) return baked;
	return localDevVersion();
}

const BUILD_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// Release and CI images bake the UTC Docker build time. Host runs and plain
// compose builds leave it empty, so /version still reports only the version.
export function tunnelQuestBuildDate(
	baked: string | undefined,
): string | undefined {
	if (baked && BUILD_DATE.test(baked)) return baked;
	return undefined;
}

export function versionReply(
	bakedVersion: string | undefined,
	bakedBuildDate: string | undefined,
): string {
	const version = tunnelQuestVersion(bakedVersion);
	const built = tunnelQuestBuildDate(bakedBuildDate);
	if (!built) return `TunnelQuestBot version: ${version}`;
	return `TunnelQuestBot version: ${version} (built ${built})`;
}
