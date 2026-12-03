import * as cache from "@actions/cache";
import * as core from "@actions/core";

async function run() {
	try {
		const cacheKey = core.getState("cache-key");
		const cachePath = core.getState("cache-path");
		if (!cacheKey || !cachePath)
			return;

		if (!cache.isFeatureAvailable()) {
			core.info("Actions cache service is not available; skipping cache save.");
			return;
		}

		core.info(`Saving Flutter SDK to cache (key: ${cacheKey}, path: ${cachePath})...`);
		const cacheId = await cache.saveCache([cachePath], cacheKey);
		if (cacheId !== -1)
			core.info(`Saved Flutter SDK cache (id: ${cacheId}).`);
	} catch (error: unknown) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		core.warning(`Failed to save Flutter SDK cache: ${errorMessage}`);
	}
}

void run();
