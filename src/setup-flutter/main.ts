import * as cache from "@actions/cache";
import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as tc from "@actions/tool-cache";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetch } from "../utils.js";

const flutterRepo = "https://github.com/flutter/flutter";
const isWin = /^win/.test(process.platform);
const isMac = process.platform === "darwin";

export const dartOS = isWin ? "windows" : (isMac ? "macos" : "linux");

async function run() {
	try {
		const flutterChannel = core.getInput("channel", { required: true }).trim();
		const source = (core.getInput("source") || "archive").trim().toLowerCase();
		const runDoctor = getOptionalBooleanInput("doctor", false);
		const useCache = getOptionalBooleanInput("cache", false);

		if (source !== "archive" && source !== "git")
			throw new Error(`Invalid source "${source}". Expected "archive" or "git".`);

		let useGit = source === "git";
		if (!useGit && (flutterChannel === "master" || flutterChannel === "main")) {
			core.info(`Channel "${flutterChannel}" does not have prebuilt release archives; falling back to git.`);
			useGit = true;
		}

		const flutterSdkPath = useGit
			? await setupFromGit(flutterChannel, useCache)
			: await setupFromArchive(flutterChannel, useCache);

		core.addPath(path.join(flutterSdkPath, "bin"));
		core.addPath(path.join(flutterSdkPath, "bin", "cache", "dart-sdk", "bin"));
		core.setOutput("flutter-sdk", flutterSdkPath);

		// Quote the executable path for @actions/exec's `argStringToArray` (only escape `"`
		// because `argStringToArray` doubles `\\` inside quotes, which breaks Windows paths).
		const flutterCommand = `"${getFlutterBin(flutterSdkPath).replace(/"/g, "\\\"")}"`;
		await exec.exec(flutterCommand, ["config", "--no-analytics"]);
		if (runDoctor)
			await exec.exec(flutterCommand, ["doctor", "-v"]);
	} catch (error: unknown) {
		const errorMessage = error instanceof Error
			? error.message
			: (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string")
				? error.message
				: "<unknown error>";
		core.setFailed(errorMessage);
	}
}

function getOptionalBooleanInput(name: string, defaultValue: boolean): boolean {
	const value = core.getInput(name);
	if (!value)
		return defaultValue;
	return core.getBooleanInput(name);
}

function getFlutterBin(flutterSdkPath: string): string {
	return path.join(flutterSdkPath, "bin", isWin ? "flutter.bat" : "flutter");
}

function createTempInstallDir(): string {
	const tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), "flutter-"));
	// Resolve symlinks because the Dart analysis server will resolve them
	// and sometimes give errors about types not matching across them.
	return fs.realpathSync.native(tempFolder);
}

async function setupFromGit(flutterChannel: string, useCache: boolean): Promise<string> {
	if (useCache)
		core.info("Skipping Flutter SDK cache for git source.");
	core.setOutput("cache-hit", "false");

	const folder = createTempInstallDir();
	await exec.exec(
		"git",
		["clone", "--single-branch", "--branch", flutterChannel, flutterRepo],
		{ cwd: folder },
	);

	return path.join(folder, "flutter");
}

