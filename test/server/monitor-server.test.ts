import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Controller } from "../../src/api/core/Controller.ts";
import { MonitorServer } from "../../src/api/monitoring/MonitorServer.ts";
import { freePort } from "../setup/free-port.ts";
import { openClient, type TestClient } from "../setup/ws-client.ts";

const SETTINGS = { type: "json_settings", name: "Demo" };

// Recording Controller at MonitorServer's output boundary, with a one-model
// model_manager so bounds checks and the active-model replies work.
function recordingController() {
	const activeModel = { getJsonSettings: () => SETTINGS, toString: () => "Demo" };
	return {
		launchExperiment: vi.fn(),
		stopExperiment: vi.fn(),
		pauseExperiment: vi.fn(),
		resumeExperiment: vi.fn(),
		addInGamePlayer: vi.fn(),
		purgePlayer: vi.fn(),
		getSimulationInformations: vi.fn(() => ({ type: "simulation_informations" })),
		model_manager: {
			getModelList: () => [activeModel],
			setActiveModelByIndex: vi.fn(),
			getActiveModel: () => activeModel,
		},
		player_manager: { getArrayPlayerList: () => ({}) },
		gama_connector: { getJsonGama: () => ({ connected: true, experiment_state: "NONE" }) },
	} as unknown as Controller;
}

describe("MonitorServer over a real WebSocket", () => {
	let server: MonitorServer;
	let controller: Controller;
	let client: TestClient;

	beforeEach(async () => {
		const port = await freePort();
		process.env.MONITOR_WS_PORT = String(port);
		controller = recordingController();
		server = new MonitorServer(controller);
		client = openClient(`ws://127.0.0.1:${port}`);
		await client.waitOpen();
	});

	afterEach(async () => {
		await client.close();
		server.close();
	});

	it("pushes json_state and settings to a freshly connected monitor", async () => {
		const state = await client.waitFor((m) => m.type === "json_state");
		expect(state.gama).toBeDefined();
		const settings = await client.waitFor((m) => m.type === "json_settings");
		expect(settings.name).toBe("Demo");
	});

	it.each([
		["launch_experiment", "launchExperiment"],
		["stop_experiment", "stopExperiment"],
		["pause_experiment", "pauseExperiment"],
		["resume_experiment", "resumeExperiment"],
	] as const)("routes %s to Controller.%s", async (type, method) => {
		client.send({ type });
		await vi.waitFor(() => expect(controller[method]).toHaveBeenCalledTimes(1));
	});

	it("routes add/remove_player_headset with the player id", async () => {
		client.send({ type: "add_player_headset", id: "p9" });
		await vi.waitFor(() => expect(controller.addInGamePlayer).toHaveBeenCalledWith("p9"));
		client.send({ type: "remove_player_headset", id: "p9" });
		await vi.waitFor(() => expect(controller.purgePlayer).toHaveBeenCalledWith("p9"));
	});

	it("returns the selected simulation for an in-bounds index", async () => {
		client.send({ type: "get_simulation_by_index", simulationIndex: 0 });
		const reply = await client.waitFor((m) => m.type === "get_simulation_by_index");
		expect(reply.simulation).toEqual(SETTINGS);
		expect(controller.model_manager?.setActiveModelByIndex).toHaveBeenCalledWith(0);
	});

	it("ignores an out-of-bounds index (no active-model change, no reply)", async () => {
		client.send({ type: "get_simulation_by_index", simulationIndex: 5 });
		await expect(client.waitFor((m) => m.type === "get_simulation_by_index", 500)).rejects.toThrow(/timed out/);
		expect(controller.model_manager?.setActiveModelByIndex).not.toHaveBeenCalled();
	});
});

