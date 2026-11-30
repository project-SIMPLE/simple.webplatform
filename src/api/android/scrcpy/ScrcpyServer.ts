import uWS, { type TemplatedApp } from "uWebSockets.js";
import fs from "node:fs/promises";
import { getLogger, type Logger } from "@logtape/logtape";
import type { Adb } from "@yume-chan/adb";
import { AdbScrcpyClient, AdbScrcpyExitedError, AdbScrcpyOptions5_0_1 } from "@yume-chan/adb-scrcpy";
import { BIN, VERSION } from "@yume-chan/fetch-scrcpy-server";
import { DefaultServerPath, type ScrcpyVideoStreamPacket } from "@yume-chan/scrcpy";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";
import { encodeVideoFrame } from "../../../common/videoFrame.ts";
import { resolveToolkitAsset } from "../../infra/ToolkitAssets.ts";
import type { AdbManager } from "../adb/AdbManager.ts";
import { isInvertedAspectRatio } from "./aspect.ts";
import { type ClientCodecSupport, chooseUseH265, isCodecReport } from "./codec.ts";
import { resetDisplaySizeOverride } from "./display.ts";

// Override the log function
const logger = getLogger(["android", "ScrcpyServer"]);

// Key of the scrcpy server binary in the SEA asset store (see scripts/build-sea-*.mjs)
export const SCRCPY_SERVER_ASSET = "scrcpy-server";

// How a video frame may be dropped: a delta frame needs every frame since the last keyframe
type VideoFrameKind = "configuration" | "keyframe" | "delta";

// At most one encoder reset (fresh keyframe) per device in this window
const KEYFRAME_REQUEST_INTERVAL_MS = 2000;

// How long every viewer must have been able to decode H.265 before the streams switch back to it.
// A switch restarts every headset stream (a few seconds without video for everyone), and pages
// reconnect their control socket on reload or page change: without this wait, reloading the page
// of an H.264-only viewer would switch H.264 -> H.265 -> H.264.
const CODEC_UPGRADE_DELAY_MS = 15_000;

// Viewers only ever send a codec report (~100 bytes). maxPayloadLength limits what the server
// RECEIVES; it has no effect on the size of the video frames it sends.
const VIEWER_MAX_PAYLOAD_BYTES = 16 * 1024;
// Seconds without an answer before a viewer is closed (uWS pings it first). An H.264-only viewer
// that vanished from the WiFi keeps every stream on H.264 until then.
const VIEWER_IDLE_TIMEOUT_S = 32;

// Crop (and rotation) isolating a single eye of the headset's stereo feed.
// Returns undefined for unknown devices: no cropping is applied.
export function deviceCrop(deviceModel: string, flipWidth: boolean): { crop: string; angle?: number } | undefined {
	if (deviceModel === "Quest_3S") {
		return { crop: flipWidth ? "1570:1482:170:150" : "1482:1570:170:150" };
	}
	if (deviceModel === "Quest_3") {
		return { angle: 21, crop: flipWidth ? "1570:1482:300:250" : "1482:1570:300:250" };
	}
	return undefined;
}

export function buildScrcpyOptions(useH265: boolean, crop: ReturnType<typeof deviceCrop>) {
	return new AdbScrcpyOptions5_0_1(
		{
			// scrcpy options
			// No videoCodecOptions: let the Android encoder choose its own profile/level.
			// Decoding is done by WebCodecs in the browser, which supports any H264/H265 profile.
			videoCodec: useH265 ? "h265" : "h264",
			// Video settings
			video: true,
			maxSize: 1570,
			maxFps: 30,
			videoBitRate: 8000000, // 8Mbps - Default value
			// Android soft settings
			stayAwake: true,
			keepActive: true, // Keep device active v4.0
			// Clean feed
			audio: false,
			control: true,
			// Device-specific crop. flipWidth swaps width↔height to handle devices that
			// report an inverted aspect ratio on the first connection.
			...crop,
		},
		// The server refuses any client announcing another version than its own.
		{ version: VERSION },
	);
}

type ScrcpyClient = AdbScrcpyClient<ReturnType<typeof buildScrcpyOptions>>;