async function setupFromArchive(flutterChannel: string, useCache: boolean): Promise<string> {
	const url = `https://storage.googleapis.com/flutter_infra_release/releases/releases_${dartOS}.json`;
	let releases: FlutterReleaseJson;
	try {
		releases = JSON.parse(await fetch(url)) as FlutterReleaseJson;
	} catch (e) {
		throw new Error(`Failed to download Flutter releases from ${url}: ${e}`);
	}
	const hash = releases.current_release[flutterChannel];
	if (!hash)
		throw new Error(`Unable to find a release for channel ${flutterChannel}`);

	const arch = process.arch === "arm64" ? "arm64" : "x64";
	const release = releases.releases.find((r) => r.hash === hash && (r.dart_sdk_arch ?? "x64") === arch);
	if (!release)
		throw new Error(`Unable to find release for hash ${hash} and arch ${arch}`);

	if (!useCache) {
		core.setOutput("cache-hit", "false");
		const folder = createTempInstallDir();
		return downloadAndExtractArchive(releases.base_url, release, flutterChannel, arch, folder);
	}

	const toolCacheRoot = process.env.RUNNER_TOOL_CACHE || os.tmpdir();
	fs.mkdirSync(toolCacheRoot, { recursive: true });
	// Resolve symlinks on the cache root so cached paths stay canonical across runs.
	const resolvedToolCacheRoot = fs.realpathSync.native(toolCacheRoot);
	const cacheParentDir = path.join(
		resolvedToolCacheRoot,
		"flutter",
		`${flutterChannel}-${release.version ?? release.hash}-${arch}`,
	);
	const flutterSdkPath = path.join(cacheParentDir, "flutter");
	const flutterBin = getFlutterBin(flutterSdkPath);

	const cacheAvailable = cache.isFeatureAvailable();
	if (!cacheAvailable) {
		core.info("Actions cache service is not available; skipping cache.");
		core.setOutput("cache-hit", "false");
		fs.mkdirSync(cacheParentDir, { recursive: true });
		return downloadAndExtractArchive(releases.base_url, release, flutterChannel, arch, cacheParentDir);
	}

	const cacheKey = `flutter-${dartOS}-${flutterChannel}-${arch}-${release.hash}`;
	let matchedKey: string | undefined;
	try {
		matchedKey = await cache.restoreCache([cacheParentDir], cacheKey);
	} catch (error: unknown) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		core.warning(`Failed to restore Flutter SDK cache (falling back to download): ${errorMessage}`);
	}

	if (matchedKey && fs.existsSync(flutterBin)) {
		core.info(`Restored Flutter ${release.version ?? flutterChannel} (${arch}) from cache (key: ${matchedKey}).`);
		core.setOutput("cache-hit", "true");
		return flutterSdkPath;
	}

	if (matchedKey) {
		core.warning(`Restored cache key "${matchedKey}" did not contain ${flutterBin}; downloading fresh archive.`);
		fs.rmSync(cacheParentDir, { recursive: true, force: true });
	}

	core.setOutput("cache-hit", "false");
	fs.mkdirSync(cacheParentDir, { recursive: true });
	await downloadAndExtractArchive(releases.base_url, release, flutterChannel, arch, cacheParentDir);

	// Save immediately after extraction (before later workflow steps mutate the SDK)
	// and treat save failures as warnings so cache races or read-only fork tokens never fail CI.
	try {
		core.info(`Saving Flutter SDK to cache (key: ${cacheKey}, path: ${cacheParentDir})...`);
		const cacheId = await cache.saveCache([cacheParentDir], cacheKey);
		if (cacheId !== -1)
			core.info(`Saved Flutter SDK cache (id: ${cacheId}).`);
	} catch (error: unknown) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		core.warning(`Failed to save Flutter SDK cache: ${errorMessage}`);
	}

	return flutterSdkPath;
}

async function downloadAndExtractArchive(
	baseUrl: string,
	release: FlutterReleaseEntry,
	flutterChannel: string,
	arch: string,
	folder: string,
): Promise<string> {
	const archiveUrl = `${baseUrl}/${release.archive}`;
	core.info(`Downloading Flutter ${release.version ?? flutterChannel} (${arch}) from ${archiveUrl}...`);
	const archivePath = await tc.downloadTool(archiveUrl);
	try {
		if (release.archive.endsWith(".zip"))
			await tc.extractZip(archivePath, folder);
		else if (release.archive.endsWith(".tar.xz"))
			await tc.extractTar(archivePath, folder, "xJ");
		else
			await tc.extractTar(archivePath, folder);
	} finally {
		fs.rmSync(archivePath, { force: true });
	}

	return path.join(folder, "flutter");
}

interface FlutterReleaseEntry {
	hash: string;
	version?: string;
	dart_sdk_arch?: string;
	archive: string;
}

interface FlutterReleaseJson {
	base_url: string;
	current_release: { [key: string]: string };
	releases: FlutterReleaseEntry[];
}

void run();
