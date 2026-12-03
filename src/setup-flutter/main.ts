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

		if (source !== "archive" && source !== "git")
			throw new Error(`Invalid source "${source}". Expected "archive" or "git".`);

		let tempFolder = fs.mkdtempSync(path.join(os.tmpdir(), "flutter-"));
		// Resolve symlinks because the Dart analysis server will resolve them
		// and sometimes give errors about types not matching across them.
		tempFolder = fs.realpathSync.native(tempFolder);

		let useGit = source === "git";
		if (!useGit && (flutterChannel === "master" || flutterChannel === "main")) {
			core.info(`Channel "${flutterChannel}" does not have prebuilt release archives; falling back to git.`);
			useGit = true;
		}

		const flutterSdkPath = useGit
			? await gitClone(flutterChannel, tempFolder)
			: await downloadArchive(flutterChannel, tempFolder);

		core.addPath(path.join(flutterSdkPath, "bin"));
		core.addPath(path.join(flutterSdkPath, "bin", "cache", "dart-sdk", "bin"));
		core.setOutput("flutter-sdk", flutterSdkPath);

		const flutterBin = path.join(flutterSdkPath, "bin", isWin ? "flutter.bat" : "flutter");
		await exec.exec(flutterBin, ["config", "--no-analytics"]);
		if (runDoctor)
			await exec.exec(flutterBin, ["doctor", "-v"]);
	} catch (error: unknown) {
		const errorMessage = error instanceof Error
			? error.message
			: (typeof error === "object" && error !== null && "message" in error && typeof (error as { message: unknown }).message === "string")
				? (error as { message: string }).message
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

async function gitClone(flutterChannel: string, folder: string) {
	await exec.exec(
		"git",
		["clone", "--single-branch", "--branch", flutterChannel, flutterRepo],
		{ cwd: folder },
	);

	return path.join(folder, "flutter");
}

async function downloadArchive(flutterChannel: string, folder: string) {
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

	const archiveUrl = `${releases.base_url}/${release.archive}`;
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

interface FlutterReleaseJson {
	base_url: string;
	current_release: { [key: string]: string };
	releases: Array<{
		hash: string;
		version?: string;
		dart_sdk_arch?: string;
		archive: string;
	}>;
}

void run();
