#!/usr/bin/env node
// docker compose with the local dev version and build date baked into the image.
// Plain `docker compose build` leaves TUNNELQUESTBOT_VERSION at its Dockerfile
// default of `dev`, because .git is not in the build context, and it leaves
// TUNNELQUESTBOT_BUILD_DATE empty.

import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { devVersion } from './dev-version.mjs';

export function utcBuildDate(now = new Date()) {
	return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const env = { ...process.env };
	if (!env.TUNNELQUESTBOT_VERSION) {
		env.TUNNELQUESTBOT_VERSION = devVersion();
	}
	if (!env.TUNNELQUESTBOT_BUILD_DATE) {
		env.TUNNELQUESTBOT_BUILD_DATE = utcBuildDate();
	}

	const result = spawnSync('docker', ['compose', ...process.argv.slice(2)], {
		env,
		stdio: 'inherit',
		shell: process.platform === 'win32',
	});

	process.exit(result.status === null ? 1 : result.status);
}
