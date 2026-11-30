import uWS, { type TemplatedApp } from "uWebSockets.js";
import { getLogger } from "@logtape/logtape";
import type { JsonMonitor } from "../core/Constants.ts";
import type { Controller } from "../core/Controller.ts";
import { ENV_GAMALESS } from "../index.ts";
import { parseJsonObject } from "../infra/JsonMessage.ts";
import { type RemoteAddressData, upgradeWithRemoteAddress } from "../infra/RemoteAddress.ts";
import type Model from "../simulation/Model.ts";

const logger = getLogger(["monitor", "MonitorServer"]);

// Largest command a monitor may send (uWS default: 16 KiB, then the socket is closed).
// send_simulation carries a model's whole settings.
export const MONITOR_MAX_PAYLOAD_BYTES = 1024 * 1024;
// Data allowed to wait for a slow monitor before uWS drops messages (uWS default: 64 KiB).
// A dropped state update is not sent again: the page stays stale until the next one.
export const MONITOR_MAX_BACKPRESSURE_BYTES = 8 * 1024 * 1024;

/**
 * Creates a Websocket Server for handling monitor connections
 */
export class MonitorServer {
	private controller: Controller;
	private wsClients: Set<uWS.WebSocket<RemoteAddressData>>;
	private wsServer!: TemplatedApp; //: WebSocketServer;
	// Monitors with data waiting / with messages dropped, until their socket drains
	private readonly backpressured = new Set<uWS.WebSocket<RemoteAddressData>>();
	private readonly dropping = new Set<uWS.WebSocket<RemoteAddressData>>();