export class ScrcpyServer {
	// =======================
	// WebSocket
	private readonly wsServer!: TemplatedApp;
	private readonly wsClients: Set<uWS.WebSocket<unknown>>; // control channel: codec negotiation + stream_available announcements
	private readonly streamClients: Map<string, Set<uWS.WebSocket<{ streamId: string }>>>; // per-device data sockets, keyed by device IP
	private readonly activeStreams: Set<string>; // device IPs with a live scrcpy session (used to validate /stream/:id upgrades)
	private readonly scrcpyClientsByIp: Map<string, ScrcpyClient>; // for triggering config reset on new device socket

	// Per socket. Past this uWS drops the message and keeps the connection; video stays far below
	// it, frames being skipped from dropThreshold on.
	private readonly maxBackpressure: number = 8 * 1024 * 1024;
	// Video queued past this is skipped instead of sent. About 1 s at the 8 Mbps bitrate: the
	// former 6 MB let a slow viewer fall about 6 s behind before any frame was dropped.
	private readonly dropThreshold: number = 1024 * 1024;
	// Data sockets that lost a frame and skip delta frames until a keyframe reaches them
	private readonly waitingForKeyframe = new Set<uWS.WebSocket<{ streamId: string }>>();
	// Last time a keyframe was requested from each device, to rate-limit encoder resets
	private readonly lastKeyframeRequest = new Map<string, number>();

	// Codec every stream uses: H.265 while every viewer decodes it (see codec.ts). Starts optimistic.
	private useH265: boolean = true;
	// What each control client (viewer) reported it can decode, until it disconnects
	private readonly codecReports = new Map<uWS.WebSocket<unknown>, ClientCodecSupport>();
	// Pending switch back to H.265, cancelled if an H.264-only viewer shows up in the meantime
	private codecUpgradeTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly codecUpgradeDelayMs: number = CODEC_UPGRADE_DELAY_MS;
	// Codec switches run one after the other: each one closes and restarts every stream
	private codecSwitches: Promise<void> = Promise.resolve();

	// IPs that currently have an active startStreaming supervisor loop running.
	private readonly activeStartStreaming = new Set<string>();
	// Latest pending startStreaming call per IP, queued while a session is still running.
	// Only the most recent call is kept — older ones are overwritten.
	// When the running session exits, the pending call is executed automatically.
	private readonly pendingStartStreaming = new Map<string, () => void>();
	// Set when a session detects an inverted aspect ratio — signals the supervisor loop
	// to flip the crop on the next restart. Cleared when startStreaming exits.
	private readonly flipWidthForIp = new Map<string, boolean>();

	// =======================
	// Scrcpy server
	private server: Buffer | null = null;

	private readonly adbManager!: AdbManager;