// Adversarial inputs.
describe("MonitorServer chaos — malformed input", () => {
	let server: MonitorServer;
	let controller: Controller;
	let client: TestClient;

	beforeEach(async () => {
		const port = await freePort();
		process.env.MONITOR_WS_PORT = String(port);
		controller = recordingController();
		server = new MonitorServer(controller);
		client = openClient(`ws://127.0.0.1:${port}`);
		await client.waitOpen();
	});

	afterEach(async () => {
		await client.close();
		server.close();
	});

	// uWS lets a handler's exception through as an uncaughtException: one such message stopped
	// the whole server.
	it.each([
		["text that is not JSON", "not json"],
		["truncated JSON", '{"type":"launch_exp'],
		["an empty message", ""],
		["null", "null"],
		["a number", "5"],
		["an array", "[]"],
		["send_simulation without a simulation", '{"type":"send_simulation"}'],
		["send_simulation with a null simulation", '{"type":"send_simulation","simulation":null}'],
	])("survives %s and keeps routing", async (_name, payload) => {
		client.socket.send(payload);
		client.send({ type: "launch_experiment" });
		await vi.waitFor(() => expect(controller.launchExperiment).toHaveBeenCalledTimes(1));
	});

	// An out-of-range index left no active model, and getActiveModel() then answers the first one.
	it.each([-1, 9999, null, "0", 0.5])("ignores send_simulation with a bad model_index (%s)", async (model_index) => {
		client.send({ type: "send_simulation", simulation: { model_index } });
		client.send({ type: "launch_experiment" }); // sentinel proving the message was processed
		await vi.waitFor(() => expect(controller.launchExperiment).toHaveBeenCalled());
		expect(controller.model_manager?.setActiveModelByIndex).not.toHaveBeenCalled();
	});

	it("ignores an unknown command type and keeps routing valid ones", async () => {
		client.send({ type: "totally_unknown_command" });
		client.send({ type: "launch_experiment" });
		await vi.waitFor(() => expect(controller.launchExperiment).toHaveBeenCalledTimes(1));
	});

	it.each([-1, 9999, undefined])("ignores get_simulation_by_index with a bad index (%s)", async (simulationIndex) => {
		client.send({ type: "get_simulation_by_index", simulationIndex });
		await expect(client.waitFor((m) => m.type === "get_simulation_by_index", 400)).rejects.toThrow(/timed out/);
		expect(controller.model_manager?.setActiveModelByIndex).not.toHaveBeenCalled();
	});

	// uWS closes a socket that sends more than maxPayloadLength, 16 KiB by default: send_simulation
	// carries a model's whole settings, so a large one disconnected the page (code 1006).
	it("accepts a command larger than 16 KiB without disconnecting the monitor", async () => {
		client.send({ type: "send_simulation", simulation: { model_index: 0, description: "x".repeat(100_000) } });
		const reply = await client.waitFor((m) => m.type === "get_simulation_by_index");
		expect(reply.simulation).toEqual(SETTINGS);
		expect(client.socket.readyState).toBe(client.socket.OPEN);
	});

	// With the 64 KiB uWS default, a page that stopped reading for a moment silently lost every
	// further state update, including the last one: nothing resends it.
	it("delivers every state update to a monitor that stalls for a moment", async () => {
		const updates = 1200; // ~6 MB of 5 KB messages: far past 64 KiB, under the new limit
		let received = 0;
		client.socket.on("message", (data) => {
			if (JSON.parse(data.toString()).type === "stall_test") received++;
		});

		const tcp = (client.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket;
		tcp.pause(); // the page stops reading
		for (let i = 0; i < updates; i++) server.sendMessageByWs({ type: "stall_test", pad: "x".repeat(5000) });
		tcp.resume();

		await vi.waitFor(() => expect(received).toBe(updates), { timeout: 10_000 });
	});

	// Past maxBackpressure uWS drops messages. The last state a page missed was never sent again,
	// so a page that recovered kept showing an old experiment state.
	it("sends the current state to a monitor that recovers after losing updates", async () => {
		const gama = { connected: true, experiment_state: "NONE" };
		Object.assign(controller.gama_connector as object, { getJsonGama: () => gama });
		const tcp = (client.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket;
		const internals = server as unknown as { dropping: Set<unknown> };

		tcp.pause(); // the page stops reading
		const pad = "x".repeat(64 * 1024);
		for (let i = 0; i < 400 && internals.dropping.size === 0; i++) server.sendMessageByWs({ type: "stall_test", pad });
		expect(internals.dropping.size).toBe(1);

		gama.experiment_state = "RUNNING";
		server.sendMonitorGamaState(); // dropped: the page never sees it
		tcp.resume();

		const state = await client.waitFor((m) => m.type === "json_state" && m.gama.experiment_state === "RUNNING", 5000);
		expect(state.gama.experiment_state).toBe("RUNNING");
		expect(internals.dropping.size).toBe(0);
	});

	it("does not send the recovery state to the other monitors", async () => {
		const other = openClient(client.socket.url);
		await other.waitOpen();
		await other.waitFor((m) => m.type === "json_settings"); // greeting received
		const tcp = (client.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket;
		const internals = server as unknown as { dropping: Set<unknown>; wsClients: Set<never> };
		const stalled = [...internals.wsClients][0]; // the first monitor connected
		let states = 0;
		other.socket.on("message", (data) => {
			if (JSON.parse(data.toString()).type === "json_state") states++;
		});

		tcp.pause();
		const pad = "x".repeat(64 * 1024);
		for (let i = 0; i < 400 && internals.dropping.size === 0; i++)
			server.sendMessageByWs({ type: "stall_test", pad }, stalled);
		expect(internals.dropping.size).toBe(1);
		tcp.resume();

		await vi.waitFor(() => expect(internals.dropping.size).toBe(0), { timeout: 5000 });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(states).toBe(0);
		await other.close();
	});

	// CORRECT behavior: a NaN index must be rejected. JSON serializes NaN → null, and
	// `null >= 0 && null < len` is true, so the handler currently selects model 0
	// instead. This test is intentionally RED until the bounds check requires an
	// integer (Number.isInteger). See the local chaos-findings.md.
	it("rejects a NaN/null index instead of silently selecting model 0", async () => {
		client.send({ type: "get_simulation_by_index", simulationIndex: Number.NaN });
		await expect(client.waitFor((m) => m.type === "get_simulation_by_index", 500)).rejects.toThrow(/timed out/);
		expect(controller.model_manager?.setActiveModelByIndex).not.toHaveBeenCalled();
	});

	it("does not add a player when add_player_headset omits the id", async () => {
		client.send({ type: "add_player_headset" });
		client.send({ type: "launch_experiment" }); // sentinel proving the message was processed
		await vi.waitFor(() => expect(controller.launchExperiment).toHaveBeenCalled());
		expect(controller.addInGamePlayer).not.toHaveBeenCalled();
	});

	it("does not purge a player when remove_player_headset omits the id", async () => {
		client.send({ type: "remove_player_headset" });
		client.send({ type: "launch_experiment" });
		await vi.waitFor(() => expect(controller.launchExperiment).toHaveBeenCalled());
		expect(controller.purgePlayer).not.toHaveBeenCalled();
	});
});
