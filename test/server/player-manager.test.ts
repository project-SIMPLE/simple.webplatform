import { configure, type LogRecord, reset } from "@logtape/logtape";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Controller from "../../src/api/core/Controller.ts";
import PlayerManager from "../../src/api/multiplayer/PlayerManager.ts";
import { freePort } from "../setup/free-port.ts";
import { type LoopbackSource, twoLoopbackSources } from "../setup/loopback.ts";
import { openClient, type TestClient } from "../setup/ws-client.ts";

// Recording Controller at PlayerManager's output boundary. A COMPLETE stub (all
// methods the handler may call) so chaos inputs don't manufacture false failures
// from a missing collaborator. experiment_state defaults to "NONE".
function recordingController(experimentState = "NONE") {
	return {
		notifyMonitor: vi.fn(),
		addInGamePlayer: vi.fn(),
		sendExpression: vi.fn(),
		sendAsk: vi.fn(),
		purgePlayer: vi.fn(),
		gama_connector: {
			jsonGamaState: { experiment_state: experimentState },
			// Mirrors GamaConnector's ownership gate (#156): an experiment we own, live.
			canTalkToExperiment: () => ["RUNNING", "PAUSED"].includes(experimentState),
		},
	} as unknown as Controller;
}

describe("PlayerManager over a real WebSocket", () => {
	let pm: PlayerManager;
	let controller: Controller;
	let client: TestClient;
	let url: string;

	beforeEach(async () => {
		const port = await freePort();
		process.env.HEADSET_WS_PORT = String(port);
		url = `ws://127.0.0.1:${port}`;
		controller = recordingController();
		pm = new PlayerManager(controller);
		client = openClient(url);
		await client.waitOpen();
	});

	afterEach(async () => {
		await client.close();
		pm.close();
	});

	async function register(id = "p1", heartbeat = 250) {
		client.send({ type: "connection", id, heartbeat });
		// The server answers a json_state carrying this player's id.
		return client.waitFor((m) => m.type === "json_state" && m.id_player === id);
	}

	it("registers a player from a connection message and echoes its state", async () => {
		const state = await register("p1");
		expect(state.connected).toBe(true);
		expect(state.in_game).toBe(false);
		expect(pm.getArrayPlayerList().p1).toBeDefined();
		expect(controller.notifyMonitor).toHaveBeenCalled();
	});

	it("replies pong to a ping", async () => {
		await register("p1");
		client.send({ type: "ping", id: "ping-42" });
		const pong = await client.waitFor((m) => m.type === "pong");
		expect(pong.id).toBe("ping-42");
	});

	it("delivers a simulation output to the addressed player", async () => {
		await register("p1");
		pm.broadcastSimulationOutput({ contents: [{ id: ["p1"], contents: { hello: "world" } }] });
		const out = await client.waitFor((m) => m.type === "json_output");
		expect(out.contents).toEqual({ hello: "world" });
	});

	// uWS closes a socket that sends more than maxPayloadLength, 16 KiB by default:
	// about 500 followed geometries in one move_geoms_followed.
	it("accepts a headset message larger than 16 KiB and forwards the ask with its sender", async () => {
		await register("p1");
		const ask = {
			type: "ask",
			action: "move_geoms_followed",
			args: JSON.stringify({ ids: "tree|||".repeat(10_000) }), // ~70 KB
			agent: "simulation[0].unity_linker[0]",
		};
		client.send(ask);

		await vi.waitFor(() => expect(controller.sendAsk).toHaveBeenCalled());
		const [forwarded, sender] = (controller.sendAsk as ReturnType<typeof vi.fn>).mock.calls[0];
		expect(forwarded).toMatchObject(ask);
		expect(sender).toBe("127.0.0.1");
		expect(client.socket.readyState).toBe(client.socket.OPEN);
	});

	// With the 64 KiB uWS default, once the kernel buffer to a headset busy on the WiFi was full,
	// uWS silently dropped every further message from GAMA.
	it("delivers every GAMA output to a headset that stalls for a moment", async () => {
		await register("p1");
		const outputs = 1200; // ~6 MB of 5 KB outputs: far past 64 KiB, under the new limit
		let received = 0;
		client.socket.on("message", (data) => {
			if (JSON.parse(data.toString()).type === "json_output") received++;
		});

		const tcp = (client.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket;
		tcp.pause(); // the headset stops reading
		const payload = "x".repeat(5000);
		for (let i = 0; i < outputs; i++) pm.broadcastSimulationOutput({ contents: [{ id: ["p1"], contents: payload }] });
		tcp.resume();

		await vi.waitFor(() => expect(received).toBe(outputs), { timeout: 10_000 });
	});

	it("sends heartbeat pings on the configured interval", async () => {
		await register("p1", 200);
		// The server pings on the heartbeat interval; reply so it doesn't reap us.
		const ping = await client.waitFor((m) => m.type === "ping" && m.id === undefined, 3000);
		expect(ping.type).toBe("ping");
		client.send({ type: "pong", id: "p1" });
	});

	// Regression: issue #3 — "Dynamic heartbeat". Each client may request its own
	// ping cadence via the `heartbeat` field of the connection message (a slower
	// rate for clients that need more time to initialise); the server must store
	// it per-player instead of the fixed 5s default.
	it("honours a per-client heartbeat interval from the connection message (issue #3)", async () => {
		client.send({ type: "connection", id: "slow", heartbeat: 1234 });
		await client.waitFor((m) => m.type === "json_state" && m.id_player === "slow");
		expect(pm.getArrayPlayerList().slow?.ping_interval).toBe(1234);
	});

	// The Unity template sends every connection field as a string.
	it("accepts the heartbeat as a string, as Unity sends it", async () => {
		client.send({ type: "connection", id: "unity", heartbeat: "1500" });
		await client.waitFor((m) => m.type === "json_state" && m.id_player === "unity");
		expect(pm.getArrayPlayerList().unity?.ping_interval).toBe(1500);
	});

	// setInterval turns an invalid delay, or one past 2^31 - 1 ms, into 1 ms: the headset was
	// flooded with pings and dropped as dead on the second one.
	it.each([
		["too short", 1, 100],
		["negative", -5, 5000],
		["zero", 0, 5000],
		["not a number", "abc", 5000],
		["an object", {}, 5000],
		["null", null, 5000],
		["past what setInterval accepts", 3_000_000_000, 2_147_483_647],
		["infinite", "Infinity", 5000],
	])("keeps a safe heartbeat when the requested one is %s", async (_name, heartbeat, expected) => {
		client.send({ type: "connection", id: "odd", heartbeat });
		await client.waitFor((m) => m.type === "json_state" && m.id_player === "odd");
		expect(pm.getArrayPlayerList().odd?.ping_interval).toBe(expected);

		// The timer itself, not only the stored value: 1 ms would give hundreds of pings
		let pings = 0;
		client.socket.on("message", (data) => {
			if (JSON.parse(data.toString()).type !== "ping") return;
			pings++;
			client.send({ type: "pong", id: "odd" });
		});
		await new Promise((resolve) => setTimeout(resolve, 350));
		expect(pings).toBeLessThanOrEqual(4);
		expect(client.socket.readyState).toBe(client.socket.OPEN);
	});

	it("falls back to the 5s default when no heartbeat is provided (issue #3)", async () => {
		client.send({ type: "connection", id: "default" });
		await client.waitFor((m) => m.type === "json_state" && m.id_player === "default");
		expect(pm.getArrayPlayerList().default?.ping_interval).toBe(5000);
	});
});

// Adversarial inputs + wrong-order lifecycle.
describe("PlayerManager chaos — malformed & lifecycle", () => {
	let pm: PlayerManager;
	let controller: Controller;
	let port: number;
	const clients: TestClient[] = [];

	function connect() {
		const c = openClient(`ws://127.0.0.1:${port}`);
		clients.push(c);
		return c;
	}

	beforeEach(async () => {
		port = await freePort();
		process.env.HEADSET_WS_PORT = String(port);
		controller = recordingController();
		pm = new PlayerManager(controller);
	});

	afterEach(async () => {
		for (const c of clients) await c.close();
		clients.length = 0;
		pm.close();
	});

	// uWS lets a handler's exception through as an uncaughtException: one such message, from any
	// device on the network, stopped the whole server.
	it.each([
		["text that is not JSON", "not json"],
		["truncated JSON", '{"type":"ask"'],
		["an empty message", ""],
		["null", "null"],
		["a number", "5"],
		["an array", "[]"],
		["a pong from a headset that never registered", '{"type":"pong"}'],
		["bytes that are not text", Buffer.from([0xff, 0xfe, 0x00])],
	])("survives %s and keeps serving", async (_name, payload) => {
		const c = connect();
		await c.waitOpen();
		c.socket.send(payload);
		c.send({ type: "connection", id: "after" });
		const state = await c.waitFor((m) => m.type === "json_state" && m.id_player === "after");
		expect(state.connected).toBe(true);
	});

	it("ignores an unknown message type and keeps serving", async () => {
		const c = connect();
		await c.waitOpen();
		c.send({ type: "totally_unknown_type" });
		// The server is unharmed: a real connection still registers.
		c.send({ type: "connection", id: "p1", heartbeat: 5000 });
		const state = await c.waitFor((m) => m.type === "json_state" && m.id_player === "p1");
		expect(state.connected).toBe(true);
	});

	it("does not reply to a ping from an unregistered client", async () => {
		const c = connect();
		await c.waitOpen();
		c.send({ type: "ping", id: "ghost" });
		await expect(c.waitFor((m) => m.type === "pong", 400)).rejects.toThrow(/timed out/);
	});

	it("registers a connection with no id without crashing", async () => {
		const c = connect();
		await c.waitOpen();
		c.send({ type: "connection", heartbeat: 5000 });
		const state = await c.waitFor((m) => m.type === "json_state");
		expect(state.connected).toBe(true);
		expect(controller.notifyMonitor).toHaveBeenCalled();
	});

	it("routes a player expression to the controller", async () => {
		const c = connect();
		await c.waitOpen();
		c.send({ type: "connection", id: "p1", heartbeat: 5000 });
		await c.waitFor((m) => m.type === "json_state");
		c.send({ type: "expression", id: "p1", expr: "do stuff;" });
		await vi.waitFor(() => expect(controller.sendExpression).toHaveBeenCalledWith("p1", "do stuff;"));
	});

	it("treats a second socket from the same host as a reconnect (one entry)", async () => {
		const c1 = connect();
		await c1.waitOpen();
		c1.send({ type: "connection", id: "p1", heartbeat: 5000 });
		await c1.waitFor((m) => m.type === "json_state");
		const before = Object.keys(pm.getArrayPlayerList()).length;

		const c2 = connect(); // same 127.0.0.1 → reconnect path fires on open
		await c2.waitOpen();
		await vi.waitFor(() =>
			expect((controller.notifyMonitor as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1),
		);
		expect(Object.keys(pm.getArrayPlayerList()).length).toBe(before);
	});

	it("ignores simulation output addressed to an unknown player id", () => {
		expect(() => pm.broadcastSimulationOutput({ contents: [{ id: ["nobody"], contents: { x: 1 } }] })).not.toThrow();
	});

	// GAMA keeps sending output to a player who left, every cycle. An error per output made
	// the file log write out its whole trace buffer each time.
	it("warns about output for an unknown player at most once, without logging an error", async () => {
		const records: LogRecord[] = [];
		await configure({
			reset: true,
			sinks: { memory: (record) => records.push(record) },
			loggers: [{ category: ["multi"], sinks: ["memory"], lowestLevel: "debug" }],
		});
		try {
			for (let cycle = 0; cycle < 50; cycle++)
				pm.broadcastSimulationOutput({ contents: [{ id: ["Player_gone"], contents: { x: cycle } }] });

			expect(records.filter((r) => r.level === "error" || r.level === "fatal")).toEqual([]);
			expect(records.filter((r) => r.level === "warning")).toHaveLength(1);
		} finally {
			await reset();
		}
	});

	// A headset reconnecting before its old socket's close event got a second heartbeat timer:
	// the close is ignored as stale and never cleared the first one. Pings then doubled.
	it("keeps a single heartbeat timer when a headset reconnects before its old socket closes", async () => {
		const c1 = connect();
		await c1.waitOpen();
		c1.send({ type: "connection", id: "p1", heartbeat: 200 });
		await c1.waitFor((m) => m.type === "json_state");

		const c2 = connect(); // same address: the reconnect path runs while c1 is still open
		let pings = 0;
		c2.socket.on("message", (data) => {
			if (JSON.parse(data.toString()).type !== "ping") return;
			pings++;
			c2.send({ type: "pong", id: "p1" });
		});
		await c2.waitOpen();
		await c1.close(); // the stale close: must not leave a timer behind either

		await new Promise((resolve) => setTimeout(resolve, 1000));
		// One timer at 200 ms: about 5 pings in a second. Two timers: about 10.
		expect(pings).toBeGreaterThanOrEqual(3);
		expect(pings).toBeLessThanOrEqual(7);
	});

	it("adds a player in-game when it connects during a RUNNING experiment", async () => {
		controller = recordingController("RUNNING");
		port = await freePort();
		process.env.HEADSET_WS_PORT = String(port);
		pm.close();
		pm = new PlayerManager(controller);

		const c = connect();
		await c.waitOpen();
		c.send({ type: "connection", id: "p1", heartbeat: 5000 });
		await c.waitFor((m) => m.type === "json_state");
		await vi.waitFor(() => expect(controller.addInGamePlayer).toHaveBeenCalled());
		expect(pm.getArrayPlayerList().p1?.in_game).toBe(true);
	});
});

// Regression: field report from a 6-headset classroom (2026-11-05). With GAMA
// connected, only the first headset could join; any other headset was taken as
// that first player reconnecting, keeping its id and color. Cause: uWS's
// ws.getRemoteAddressAsText() returns "" in open/message/close, so every headset
// was keyed by "". The address is now captured at upgrade time.
describe("PlayerManager — one player per headset address", () => {
	let pm: PlayerManager;
	let controller: Controller;
	let port: number;
	let sources: [LoopbackSource, LoopbackSource];
	const clients: TestClient[] = [];

	function connectFrom(source: LoopbackSource) {
		const c = openClient(
			`ws://${source.host}:${port}`,
			source.localAddress ? { localAddress: source.localAddress } : undefined,
		);
		clients.push(c);
		return c;
	}

	async function registerFrom(source: LoopbackSource, id: string) {
		const c = connectFrom(source);
		await c.waitOpen();
		c.send({ type: "connection", id, heartbeat: 60_000 });
		await c.waitFor((m) => m.type === "json_state" && m.id_player === id);
		return c;
	}

	const keyOf = (id: string) => [...pm.playerList.entries()].find(([, p]) => p.id === id)?.[0];

	beforeEach(async () => {
		sources = await twoLoopbackSources();
		port = await freePort();
		process.env.HEADSET_WS_PORT = String(port);
		controller = recordingController("RUNNING");
		pm = new PlayerManager(controller);
	});

	afterEach(async () => {
		for (const c of clients) await c.close();
		clients.length = 0;
		pm.close();
	});

	it("keys a player by the client's real address, never an empty string", async () => {
		await registerFrom(sources[0], "Player_1");
		expect(pm.playerList.has("")).toBe(false);
		expect(keyOf("Player_1")).toBe(sources[0].expectedKey);
	});

	it("registers two headsets from different addresses as two players", async () => {
		await registerFrom(sources[0], "Player_102");
		await registerFrom(sources[1], "Player_103");

		expect(pm.playerList.size).toBe(2);
		expect(Object.keys(pm.getArrayPlayerList()).sort()).toEqual(["Player_102", "Player_103"]);
		const [key102, key103] = [keyOf("Player_102"), keyOf("Player_103")];
		expect(key102).not.toBe(key103);
		if (sources[1].expectedKey) expect(key103).toBe(sources[1].expectedKey);
	});

	it("adds every headset to the running GAMA experiment", async () => {
		await registerFrom(sources[0], "Player_102");
		await registerFrom(sources[1], "Player_103");

		await vi.waitFor(() => expect(controller.addInGamePlayer).toHaveBeenCalledTimes(2));
		expect(controller.addInGamePlayer).toHaveBeenCalledWith(keyOf("Player_102"));
		expect(controller.addInGamePlayer).toHaveBeenCalledWith(keyOf("Player_103"));
		expect(pm.getArrayPlayerList().Player_102?.in_game).toBe(true);
		expect(pm.getArrayPlayerList().Player_103?.in_game).toBe(true);
	});

	it("delivers each headset its own simulation output", async () => {
		const c102 = await registerFrom(sources[0], "Player_102");
		const c103 = await registerFrom(sources[1], "Player_103");

		pm.broadcastSimulationOutput({
			contents: [
				{ id: ["Player_102"], contents: { for: "102" } },
				{ id: ["Player_103"], contents: { for: "103" } },
			],
		});

		expect((await c102.waitFor((m) => m.type === "json_output")).contents).toEqual({ for: "102" });
		expect((await c103.waitFor((m) => m.type === "json_output")).contents).toEqual({ for: "103" });
	});

	it("registers a different headset after the first one disconnects", async () => {
		const first = await registerFrom(sources[0], "Player_102");
		await first.close();
		await vi.waitFor(() => expect(pm.getArrayPlayerList().Player_102?.connected).toBe(false));

		const second = await registerFrom(sources[1], "Player_103");

		// The new headset keeps its own identity instead of taking over Player_102
		expect(pm.getArrayPlayerList().Player_103?.connected).toBe(true);
		expect(pm.getArrayPlayerList().Player_102?.connected).toBe(false);
		second.send({ type: "expression", expr: "do stuff;" });
		await vi.waitFor(() => expect(controller.sendExpression).toHaveBeenCalledWith("Player_103", "do stuff;"));
	});

	it("still restores the same player when a headset reconnects from its address", async () => {
		const first = await registerFrom(sources[0], "Player_102");
		await first.close();
		await vi.waitFor(() => expect(pm.getArrayPlayerList().Player_102?.connected).toBe(false));

		const again = connectFrom(sources[0]);
		await again.waitOpen();
		const state = await again.waitFor((m) => m.type === "json_state" && m.id_player === "Player_102");

		expect(state.connected).toBe(true);
		expect(pm.playerList.size).toBe(1);
	});
});