	constructor(adbManager: AdbManager) {
		// Set global variables
		logger.info(`Using codec ${this.useH265 ? "h265" : "h264"}`);

		// Set local variables
		this.adbManager = adbManager;

		this.wsClients = new Set<uWS.WebSocket<unknown>>();
		this.streamClients = new Map();
		this.activeStreams = new Set();
		this.scrcpyClientsByIp = new Map();

		const host = process.env.WEB_APPLICATION_HOST || "0.0.0.0";
		const port = parseInt(process.env.VIDEO_WS_PORT || "8082", 10);

		try {
			this.wsServer = uWS.App();
			logger.info(`Creating video stream server on: ws://${host}:${port}`);
		} catch (e) {
			logger.error("Failed to create a new websocket {e}", { e });
		}

		this.wsServer.listen(host, port, (token) => {
			if (token) {
				logger.info(`Video stream server listening on: ws://${host}:${port}`);
			} else {
				logger.error("Failed to listen on the specified port and host");
			}
		});

		this.wsServer.ws("/*", {
			compression: uWS.DISABLED, // messages of ~100 bytes: nothing to gain
			maxPayloadLength: VIEWER_MAX_PAYLOAD_BYTES,
			maxBackpressure: this.maxBackpressure,
			idleTimeout: VIEWER_IDLE_TIMEOUT_S,
			// Send pings to uphold a stable connection
			sendPingsAutomatically: true,

			open: (ws) => {
				this.wsClients.add(ws);
				logger.debug("Control client connected");
				// Send authoritative list of currently active streams so the client can sync
				ws.send(JSON.stringify({ type: "stream_list", streamIds: [...this.activeStreams] }), false);
			},

			drain: (ws) => {
				logger
					.getChild("Drain")
					.info(`Backpressure drained, streaming should be back to normal, buffered: ${ws.getBufferedAmount()}`);
			},

			message: (ws, message) => {
				try {
					const jsonMessage: unknown = JSON.parse(Buffer.from(message).toString());
					logger.debug("Received message from streaming client:\n{jsonMessage}", { jsonMessage });
					if (!isCodecReport(jsonMessage)) {
						logger.warn("Ignoring an unknown message from a streaming client: {jsonMessage}", { jsonMessage });
						return;
					}

					if (!jsonMessage.h265 && !jsonMessage.h264) {
						logger.fatal("Client doesn't support any compatible codec!");
					}
					this.codecReports.set(ws, { h264: jsonMessage.h264, h265: jsonMessage.h265, av1: jsonMessage.av1 });
					this.updateCodec();
				} catch (e) {
					logger.error("Something went wrong on message received...\n{e}", { e });
				}
			},

			close: (ws, code: number, message) => {
				try {
					this.wsClients.delete(ws);
					logger.info(`Connection closed. Code: ${code}, Reason: ${Buffer.from(message).toString()}`);
					// The viewer no longer constrains the codec: maybe every remaining one decodes H.265
					if (this.codecReports.delete(ws)) this.updateCodec();

					// Handle specific close codes
					switch (code) {
						case 1003:
							logger.error(`[Err ${code}] Unsupported data sent by the client.`);
							break;

						case 1006:
						case 1009:
							logger.error(
								`[Err ${code}] Message too big!\nMessage size: ${message.byteLength}bytes\nMessage:${message}`,
							);
							break;

						default:
							if (code !== 1000)
								// 1000 = Normal Closure
								logger.error(`[Err ${code}] Unexpected closure`);
							else logger.debug(`Closing connection normally`);
					}
				} catch (err) {
					logger.fatal("Error during close handling: {err}", { err });
				}
			},
		});

		// Per-device data sockets: all packets (config + data) for a device flow here in order.
		// Clients open this after receiving a stream_available announcement on the control socket above.
		this.wsServer.ws<{ streamId: string }>("/stream/:id", {
			compression: uWS.DISABLED,
			maxPayloadLength: VIEWER_MAX_PAYLOAD_BYTES,
			maxBackpressure: this.maxBackpressure,
			idleTimeout: VIEWER_IDLE_TIMEOUT_S,
			sendPingsAutomatically: true,

			upgrade: (res, req, context) => {
				const ip = req.getParameter(0);
				if (!ip || !this.activeStreams.has(ip)) {
					res.writeStatus("404 Not Found").end("Stream not found");
					return;
				}
				res.upgrade<{ streamId: string }>(
					{ streamId: ip },
					req.getHeader("sec-websocket-key"),
					req.getHeader("sec-websocket-protocol"),
					req.getHeader("sec-websocket-extensions"),
					context,
				);
			},

			open: (ws) => {
				const { streamId } = ws.getUserData();
				if (!this.streamClients.has(streamId)) {
					this.streamClients.set(streamId, new Set());
				}
				this.streamClients.get(streamId)?.add(ws);
				logger.debug(`[${streamId}] Device socket connected`);

				// Trigger a config reset so this client receives a fresh config + keyframe
				const scrcpyClient = this.scrcpyClientsByIp.get(streamId);
				if (scrcpyClient) {
					this.resentConfigPackage(scrcpyClient).then(() =>
						logger.debug(`[${streamId}] Config resent for new device socket client`),
					);
				}
			},

			drain: (ws) => {
				const { streamId } = ws.getUserData();
				logger
					.getChild("Drain")
					.info(
						`[${streamId}] Backpressure drained, streaming should be back to normal, buffered: ${ws.getBufferedAmount()}`,
					);
			},

			close: (ws, code, message) => {
				const { streamId } = ws.getUserData();
				this.streamClients.get(streamId)?.delete(ws);
				this.waitingForKeyframe.delete(ws);
				logger.info(`[${streamId}] Device socket closed. Code: ${code}, Reason: ${Buffer.from(message).toString()}`);
			},
		});
	}