	/**
	 * Creates the websocket server
	 * @param {Controller} controller - The controller of the project
	 */
	constructor(controller: Controller) {
		this.controller = controller;
		this.wsClients = new Set<uWS.WebSocket<RemoteAddressData>>();

		const host = process.env.WEB_APPLICATION_HOST || "0.0.0.0";
		const port = parseInt(process.env.MONITOR_WS_PORT || "8001", 10);

		this.wsServer = uWS.App(); //new WebSocketServer({ host, port });

		this.wsServer.listen(host, port, (token) => {
			if (token) {
				logger.info(`Creating monitor server on: ws://${host}:${port}`);
			} else {
				logger.fatal("Failed to listen on the specified port and host");
				process.exit(1);
			}
		});

		this.wsServer.ws<RemoteAddressData>("/*", {
			maxPayloadLength: MONITOR_MAX_PAYLOAD_BYTES,
			maxBackpressure: MONITOR_MAX_BACKPRESSURE_BYTES,
			idleTimeout: 32, // seconds; uWS works in steps of 4 s, and pings the monitor before it expires

			// ws.getRemoteAddressAsText() is empty outside upgrade; capture the address here
			upgrade: upgradeWithRemoteAddress,

			drain: (ws) => {
				this.backpressured.delete(ws);
				if (this.dropping.delete(ws)) {
					logger.info(`Monitor ${ws.getUserData().ip} caught up`);
					// The last state it missed would otherwise only come with the next change
					this.sendMonitorGamaState(ws);
				}
			},

			open: (ws) => {
				logger.debug(`Connected to monitor server from ${ws.getUserData().ip}`);
				this.wsClients.add(ws);
				this.sendMonitorGamaState();
				this.sendMonitorJsonSettings();
			},
			message: (ws, message) => {
				const jsonMonitor = parseJsonObject<JsonMonitor>(message);
				if (!jsonMonitor) {
					logger.warn(`Ignoring a malformed message from the monitor ${ws.getUserData().ip}`);
					return;
				}
				const type = jsonMonitor.type;
				logger.trace("Received message on monitor server : {jsonMonitor}", { jsonMonitor });

				switch (type) {
					case "launch_experiment":
						logger.trace("Launching experiment");
						this.controller.launchExperiment();
						break;

					case "stop_experiment":
						logger.trace("Stoping experiment");
						this.controller.stopExperiment();
						break;

					case "pause_experiment":
						logger.trace("Pausing experiment");
						this.controller.pauseExperiment();
						break;

					case "resume_experiment":
						logger.trace("Resuming experiment");
						this.controller.resumeExperiment();
						break;

					case "add_player_headset":
						logger.trace("Adding a new player headset");
						if (jsonMonitor.id) {
							this.controller.addInGamePlayer(jsonMonitor.id);
						}
						break;

					case "screen_control": //TODO
						{
							const messageString = JSON.parse(Buffer.from(message).toString()); //? can't parse the payload of the jsonMonitor for some reason
							logger.warn(`data recieved:${messageString.display_type}`);
							this.sendMessageByWs({
								type: "screen_control",
								display_type: messageString.display_type,
							});
						}
						break;

					case "remove_player_headset":
						logger.trace("Removing a player headset");
						if (jsonMonitor.id) {
							this.controller.purgePlayer(jsonMonitor.id);
						} else {
							logger.error("Failed to remove player headset, missing PlayerID\n{jsonMonitor}", { jsonMonitor });
						}
						break;

					case "get_simulation_informations":
						logger.trace("Requesting and sending back simulation information");
						if (ENV_GAMALESS) {
							logger.debug("[get_simulation_informations] model_manager unavailable in GAMALESS mode");
							break;
						}
						this.sendMessageByWs(this.controller.getSimulationInformations(), ws);
						break;

					case "get_simulation_by_index": {
						logger.trace("Requesting and sending back simulation by index");
						if (ENV_GAMALESS) {
							logger.debug("[get_simulation_by_index] model_manager unavailable in GAMALESS mode");
							break;
						}
						const index: number | undefined = jsonMonitor.simulationIndex;

						// Number.isInteger rejects null (JSON's NaN) and non-integers — `null >= 0`
						// would otherwise pass the bounds check and select model 0. The `!== undefined`
						// keeps the type narrowed to number for the comparisons below.
						if (index !== undefined && this.isModelIndex(index)) {
							// Retrieve the simulation based on the index
							this.controller.model_manager?.setActiveModelByIndex(index);
							logger.debug("set active model to {modelName}", {
								modelName: this.controller.model_manager?.getActiveModel().toString(),
							});

							const selectedSimulation = this.controller.model_manager?.getActiveModel();

							logger.trace("Sending back");
							this.sendMessageByWs(
								{
									type: "get_simulation_by_index",
									simulation: selectedSimulation.getJsonSettings(), // Assuming getJsonSettings returns the relevant data
								},
								ws,
							);

							logger.debug("Opening virtual universe {selectedSimulation}", {
								selectedSimulation: selectedSimulation.getJsonSettings(),
							});
						} else {
							logger.error(`Invalid index received or out of bounds. [Index: ${index}]`);
						}
						break;
					}

					case "send_simulation": {
						logger.trace("Sending simulation");
						if (ENV_GAMALESS) {
							logger.debug("[send_simulation] model_manager unavailable in GAMALESS mode");
							break;
						}
						const { simulation } = jsonMonitor as { simulation?: { model_index?: unknown } | null };
						const modelIndex = simulation?.model_index;
						if (!this.isModelIndex(modelIndex)) {
							logger.error(`Invalid simulation received, or index out of bounds. [Index: ${modelIndex}]`);
							break;
						}

						this.controller.model_manager?.setActiveModelByIndex(modelIndex);
						const selectedSimulation: Model = this.controller.model_manager?.getActiveModel();
						logger.debug("Selected simulation sent to gama: {json}", { json: selectedSimulation.getJsonSettings() });
						this.sendMessageByWs(
							{
								type: "get_simulation_by_index",
								simulation: selectedSimulation.getJsonSettings(),
							},
							ws,
						);
						break;
					}

					case "try_connection":
						if (ENV_GAMALESS) {
							logger.debug("[try_connection] GAMA is not active (GAMALESS mode) — ignoring connection attempt");
						}
						// In normal mode: silently ignore, GamaConnector manages its own connection
						break;

					default:
						logger.warn("The last message received from the monitor had an unknown type.\n{jsonMonitor}", {
							jsonMonitor,
						});
				}
			},

			close: (ws, code: number, message) => {
				try {
					this.wsClients.delete(ws);
					this.backpressured.delete(ws);
					this.dropping.delete(ws);
					logger.debug(`Connection closed. Code: ${code}, Reason: ${Buffer.from(message).toString()}`);

					// Handle specific close codes
					switch (code) {
						case 1001:
							logger.warn(`[ERR ${code}] Connection timed out...`);
							break;

						case 1003:
							logger.error(`[ERR ${code}] Unsupported data sent by the client.`);
							break;

						case 1006:
						case 1009:
							logger.error(`[ERR ${code}] Message too big!`);
							if (message) {
								logger.error("Message : {message}", { message });
								if (typeof message.byteLength !== "undefined") {
									logger.error(`Message size: ${message.byteLength} bytes`);
								}
							}
							break;

						default:
							if (code !== 1000)
								// 1000 = Normal Closure
								logger.error(`[ERR ${code}] Unexpected closure`);
							else logger.debug(`Closing normally`);
					}
				} catch (err) {
					logger.fatal("Error during close handling: {err}", { err });
				}
			},
		});
	}