	// =======================
	// Codec negotiation

	/**
	 * Moves the streams to the codec every connected viewer can decode (see codec.ts). Switching
	 * to H.264 happens at once, so a viewer that can't decode H.265 gets video. Switching back to
	 * H.265 waits codecUpgradeDelayMs and is cancelled if an H.264-only viewer reports in the
	 * meantime: every switch restarts all the streams.
	 */
	private updateCodec(): void {
		const target = chooseUseH265(this.codecReports.values());

		if (!target) {
			this.cancelCodecUpgrade();
			if (this.useH265) this.switchCodec(false, "a viewer can't decode h265");
			return;
		}
		if (this.useH265 || this.codecUpgradeTimer) return;

		logger.info(`Every viewer decodes h265: switching back to it in ${this.codecUpgradeDelayMs / 1000} s`);
		this.codecUpgradeTimer = setTimeout(() => {
			this.codecUpgradeTimer = undefined;
			// Re-checked: viewers may have come and gone during the wait
			if (!this.useH265 && chooseUseH265(this.codecReports.values())) {
				this.switchCodec(true, "every viewer decodes h265");
			}
		}, this.codecUpgradeDelayMs);
		// Never keeps the process alive on its own
		this.codecUpgradeTimer.unref?.();
	}

	private cancelCodecUpgrade(): void {
		if (!this.codecUpgradeTimer) return;
		clearTimeout(this.codecUpgradeTimer);
		this.codecUpgradeTimer = undefined;
		logger.info("Switch back to h265 cancelled: a viewer can't decode it");
	}

	/** Sets the codec and restarts every stream with it, after any switch still in progress. */
	private switchCodec(useH265: boolean, reason: string): void {
		this.useH265 = useH265;
		const codec = useH265 ? "h265" : "h264";
		this.codecSwitches = this.codecSwitches.then(async () => {
			// A later switch may have changed the codec again before this one ran
			if (this.useH265 !== useH265) return;
			logger.warn(`Restarting streams with new codec (${codec}): ${reason}`);
			try {
				// Clear active streams immediately so control clients that reconnect
				// during the transition don't receive stale stream_available announcements.
				// The exited handlers on old clients will now find no matching entry to delete.
				const clientsToStop = [...this.scrcpyClientsByIp.values()];
				this.activeStreams.clear();
				this.scrcpyClientsByIp.clear();
				for (const client of clientsToStop) {
					await client.controller?.close();
					await client.close();
				}
				await this.adbManager.restartStreamingAll();
				logger.debug("All streams restarted");
				// Ensure video stream are well init after long restart
				await this.resentAllConfigPackage(true, 500);
				logger.trace("Config resent after stream restart");
			} catch (e) {
				logger.error(`Couldn't restart the streams with ${codec}: {e}`, { e });
			}
		});
	}

	async loadScrcpyServer() {
		try {
			// Dev (tsx): BIN points at the binary downloaded in node_modules by the postinstall script.
			this.server = await fs.readFile(BIN);
		} catch (_) {
			// Packaged (SEA): no node_modules on disk, the binary is embedded as a toolkit asset.
			this.server = await fs.readFile(resolveToolkitAsset(SCRCPY_SERVER_ASSET));
		}
		logger.debug(`Loaded scrcpy server v${VERSION}`);
	}

	// Entry point: validate the device IP, then keep the stream alive forever.
	// Each session is delegated to runSession(); the loop restarts it automatically
	// after a 1 s cooldown unless the session was stopped intentionally (codec switch).
	async startStreaming(adbConnection: Adb, deviceModel: string, flipWidth: boolean = false): Promise<void> {
		const streamIp: string | undefined = (() => {
			try {
				return adbConnection.serial.split(":")[0];
			} catch {
				return undefined;
			}
		})();

		// Stop streaming if not an IP address
		if (streamIp === undefined || streamIp.split(".").length <= 1) {
			logger.error(`Couldn't get stream IP from adb connection, stop streaming for ${adbConnection.serial}`);
			return;
		}

		// Prevent two supervisor loops from running concurrently for the same IP
		// (would cause two AdbScrcpyClient.start() calls to race on the same ADB
		// connection → ExactReadableEndedError). Instead of dropping the duplicate,
		// queue it so it runs as soon as the current session fully exits.
		// Only the latest pending call is kept — older ones are overwritten.
		if (this.activeStartStreaming.has(streamIp)) {
			logger.debug(`[${streamIp}] startStreaming already active, queuing for after current session exits`);
			this.pendingStartStreaming.set(streamIp, () => {
				void this.startStreaming(adbConnection, deviceModel, flipWidth);
			});
			return;
		}
		this.activeStartStreaming.add(streamIp);

		try {
			while (true) {
				// Use the flip override if a previous session detected an inverted ratio.
				const effectiveFlip = this.flipWidthForIp.get(streamIp) ?? flipWidth;
				const shouldRestart = await this.runSession(adbConnection, streamIp, deviceModel, effectiveFlip);
				if (!shouldRestart) break;
				logger.info(`[${streamIp}] Restarting stream in 1s...`);
				await new Promise((resolve) => setTimeout(resolve, 1000));
			}
		} finally {
			this.flipWidthForIp.delete(streamIp);
			this.activeStartStreaming.delete(streamIp);
			// Run the latest pending call now that the session slot is free.
			const pending = this.pendingStartStreaming.get(streamIp);
			if (pending) {
				this.pendingStartStreaming.delete(streamIp);
				pending();
			}
		}
	}