	/** Whether a value received from a monitor is the index of a loaded model. */
	private isModelIndex(index: unknown): index is number {
		return (
			typeof index === "number" &&
			Number.isInteger(index) &&
			index >= 0 &&
			index < (this.controller.model_manager?.getModelList().length ?? 0)
		);
	}

	/**
	 * Sends the json_state to every monitor, or only to the given one
	 */
	sendMonitorGamaState(client?: uWS.WebSocket<RemoteAddressData>): void {
		if (ENV_GAMALESS) {
			const messageToSend = {
				type: "json_state",
				gama: {},
				player: this.controller.player_manager.getArrayPlayerList(),
			};
			logger.trace("Sending monitor gama state (GAMALESS):\n{messageToSend}", { messageToSend });
			this.sendMessageByWs(messageToSend, client);
			return;
		}

		if (this.controller.model_manager?.getActiveModel() !== undefined && this.controller.gama_connector !== undefined) {
			const messageToSend = {
				type: "json_state",
				gama: this.controller.gama_connector.getJsonGama(),
				player: this.controller.player_manager.getArrayPlayerList(),
			};

			logger.trace("Sending monitor gama state:\n{messageToSend}", {
				messageToSend,
			});
			this.sendMessageByWs(messageToSend, client);
		}
	}

	/**
	 * Send the json_setting to the monitor
	 */
	sendMonitorJsonSettings(): void {
		if (this.controller.model_manager?.getActiveModel() !== undefined) {
			logger.trace("Sending monitor json settings:\n{json}", {
				json: this.controller.model_manager.getActiveModel().getJsonSettings(),
			});
			this.sendMessageByWs(this.controller.model_manager.getActiveModel().getJsonSettings());
		}
	}

	/**
	 *
	 * @param message Any string which will be JSON.stringify before sending
	 * @param clientWsId (optional) WS to send the message to
	 * @return void
	 */
	sendMessageByWs(message: unknown, clientWsId?: uWS.WebSocket<RemoteAddressData>): void {
		if (this.wsClients !== undefined) {
			// Serialized once, not once per connected monitor
			const serialized = JSON.stringify(message);
			this.wsClients.forEach((client) => {
				if (clientWsId === undefined || clientWsId === client) {
					const r: number = client.send(serialized, false); // text; this socket does not negotiate compression

					// Warned once per stall (drain clears it), not once per message. Warnings, not
					// errors: an error makes the file log write out its whole trace buffer.
					switch (r) {
						case 0:
							if (!this.backpressured.has(client)) {
								this.backpressured.add(client);
								logger.warn(`Backpressure is building up. Data will be drain overtime to {client}`, {
									client: client.getUserData().ip,
								});
							}
							break;
						case 2:
							this.backpressured.add(client);
							if (!this.dropping.has(client)) {
								this.dropping.add(client);
								logger.warn(`Backpressure detected. Data not sent to client {client}`, {
									client: client.getUserData().ip,
								});
							}
							break;
						default:
							logger.trace(`Properly sent message to client {client}`, {
								client: client.getUserData().ip,
							});
					}
				}
			});
		}
	}

	/**
	 * Closes the websocket server
	 */
	close(): void {
		logger.trace("Closing monitor server...");
		this.wsServer.close();
	}
}

export default MonitorServer;