	// Runs one scrcpy session from start to finish.
	// Returns true  → caller should restart (unexpected crash or natural exit).
	// Returns false → caller should stop (intentional abort, e.g. codec switch).
	private async runSession(
		adbConnection: Adb,
		streamIp: string,
		deviceModel: string,
		flipWidth: boolean,
	): Promise<boolean> {
		// Capture the codec once at session start. this.useH265 can change mid-session
		// (when a new client with different capabilities connects), but the write handler must
		// always tag packets with the codec this session actually encodes — mixing the flag
		// with data from a different codec causes h264SearchConfiguration "Invalid data" crashes.
		const sessionIsH265 = this.useH265; // snapshot: this.useH265 may change during the session

		const crop = deviceCrop(deviceModel, flipWidth);
		if (!crop) {
			logger.warn(`[${streamIp}] Device ${deviceModel} is unknown, so no cropping is applied`);
		} else {
			// The crop is in physical pixels: an overridden display size would offset it (issue #192).
			// Checked on every session, as scrcpy keeps the size it started with.
			try {
				await resetDisplaySizeOverride(adbConnection, streamIp);
			} catch (e) {
				logger.warn(`[${streamIp}] Couldn't check the display size, streaming anyway: {e}`, { e });
			}
		}

		// Build fresh options each session so a codec switch is picked up correctly.
		const scrcpyOptions = buildScrcpyOptions(sessionIsH265, crop);
		logger.debug(`[${streamIp}] Starting scrcpy stream with ${sessionIsH265 ? "h265" : "h264"} codec`);

		let client: ScrcpyClient | undefined;
		// True once the client is registered in activeStreams/scrcpyClientsByIp.
		// Guards the codec-switch check in catch: a setup-phase failure (e.g. bad
		// metadata) must not be mistaken for a codec switch and suppress restart.
		let registered = false;

		// Load the scrcpy server binary before entering the session. A failure here
		// (e.g. the binary missing from node_modules or from the package) can never be fixed by
		// retrying, so stop the supervisor loop cleanly instead of restarting every
		// second forever — otherwise the device appears to "loop" without ever
		// streaming. See resolveToolkitAsset / build-sea-*.mjs for bundling.
		if (this.server == null) {
			try {
				await this.loadScrcpyServer();
			} catch (e) {
				logger.fatal(
					`[${streamIp}] Cannot load the scrcpy server binary — streaming disabled for ${adbConnection.serial}. ` +
						`Did the postinstall script download it (dev), or is it embedded in the executable (packaged)? {e}`,
					{ e },
				);
				return false; // do not restart: retrying cannot recover a missing/unreadable binary
			}
		}

		try {
			logger.info(`[${streamIp}] Starting scrcpy for ${adbConnection.serial}`);

			logger.debug(`[${streamIp}] Sync adb with ${adbConnection.serial}`);
			try {
				await adbConnection.sync.write({
					path: DefaultServerPath,
					readable: new ReadableStream({
						start: (controller) => {
							controller.enqueue(new Uint8Array(this.server!));
							controller.close();
						},
					}),
				});
			} catch (error) {
				logger.fatal(`[${streamIp}] Error writing scrcpy server to  ${adbConnection.serial}: {error}`, { error });
			}

			logger.debug(`[${streamIp}] Pushing & start scrcpy server from ${adbConnection.serial}`);
			client = await AdbScrcpyClient.start(adbConnection, DefaultServerPath, scrcpyOptions);

			const videoStream = await client.videoStream;
			const videoPacketStream = videoStream?.stream;
			logger.debug(`[${streamIp}] {metadata}`, { metadata: videoStream?.metadata });

			// Since scrcpy 4.0 the frame size isn't part of the stream metadata anymore: it comes
			// with the first packet of the stream (a "session" packet). Read that one packet so the
			// size is known before registering the stream; race against the process exiting so a
			// server dying without sending anything doesn't hang the supervisor.
			let firstPacket: ScrcpyVideoStreamPacket | undefined;
			if (videoPacketStream != null) {
				const reader = videoPacketStream.getReader();
				firstPacket = await Promise.race([
					reader.read().then((r) => r.value),
					client.exited.then(
						() => undefined,
						() => undefined,
					),
				]);
				reader.releaseLock();
			}
			const size = videoStream && { width: videoStream.width, height: videoStream.height };

			// Prevent having stream ratio inverted, happened on some weird device...
			// https://github.com/project-SIMPLE/simple.webplatform/issues/78
			if (isInvertedAspectRatio(size, deviceModel)) {
				logger.warn(
					`[${streamIp}] Inverted aspect ratio (${size?.width}×${size?.height}), closing and retrying with flipped crop after cooldown...`,
				);
				// Close gracefully so the device releases the scrcpy server, then let the
				// supervisor loop restart with the flipped crop after its 1s cooldown.
				// Awaiting client.exited after close() drains any in-flight ADB stream
				// promises, preventing ExactReadableEndedError from escaping as an
				// unhandled rejection and crashing the process.
				await client.close().catch(() => {});
				await client.exited.catch(() => {});
				client = undefined;
				this.flipWidthForIp.set(streamIp, !flipWidth);
				return true;
			}

			// Register stream as active and store the controller
			logger.debug(`[${streamIp}] Saving new scrcpy client ${adbConnection.serial}`);
			this.activeStreams.add(streamIp);
			this.scrcpyClientsByIp.set(streamIp, client);
			registered = true;
			// Announce to all connected control clients so they open /stream/:streamIp
			this.broadcastToClients(JSON.stringify({ type: "stream_available", streamId: streamIp }));

			// Print output of Scrcpy server
			client.output
				.pipeTo(
					new WritableStream<string>({
						write(chunk: string): void {
							logger.trace(`[${streamIp}] {chunk}`, { chunk });
						},
					}),
				)
				.catch((err) => {
					logger.debug(`[${streamIp}] Scrcpy output stream closed: {err}`, { err });
				});

			const handlePacket = (packet: ScrcpyVideoStreamPacket) => {
				switch (packet.type) {
					case "session":
						// Frame size announcement (scrcpy >= 4.0): the browser's decoder reads the
						// size from the codec configuration, nothing to forward.
						logger.trace(`[${streamIp}] Video session ${packet.width}×${packet.height}`);
						break;

					case "configuration":
						// Sent to every client on this device's data socket, as one binary frame
						this.broadcastToStream(
							streamIp,
							encodeVideoFrame({ type: "configuration", h265: sessionIsH265, data: packet.data }),
							"configuration",
						);
						logger.trace(`[${streamIp}] Sent configuration frame ({bytes} bytes)`, { bytes: packet.data.byteLength });
						break;

					case "data":
						this.broadcastToStream(
							streamIp,
							encodeVideoFrame({
								type: "data",
								h265: sessionIsH265,
								keyframe: packet.keyframe ?? false,
								pts: packet.pts,
								data: packet.data,
							}),
							packet.keyframe ? "keyframe" : "delta",
						);
						break;
					default:
						logger.warn(`[${streamIp}] Unkown packet from video pipe: {packet}`, { packet });
				}
			};

			if (videoPacketStream != null) {
				// The packet consumed by the size check above still has to go through
				if (firstPacket) handlePacket(firstPacket);
				videoPacketStream.pipeTo(new WritableStream({ write: handlePacket })).catch((e) => {
					logger.error(`[${streamIp}] Error while piping video stream of ${adbConnection.serial}\n{e}`, { e });
				});
			} else {
				logger.error(`[${streamIp}] Couldn't find a video stream from ${adbConnection.serial}'s scrcpy server`);
			}

			// Supervisor: block until this session ends, then let the caller decide whether to restart.
			await client.exited;

			// If the maps were cleared by a codec switch (activeStreams.clear() runs before
			// client.close()), restartStreamingAll will start a fresh session — don't restart here.
			if (this.scrcpyClientsByIp.get(streamIp) !== client) {
				logger.debug(`[${streamIp}] Session ended due to codec switch, no automatic restart`);
				return false;
			}
			logger.info(`[${streamIp}] Scrcpy session ended for ${adbConnection.serial}`);
			return true;
		} catch (error) {
			// Same codec-switch guard for the error path: client.close() can cause exited to
			// reject with various errors depending on how ADB tears down the connection.
			// Only apply when registered — a setup-phase failure (bad metadata, flip retry
			// throwing) must not look like a codec switch and suppress the restart.
			if (registered && client && this.scrcpyClientsByIp.get(streamIp) !== client) {
				logger.debug(`[${streamIp}] Stream stopped for codec switch, no automatic restart`);
				return false;
			}
			if (error instanceof AdbScrcpyExitedError) {
				if (error.output[0]?.startsWith("Aborted")) {
					// Secondary check: explicit "Aborted" from scrcpy also signals intentional stop.
					logger.debug(`[${streamIp}] Scrcpy stopped intentionally for ${adbConnection.serial}`);
					return false;
				}
				logger.error(`[${streamIp}] Scrcpy exited with error for ${adbConnection.serial}: {error}`, { error });
			} else {
				if (error instanceof Error && error.message.includes("device offline")) {
					logger.warn(`[${streamIp}] Device went offline, disconnecting for clean reconnect`);
					void this.adbManager.disconnectDevice(adbConnection.serial);
					return false; // stop restart loop; onListChange will handle reconnect
				}
				if (error instanceof Error && error.message.includes("no device with transport id")) {
					logger.warn(`[${streamIp}] Device transport gone (adb disconnect?), stopping stream`);
					void this.adbManager.disconnectDevice(adbConnection.serial);
					return false; // stop restart loop; device is no longer in ADB
				}
				logger.fatal(`[${streamIp}] Unexpected error in stream session for ${adbConnection.serial}: {error}`, {
					error,
				});
			}
			return true; // restart on any unexpected error
		} finally {
			// Always clean up, but guard against wiping a newer session's registration.
			// During a codec switch a new client may have already taken over this IP.
			if (client) {
				if (this.scrcpyClientsByIp.get(streamIp) === client) {
					this.activeStreams.delete(streamIp);
					this.scrcpyClientsByIp.delete(streamIp);
					// Notify all control clients so they can tear down the stream UI
					this.broadcastToClients(JSON.stringify({ type: "stream_ended", streamId: streamIp }));
				}
			}
		}
	}

	async resentAllConfigPackage(retry: boolean = false, timeoutDelay: number = 500) {
		logger.debug("Force reset video");
		let anyFailed = false;

		if (timeoutDelay > 0) {
			await new Promise((resolve) => setTimeout(resolve, timeoutDelay));
		}

		for (const c of this.scrcpyClientsByIp.values()) {
			const failed = await this.resentConfigPackage(c);
			anyFailed = anyFailed || failed;
		}

		if (anyFailed && retry) {
			logger.debug("Some failed, restarting now...");
			await this.resentAllConfigPackage(false); // retry once, no further recursion
		}
	}

	async resentConfigPackage(client: ScrcpyClient): Promise<boolean> {
		logger.trace("Reset video for client {client}", { client });
		try {
			const result: unknown = await client.controller?.resetVideo();
			logger.trace("Properly reset video stream {result}", { result });
			return false; // false = no error
		} catch (err) {
			const textError: string = typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
			if (textError?.includes("WritableStream is closed")) {
				logger.error("ResetVideo failed, probably leftover timeout from previous video stream { err }", { err });
			} else {
				logger.error("Error while reseting video stream { err }", { err });
			}
			return true; // true = error
		}
	}

	/**
	 * Sends one binary frame (see common/videoFrame.ts) to every client watching a device.
	 *
	 * A client that falls behind skips frames instead of queueing them: queued video is shown
	 * late, which is the lag users see. Dropping a delta frame corrupts the picture until the
	 * next keyframe, so a client that lost one skips every delta frame until a keyframe gets
	 * through, and scrcpy is asked for that keyframe right away rather than at its next
	 * scheduled one. Configuration frames are small and always sent.
	 */
	broadcastToStream(ip: string, frame: Uint8Array, kind: VideoFrameKind): void {
		this.streamClients.get(ip)?.forEach((client) => {
			this.sendFrame(client, frame, kind);
		});
	}

	private sendFrame(ws: uWS.WebSocket<{ streamId: string }>, frame: Uint8Array, kind: VideoFrameKind): void {
		if (kind === "delta" && this.waitingForKeyframe.has(ws)) return;

		if (kind !== "configuration" && ws.getBufferedAmount() > this.dropThreshold) {
			this.startWaitingForKeyframe(ws, "client too slow");
			return;
		}

		/*  Possible returned values:
            0 : Backpressure built up (but still queued)
            1 : OK
            2 : Message dropped — backpressure limit exceeded
         */
		if (ws.send(frame, true, false) === 2) {
			this.startWaitingForKeyframe(ws, "send buffer full");
		} else if (kind === "keyframe" && this.waitingForKeyframe.delete(ws)) {
			logger.getChild("Drain").info(`[${ws.getUserData().streamId}] Keyframe delivered, video resumed`);
		}
	}

	private startWaitingForKeyframe(ws: uWS.WebSocket<{ streamId: string }>, reason: string): void {
		const { streamId } = ws.getUserData();
		// Logged once per stall, not once per skipped frame. A warning, not an error: an error
		// makes the file log write out its whole trace buffer, on a path that runs 30 times a second.
		if (!this.waitingForKeyframe.has(ws)) {
			this.waitingForKeyframe.add(ws);
			logger.getChild("Drain").warn(`[${streamId}] Skipping video until the next keyframe (${reason})`);
		}
		this.requestKeyframe(streamId);
	}

	// resetVideo makes scrcpy send a fresh configuration and keyframe. Rate-limited per device:
	// each reset restarts the encoder, and a client still behind would otherwise ask every frame.
	private requestKeyframe(streamId: string): void {
		const now = Date.now();
		if (now - (this.lastKeyframeRequest.get(streamId) ?? 0) < KEYFRAME_REQUEST_INTERVAL_MS) return;
		this.lastKeyframeRequest.set(streamId, now);

		const client = this.scrcpyClientsByIp.get(streamId);
		if (client) void this.resentConfigPackage(client);
	}

	broadcastToClients(packetJson: string): void {
		const customLogger: Logger = logger.getChild("Drain");
		this.wsClients.forEach((client) => {
			if (client.getBufferedAmount() > this.dropThreshold) {
				customLogger.warn("Dropping control message — client too slow");
				return;
			}

			/*  Possible returned values:
                0 : Backpressure built up (but still queued)
                1 : OK
                2 : Message dropped — backpressure limit exceeded
             */
			if (client.send(packetJson, false) === 2) {
				customLogger.warn("Control message dropped, send buffer full");
			}
		});
	}
}
