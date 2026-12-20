// Node-only fixtures shared by the server source tests, the `setup` suite, and the
// `integration` project's global setup. The `integration` project's own test file imports
// `tests/setup.ts` instead and reaches nothing under `node:*` or `@src/*`, so the
// platform-WebSocket client side stays free of Node primitives.

import type { Matrix, MatrixCase, MatrixSubject, StateScenario, TLACase } from '@orkestrel/test'
import type { NodeWebSocketInterface, WebSocketFrame, WebSocketReadyState } from '@src/server'
import type { LoopbackInterface } from '@orkestrel/test/server'
import type { Socket } from 'node:net'
import { AsyncLocalStorage, createHook } from 'node:async_hooks'
import { createServer } from 'node:http'
import { Duplex, PassThrough } from 'node:stream'
import {
	buildMatrixSubjects,
	captureError,
	filterMatrixDistinct,
	resolveRoot,
	waitForCondition,
} from '@orkestrel/test'
import { createLoopback, readMatrix } from '@orkestrel/test/server'
import {
	WEBSOCKET_CLOSE_NORMAL,
	WEBSOCKET_OPCODE_BINARY,
	WEBSOCKET_OPCODE_CLOSE,
	WEBSOCKET_OPCODE_CONTINUATION,
	WEBSOCKET_OPCODE_PING,
	WEBSOCKET_OPCODE_PONG,
	WEBSOCKET_OPCODE_TEXT,
	createNodeWebSocket,
	encodeWebSocketFrame,
	isWebSocketError,
	parseWebSocketFrame,
} from '@src/server'
import {
	INTEGRATION_CLOSE_CUSTOM_REQUEST,
	INTEGRATION_CLOSE_NORMAL_REQUEST,
	INTEGRATION_COUNT_PREFIX,
	INTEGRATION_COUNT_REQUEST,
} from './setup.js'

// One endpoint of a cross-wired in-memory socket pair. Writes enter the partner's
// inbound channel; reads are push-driven by this endpoint's own channel.
class DuplexEnd extends Duplex {
	readonly #inbound: PassThrough
	readonly #outbound: PassThrough

	constructor(inbound: PassThrough, outbound: PassThrough) {
		super()
		this.#inbound = inbound
		this.#outbound = outbound
		this.#inbound.on('data', (chunk: Buffer) => {
			this.push(chunk)
		})
		this.#inbound.on('end', () => {
			this.push(null)
		})
	}

	override _read(): void {}

	override _write(
		chunk: Buffer,
		_encoding: BufferEncoding,
		callback: (error?: Error) => void,
	): void {
		this.#outbound.write(chunk)
		callback()
	}
}

/** Creates a real, cross-wired in-memory Duplex pair without harness error sinks. */
export function duplexPair(): readonly [Duplex, Duplex] {
	const toServer = new PassThrough()
	const toClient = new PassThrough()
	return [new DuplexEnd(toServer, toClient), new DuplexEnd(toClient, toServer)]
}

/** Waits for frame writes to propagate across a {@link duplexPair}. */
export function flushSocket(): Promise<void> {
	return new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
}

class SyncCloseDuplex extends Duplex {
	override _read(): void {}

	override _write(
		_chunk: Buffer,
		_encoding: BufferEncoding,
		callback: (error?: Error) => void,
	): void {
		callback()
	}

	override _final(callback: (error?: Error) => void): void {
		this.emit('close')
		callback()
	}
}

/** Creates a real Duplex whose graceful end emits close synchronously without destroying itself. */
export function createSyncCloseDuplex(): Duplex {
	return new SyncCloseDuplex()
}

class BackpressuredDuplex extends Duplex {
	override _read(): void {}

	override _write(
		_chunk: Buffer,
		_encoding: BufferEncoding,
		_callback: (error?: Error) => void,
	): void {}
}

/** Creates a real Duplex whose writes stay in flight like a full peer send buffer. */
export function createBackpressuredDuplex(): Duplex {
	return new BackpressuredDuplex()
}

/**
 * Counts active Node Timeout handles created inside `action` and its async continuations that remain uncollected afterward.
 *
 * @param action - The synchronous or asynchronous operation to observe.
 * @returns The count of Timeout async resources still active after propagation ticks.
 */
export async function measureLeakedTimeouts(action: () => void | Promise<void>): Promise<number> {
	const active = new Set<number>()
	const scope = new AsyncLocalStorage<boolean>()
	const hook = createHook({
		init: (asyncId, type) => {
			if (type === 'Timeout' && scope.getStore() === true) active.add(asyncId)
		},
		destroy: (asyncId) => {
			active.delete(asyncId)
		},
	})
	hook.enable()
	try {
		await scope.run(true, action)
		await flushSocket()
		return active.size
	} finally {
		hook.disable()
	}
}

/** Options for {@link encodeTestFrame}, adding explicit FIN control to the public encoder. */
export interface TestFrameOptions {
	readonly masked?: boolean
	readonly fin?: boolean
	readonly mask?: Buffer
}

/** Represents the live echo fixture: the URL clients dial, the sockets it holds, and its teardown. */
export interface EchoServerInterface {
	readonly url: string
	readonly sockets: ReadonlySet<NodeWebSocketInterface>
	destroy(): Promise<void>
}

/** Builds deterministic pseudo-random bytes from a seeded generator. */
export function randomBuffer(rng: () => number, length: number): Buffer {
	const buffer = Buffer.alloc(length)
	for (const [index] of buffer.entries()) buffer[index] = Math.floor(rng() * 256)
	return buffer
}

/**
 * Builds the frame-payload corpus that spans every RFC 6455 length form: the 7-bit form
 * (0, 1, 125), the 126 + 16-bit boundary (126, 127, 65 535), the 127 + 64-bit boundary
 * (65 536), then large payloads up to 200 KB.
 *
 * @param rng - A seeded generator (see `seededRandom` from `@orkestrel/contract`), which fixes every byte, so one seed yields one corpus
 * @returns The payloads, the repeated short forms first and the large payloads last
 */
export function buildCorpus(rng: () => number): readonly Buffer[] {
	const lengths = [0, 1, 125, 126, 127, 65_535, 65_536]
	const large = [70_000, 90_000, 120_000, 150_000, 200_000]
	return [
		...lengths.flatMap((length) => Array.from({ length: 25 }, () => randomBuffer(rng, length))),
		...large.map((length) => randomBuffer(rng, length)),
	]
}

/** Encodes one RFC 6455 frame for tests, optionally clearing FIN for fragmentation cases. */
export function encodeTestFrame(
	opcode: number,
	payload: Buffer | string,
	options?: TestFrameOptions,
): Buffer {
	const wire = encodeWebSocketFrame(opcode, payload, options)
	if (options?.fin === false) {
		wire.writeUInt8(wire.readUInt8(0) & 0x7f, 0)
	}
	return wire
}

/**
 * Collects frames written to a pair's client endpoint after stripping the HTTP upgrade
 * response. The returned array grows as complete frames arrive.
 */
export function readClientFrames(client: Duplex): { readonly frames: readonly WebSocketFrame[] } {
	return new ClientFrames(client)
}

class ClientFrames {
	readonly #frames: WebSocketFrame[] = []
	#buffer: Buffer = Buffer.alloc(0)
	#handshook = false
	readonly #terminator = Buffer.from('\r\n\r\n')

	constructor(client: Duplex) {
		client.on('data', (chunk: Buffer) => this.#receive(chunk))
	}

	get frames(): readonly WebSocketFrame[] {
		return this.#frames
	}

	#receive(chunk: Buffer): void {
		this.#buffer = Buffer.concat([this.#buffer, chunk])
		if (!this.#handshook) {
			const index = this.#buffer.indexOf(this.#terminator)
			if (index < 0) return
			this.#buffer = this.#buffer.subarray(index + this.#terminator.length)
			this.#handshook = true
		}
		for (;;) {
			const parsed = parseWebSocketFrame(this.#buffer)
			if (parsed === undefined) return
			this.#buffer = this.#buffer.subarray(parsed.consumed)
			this.#frames.push(parsed)
		}
	}
}

// The listening half of the echo fixture: it holds the loopback and the live socket set
// that `createEchoServer` wires, and tears both down. The wiring stays in the factory
// because the upgrade handler is where a socket joins the set.
class EchoServer implements EchoServerInterface {
	readonly #loopback: LoopbackInterface
	readonly #sockets: Set<NodeWebSocketInterface>

	constructor(loopback: LoopbackInterface, sockets: Set<NodeWebSocketInterface>) {
		this.#loopback = loopback
		this.#sockets = sockets
	}

	get url(): string {
		return `ws://127.0.0.1:${this.#loopback.port}`
	}

	get sockets(): ReadonlySet<NodeWebSocketInterface> {
		return this.#sockets
	}

	async destroy(): Promise<void> {
		for (const ws of this.#sockets) ws.destroy()
		this.#sockets.clear()
		await this.#loopback.destroy()
	}
}

/**
 * Starts a real loopback `node:http` server that upgrades every WebSocket request to a
 * server-mode `createNodeWebSocket` and echoes each text frame back as `echo: <text>`.
 *
 * @returns The listening fixture — its `ws://` URL, its live sockets, and its teardown
 *
 * @remarks
 * Routing reads the integration command vocabulary `tests/setup.ts` centralizes:
 * `INTEGRATION_CLOSE_NORMAL_REQUEST` closes `1000` with `done`,
 * `INTEGRATION_CLOSE_CUSTOM_REQUEST` closes `4000` with `app-reason`, and
 * `INTEGRATION_COUNT_REQUEST` answers `INTEGRATION_COUNT_PREFIX` plus the live socket
 * total. A plain request answers `404`, and an upgrade request carrying no string
 * `sec-websocket-key` header has its socket destroyed.
 */
export async function createEchoServer(): Promise<EchoServerInterface> {
	const sockets = new Set<NodeWebSocketInterface>()
	const server = createServer((_request, response) => {
		response.writeHead(404)
		response.end()
	})
	server.on('upgrade', (request, socket: Socket, head) => {
		const key = request.headers['sec-websocket-key']
		if (typeof key !== 'string') {
			socket.destroy()
			return
		}
		const ws = createNodeWebSocket({
			socket,
			key,
			head,
			on: {
				message: (text) => {
					if (text === INTEGRATION_CLOSE_NORMAL_REQUEST) {
						ws.close(1000, 'done')
						return
					}
					if (text === INTEGRATION_CLOSE_CUSTOM_REQUEST) {
						ws.close(4000, 'app-reason')
						return
					}
					if (text === INTEGRATION_COUNT_REQUEST) {
						ws.send(`${INTEGRATION_COUNT_PREFIX}${sockets.size}`)
						return
					}
					ws.send(`echo: ${text}`)
				},
				close: () => {
					sockets.delete(ws)
				},
			},
		})
		sockets.add(ws)
	})
	return new EchoServer(await createLoopback(server), sockets)
}

/** Names the entry phase modeled in `websocket.md`. */
export type WebSocketMatrixSurface = 'construct' | 'transition'

/** Names the observable lifecycle states of a `NodeWebSocket` in `websocket.md`. */
export type WebSocketLifecycleState = 'connecting' | WebSocketTransitionState

/** Names the runtime states evaluated in `scanMatrixTransitions`. */
export type WebSocketTransitionState = 'open' | 'closing' | 'closed'

/** Names the socket framing role in `websocket.md`. */
export type WebSocketMode = 'server' | 'client'

/** Names constructor option validity in `websocket.md`. */
export type WebSocketOptionValidity = 'valid' | 'invalid'

/** Names buffered `options.head` contents in `websocket.md`. */
export type WebSocketHeadKind = 'absent' | 'text' | 'closeValid' | 'breach'

/** Names `AbortSignal` state in `websocket.md`. */
export type WebSocketSignalState = 'live' | 'aborted'

/** Names the operations and socket triggers modeled in `websocket.md`. */
export type WebSocketMatrixEvent =
	| 'construct'
	| 'send'
	| 'ping'
	| 'close'
	| 'inbound'
	| 'timeout'
	| 'abort'
	| 'socketError'
	| 'destroy'

/** Names the runtime transition events evaluated in `scanMatrixTransitions`. */
export type WebSocketRuntimeEvent = Exclude<WebSocketMatrixEvent, 'construct'>

/** Names the operation or inbound frame variant in `websocket.md`. */
export type WebSocketMatrixVariant =
	| 'normal'
	| 'oversize'
	| 'badCode'
	| 'ping'
	| 'pong'
	| 'closeValid'
	| 'closeInvalid'
	| 'unmasked'
	| 'rsv'
	| 'nonCanonical'
	| 'strayCont'
	| 'reservedOp'
	| 'binary'
	| 'badUtf8'
	| 'overCap'

/** Represents one strongly typed subject evaluated against `tests/fixtures/matrices/websocket.md`. */
export interface WebSocketMatrixSubject {
	readonly surface: WebSocketMatrixSurface
	readonly from: WebSocketLifecycleState
	readonly mode: WebSocketMode
	readonly optionCheck: WebSocketOptionValidity
	readonly head: WebSocketHeadKind
	readonly signal: WebSocketSignalState
	readonly event: WebSocketMatrixEvent
	readonly variant: WebSocketMatrixVariant
}

/** Holds the live `NodeWebSocket` and observations driven by a `StateScenario`. */
export interface WebSocketScenarioContext {
	readonly server: Duplex
	readonly client: Duplex
	readonly controller: AbortController
	readonly collector: { readonly frames: readonly WebSocketFrame[] }
	readonly events: string[]
	readonly closes: Array<number | undefined>
	readonly errors: unknown[]
	readonly ws: NodeWebSocketInterface
}

/** Resolves the workspace root URL from this root setup module. */
export const WORKSPACE_ROOT: URL = resolveRoot(import.meta)

/** Resolves the matrix fixture directory URL anchored to the workspace root. */
export const MATRIX_DIRECTORY: URL = new URL('tests/fixtures/matrices/', WORKSPACE_ROOT)

/** Holds the canonical RFC 6455 §1.3 test `Sec-WebSocket-Key`. */
export const WEBSOCKET_TEST_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

/** Lists the declared entry surfaces in `websocket.md`. */
export const WEBSOCKET_SURFACES: readonly WebSocketMatrixSurface[] = Object.freeze([
	'construct',
	'transition',
])

/** Lists the complete declared `readyState` labels including `connecting`. */
export const WEBSOCKET_STATES: readonly WebSocketLifecycleState[] = Object.freeze([
	'connecting',
	'open',
	'closing',
	'closed',
])

/** Lists the runtime lifecycle states evaluated by `scanMatrixTransitions`. */
export const WEBSOCKET_TRANSITION_STATES: readonly WebSocketTransitionState[] = Object.freeze([
	'open',
	'closing',
	'closed',
])

/** Lists the declared framing modes. */
export const WEBSOCKET_MODES: readonly WebSocketMode[] = Object.freeze(['server', 'client'])

/** Lists the declared option-validity values. */
export const WEBSOCKET_OPTION_CHECKS: readonly WebSocketOptionValidity[] = Object.freeze([
	'valid',
	'invalid',
])

/** Lists the declared `options.head` kinds. */
export const WEBSOCKET_HEADS: readonly WebSocketHeadKind[] = Object.freeze([
	'absent',
	'text',
	'closeValid',
	'breach',
])

/** Lists the declared `AbortSignal` states. */
export const WEBSOCKET_SIGNALS: readonly WebSocketSignalState[] = Object.freeze(['live', 'aborted'])

/** Lists every declared matrix event including `construct`. */
export const WEBSOCKET_EVENTS: readonly WebSocketMatrixEvent[] = Object.freeze([
	'construct',
	'send',
	'ping',
	'close',
	'inbound',
	'timeout',
	'abort',
	'socketError',
	'destroy',
])

/** Lists runtime events evaluated by `scanMatrixTransitions`. */
export const WEBSOCKET_RUNTIME_EVENTS: readonly WebSocketRuntimeEvent[] = Object.freeze([
	'send',
	'ping',
	'close',
	'inbound',
	'timeout',
	'abort',
	'socketError',
	'destroy',
])

/** Lists all declared operation and frame variants. */
export const WEBSOCKET_VARIANTS: readonly WebSocketMatrixVariant[] = Object.freeze([
	'normal',
	'oversize',
	'badCode',
	'ping',
	'pong',
	'closeValid',
	'closeInvalid',
	'unmasked',
	'rsv',
	'nonCanonical',
	'strayCont',
	'reservedOp',
	'binary',
	'badUtf8',
	'overCap',
])

/** Lists all guard combinations passed to `scanMatrixTransitions`. */
export const WEBSOCKET_GUARDS: readonly MatrixSubject[] = Object.freeze(
	buildMatrixSubjects({
		surface: ['transition'],
		variant: WEBSOCKET_VARIANTS,
	}),
)

/** Lists all typed subjects across construction (32) and runtime transitions (360). */
export const WEBSOCKET_SUBJECTS: readonly WebSocketMatrixSubject[] = Object.freeze([
	...WEBSOCKET_MODES.flatMap((mode) =>
		WEBSOCKET_OPTION_CHECKS.flatMap((optionCheck) =>
			WEBSOCKET_HEADS.flatMap((head) =>
				WEBSOCKET_SIGNALS.map((signal) => ({
					surface: 'construct' as const,
					from: 'connecting' as const,
					mode,
					optionCheck,
					head,
					signal,
					event: 'construct' as const,
					variant: 'normal' as const,
				})),
			),
		),
	),
	...WEBSOCKET_TRANSITION_STATES.flatMap((from) =>
		WEBSOCKET_RUNTIME_EVENTS.flatMap((event) =>
			WEBSOCKET_VARIANTS.map((variant) => ({
				surface: 'transition' as const,
				from,
				mode: 'server' as const,
				optionCheck: 'valid' as const,
				head: 'absent' as const,
				signal: 'live' as const,
				event,
				variant,
			})),
		),
	),
])

/** Lists concept words in `why` prose and the condition columns that ground each concept. */
export const WEBSOCKET_SPOKEN: ReadonlyArray<
	readonly [pattern: RegExp, fields: readonly string[]]
> = Object.freeze([
	[/\bserver\b/iu, ['mode']],
	[/\bclient\b/iu, ['mode']],
	[/\bhead\b/iu, ['head']],
	[/\bsignal\b/iu, ['signal', 'event']],
	[/\boversize\b/iu, ['variant']],
	[/\bbadCode\b/iu, ['variant']],
	[/\bcloseValid\b/iu, ['head', 'variant']],
	[/\btimeout\b/iu, ['event']],
	[/\bsocketError\b/iu, ['event']],
	[/\bdestroy\b/iu, ['event', 'signal']],
])

/** Reads and parses the tracked `websocket` Markdown matrix fixture. */
export function readWebSocketMatrix(): Matrix {
	return readMatrix(MATRIX_DIRECTORY, 'websocket')
}

/** Converts a typed `WebSocketMatrixSubject` into a flat `MatrixSubject` record. */
export function toFlatWebSocketSubject(subject: WebSocketMatrixSubject): MatrixSubject {
	return {
		surface: subject.surface,
		from: subject.from,
		mode: subject.mode,
		optionCheck: subject.optionCheck,
		head: subject.head,
		signal: subject.signal,
		event: subject.event,
		variant: subject.variant,
	}
}

/** Maps a numeric `WebSocketReadyState` onto its matrix state label. */
export function mapReadyStateToLabel(state: WebSocketReadyState): WebSocketTransitionState {
	if (state === 1) return 'open'
	if (state === 2) return 'closing'
	return 'closed'
}

/** Builds a valid close payload buffer carrying a 2-byte big-endian close code. */
export function buildClosePayload(code: number, reason?: string): Buffer {
	const text = reason === undefined ? Buffer.alloc(0) : Buffer.from(reason, 'utf-8')
	const payload = Buffer.alloc(2 + text.length)
	payload.writeUInt16BE(code, 0)
	text.copy(payload, 2)
	return payload
}

/** Builds raw upgrade `head` bytes matching `WebSocketHeadKind` and framing `mode`. */
export function buildHeadBytes(head: WebSocketHeadKind, mode: WebSocketMode): Buffer | undefined {
	const masked = mode === 'server'
	if (head === 'absent') return undefined
	if (head === 'text') return encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, 'hi', { masked })
	if (head === 'closeValid') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_CLOSE, buildClosePayload(WEBSOCKET_CLOSE_NORMAL), {
			masked,
		})
	}
	return encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, 'breach', { masked: !masked })
}

/** Builds inbound wire bytes matching `WebSocketMatrixVariant` for a server-mode socket. */
export function buildInboundWire(variant: WebSocketMatrixVariant): Buffer {
	if (variant === 'normal' || variant === 'oversize' || variant === 'badCode') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, 'hello', { masked: true })
	}
	if (variant === 'ping') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_PING, Buffer.alloc(0), { masked: true })
	}
	if (variant === 'pong') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_PONG, Buffer.alloc(0), { masked: true })
	}
	if (variant === 'closeValid') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_CLOSE, buildClosePayload(WEBSOCKET_CLOSE_NORMAL), {
			masked: true,
		})
	}
	if (variant === 'closeInvalid') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_CLOSE, buildClosePayload(1005), { masked: true })
	}
	if (variant === 'unmasked') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, 'unmasked')
	}
	if (variant === 'rsv') {
		const wire = encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, 'rsv', { masked: true })
		wire.writeUInt8(wire.readUInt8(0) | 0x10, 0)
		return wire
	}
	if (variant === 'nonCanonical') {
		return Buffer.from([0x81, 0xfe, 0, 1])
	}
	if (variant === 'strayCont') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_CONTINUATION, 'stray', { masked: true })
	}
	if (variant === 'reservedOp') {
		return encodeWebSocketFrame(0x03, 'reserved', { masked: true })
	}
	if (variant === 'binary') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_BINARY, Buffer.from([1, 2]), { masked: true })
	}
	if (variant === 'badUtf8') {
		return encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, Buffer.from([0xff, 0xfe]), { masked: true })
	}
	return encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, Buffer.alloc(20, 0x61), { masked: true })
}

/** Drives one real `NodeWebSocket` instance for a `WebSocketMatrixSubject`. */
export async function driveWebSocketCase(subject: WebSocketMatrixSubject): Promise<MatrixCase> {
	if (subject.surface === 'construct') {
		return driveConstructCase(subject)
	}
	return driveTransitionCase(subject)
}

async function driveConstructCase(subject: WebSocketMatrixSubject): Promise<MatrixCase> {
	const [server, client] = duplexPair()
	const chunks: Buffer[] = []
	client.on('data', (chunk: Buffer) => chunks.push(chunk))
	const controller = new AbortController()
	if (subject.signal === 'aborted') controller.abort()

	const emittedList: string[] = []
	const closeCodes: Array<number | undefined> = []
	const head = buildHeadBytes(subject.head, subject.mode)
	const created = attemptConstructWebSocket(
		server,
		controller.signal,
		subject,
		head,
		emittedList,
		closeCodes,
	)

	if (!created.ok) {
		server.destroy()
		client.destroy()
		return {
			label: JSON.stringify(subject),
			subject: toFlatWebSocketSubject(subject),
			observed: {
				to: 'closed',
				handshake: 'skipped',
				closeCode: 'none',
				emitted: 'none',
				errorCode: created.errorCode,
			},
		}
	}

	await flushSocket()
	const text = Buffer.concat(chunks).toString('utf-8')
	const handshake = text.startsWith('HTTP/1.1 101 Switching Protocols') ? 'written' : 'skipped'
	const closeCode = closeCodes.at(-1)
	const emitted = emittedList.includes('close')
		? 'close'
		: emittedList.includes('open')
			? 'open'
			: 'none'
	const to = mapReadyStateToLabel(created.ws.readyState)
	created.ws.destroy()
	return {
		label: JSON.stringify(subject),
		subject: toFlatWebSocketSubject(subject),
		observed: {
			to,
			handshake,
			closeCode: closeCode === undefined ? 'none' : closeCode,
			emitted,
			errorCode: 'none',
		},
	}
}

function attemptConstructWebSocket(
	server: Duplex,
	signal: AbortSignal,
	subject: WebSocketMatrixSubject,
	head: Buffer | undefined,
	emittedList: string[],
	closeCodes: Array<number | undefined>,
):
	| { readonly ok: true; readonly ws: NodeWebSocketInterface }
	| { readonly ok: false; readonly errorCode: string } {
	try {
		const ws = createNodeWebSocket({
			socket: server,
			...(subject.mode === 'server' ? { key: WEBSOCKET_TEST_KEY } : {}),
			...(subject.optionCheck === 'invalid' ? { payload: -1 } : {}),
			...(head === undefined ? {} : { head }),
			signal,
			on: {
				open: () => emittedList.push('open'),
				close: (code) => {
					emittedList.push('close')
					closeCodes.push(code)
				},
			},
		})
		return { ok: true, ws }
	} catch (error) {
		return { ok: false, errorCode: isWebSocketError(error) ? error.code : 'none' }
	}
}

async function driveTransitionCase(subject: WebSocketMatrixSubject): Promise<MatrixCase> {
	const [server, client] = duplexPair()
	const controller = new AbortController()
	const emittedList: string[] = []
	const closeCodes: Array<number | undefined> = []
	const ws = createNodeWebSocket({
		socket: server,
		key: WEBSOCKET_TEST_KEY,
		payload: 10,
		timeout: subject.event === 'timeout' ? 10 : 5_000,
		signal: controller.signal,
		on: {
			message: () => emittedList.push('message'),
			ping: () => emittedList.push('ping'),
			pong: () => emittedList.push('pong'),
			close: (code) => {
				emittedList.push('close')
				closeCodes.push(code)
			},
			error: () => emittedList.push('error'),
		},
	})
	await flushSocket()

	if (subject.from === 'closing') {
		ws.close(WEBSOCKET_CLOSE_NORMAL, 'bye')
		await flushSocket()
	} else if (subject.from === 'closed') {
		ws.destroy()
		await flushSocket()
	}

	emittedList.length = 0
	closeCodes.length = 0
	const errorCode = await applyWebSocketMatrixEvent(ws, client, server, controller, subject)
	const to = mapReadyStateToLabel(ws.readyState)
	const emitted = emittedList.includes('error') ? 'error' : (emittedList.at(-1) ?? 'none')
	const closeCode =
		emittedList.includes('close') && closeCodes.at(-1) !== undefined ? closeCodes.at(-1) : undefined
	ws.destroy()

	return {
		label: JSON.stringify(subject),
		subject: toFlatWebSocketSubject(subject),
		observed: {
			to,
			handshake: 'skipped',
			closeCode: closeCode === undefined ? 'none' : closeCode,
			emitted,
			errorCode,
		},
	}
}

async function applyWebSocketMatrixEvent(
	ws: NodeWebSocketInterface,
	client: Duplex,
	server: Duplex,
	controller: AbortController,
	subject: WebSocketMatrixSubject,
): Promise<string> {
	if (subject.event === 'send') {
		ws.send('hi')
		await flushSocket()
		return 'none'
	}
	if (subject.event === 'ping') {
		const thrown = captureError(() =>
			ws.ping(subject.variant === 'oversize' ? 'a'.repeat(126) : 'hi'),
		)
		await flushSocket()
		return isWebSocketError(thrown) ? thrown.code : 'none'
	}
	if (subject.event === 'close') {
		const thrown = captureError(() => {
			if (subject.variant === 'badCode') ws.close(1005)
			else if (subject.variant === 'oversize') ws.close(WEBSOCKET_CLOSE_NORMAL, 'a'.repeat(124))
			else ws.close(WEBSOCKET_CLOSE_NORMAL, 'bye')
		})
		await flushSocket()
		return isWebSocketError(thrown) ? thrown.code : 'none'
	}
	if (subject.event === 'inbound') {
		client.write(buildInboundWire(subject.variant))
		await flushSocket()
		return 'none'
	}
	if (subject.event === 'timeout') {
		if (subject.from === 'closing') {
			await waitForCondition(
				'close-handshake timeout transitions to closed',
				() => ws.readyState === 3,
				{
					budget: 1000,
				},
			)
		} else {
			await flushSocket()
		}
		return 'none'
	}
	if (subject.event === 'abort') {
		controller.abort()
		await flushSocket()
		return 'none'
	}
	if (subject.event === 'socketError') {
		server.emit('error', new Error('socket fault'))
		await flushSocket()
		return 'none'
	}
	ws.destroy()
	await flushSocket()
	return 'none'
}

/** Collects deduplicated real-`NodeWebSocket` `MatrixCase` observations across all subjects. */
export async function collectWebSocketCases(): Promise<readonly MatrixCase[]> {
	const cases: MatrixCase[] = []
	for (const subject of WEBSOCKET_SUBJECTS) {
		cases.push(await driveWebSocketCase(subject))
	}
	return filterMatrixDistinct(cases)
}

/** Creates a fresh `WebSocketScenarioContext` for sequential `StateScenario` runs. */
export function createWebSocketScenarioContext(): WebSocketScenarioContext {
	const [server, client] = duplexPair()
	const controller = new AbortController()
	const collector = readClientFrames(client)
	const events: string[] = []
	const closes: Array<number | undefined> = []
	const errors: unknown[] = []
	const ws = createNodeWebSocket({
		socket: server,
		key: WEBSOCKET_TEST_KEY,
		payload: 10,
		timeout: 15,
		signal: controller.signal,
		on: {
			open: () => events.push('open'),
			message: (text) => events.push(`message:${text}`),
			ping: () => events.push('ping'),
			pong: () => events.push('pong'),
			close: (code) => {
				events.push(`close:${String(code)}`)
				closes.push(code)
			},
			error: (error) => {
				events.push('error')
				errors.push(error)
			},
		},
	})
	return { server, client, controller, collector, events, closes, errors, ws }
}

/** Asserts that `context.ws` matches `expectedState`, throwing with detail otherwise. */
export function assertWebSocketState(
	context: WebSocketScenarioContext,
	expectedState: WebSocketTransitionState,
): void {
	const actual = mapReadyStateToLabel(context.ws.readyState)
	if (actual !== expectedState) {
		throw new Error(`Expected WebSocket state ${expectedState}, observed ${actual}`)
	}
}

/** Builds typed `StateScenario` proofs covering `open`, `closing`, and `closed` transitions. */
export function buildWebSocketScenarios(): ReadonlyArray<
	StateScenario<WebSocketTransitionState, WebSocketRuntimeEvent, WebSocketScenarioContext>
> {
	return [
		{
			transition: {
				name: 'open sends and receives text, ping, and pong while staying open',
				from: 'open',
				event: 'inbound',
				to: 'open',
			},
			arrange: async (context, state) => {
				await flushSocket()
				assertWebSocketState(context, state)
			},
			act: async (context) => {
				context.ws.send('hi')
				context.client.write(buildInboundWire('normal'))
				context.client.write(buildInboundWire('ping'))
				context.client.write(buildInboundWire('pong'))
				await flushSocket()
			},
			assert: (context, state) => {
				assertWebSocketState(context, state)
				if (
					!context.events.includes('message:hello') ||
					!context.events.includes('ping') ||
					!context.events.includes('pong') ||
					!context.collector.frames.some((frame) => frame.opcode === WEBSOCKET_OPCODE_PONG)
				) {
					throw new Error('Expected open socket to handle text, ping, and pong')
				}
				context.ws.destroy()
			},
		},
		{
			transition: {
				name: 'open transitions to closing on valid close and finishes on peer close echo',
				from: 'open',
				event: 'close',
				to: 'closing',
			},
			arrange: async (context, state) => {
				await flushSocket()
				assertWebSocketState(context, state)
			},
			act: async (context) => {
				context.ws.close(WEBSOCKET_CLOSE_NORMAL, 'done')
				await flushSocket()
			},
			assert: async (context, state) => {
				assertWebSocketState(context, state)
				context.client.write(buildInboundWire('closeValid'))
				await flushSocket()
				assertWebSocketState(context, 'closed')
				if (context.closes.at(-1) !== WEBSOCKET_CLOSE_NORMAL) {
					throw new Error('Expected close echo to finish with code 1000')
				}
			},
		},
		{
			transition: {
				name: 'open closes with 1009 when inbound frame exceeds payload cap',
				from: 'open',
				event: 'inbound',
				to: 'closed',
			},
			arrange: async (context, state) => {
				await flushSocket()
				assertWebSocketState(context, state)
			},
			act: async (context) => {
				context.client.write(buildInboundWire('overCap'))
				await flushSocket()
			},
			assert: (context, state) => {
				assertWebSocketState(context, state)
				if (context.closes.at(-1) !== 1009) {
					throw new Error('Expected overCap breach to close with code 1009')
				}
			},
		},
		{
			transition: {
				name: 'closing transitions to closed when close-handshake timeout elapses',
				from: 'closing',
				event: 'timeout',
				to: 'closed',
			},
			arrange: async (context) => {
				await flushSocket()
				context.ws.close(WEBSOCKET_CLOSE_NORMAL, 'no-echo')
				assertWebSocketState(context, 'closing')
			},
			act: async (context) => {
				await waitForCondition(
					'timeout transitions closing to closed',
					() => context.ws.readyState === 3,
					{
						budget: 1000,
					},
				)
			},
			assert: (context, state) => {
				assertWebSocketState(context, state)
				if (context.closes.at(-1) !== WEBSOCKET_CLOSE_NORMAL) {
					throw new Error('Expected timeout teardown to emit pending close code')
				}
			},
		},
		{
			transition: {
				name: 'open transitions to closed on abort signal cancellation',
				from: 'open',
				event: 'abort',
				to: 'closed',
			},
			arrange: async (context, state) => {
				await flushSocket()
				assertWebSocketState(context, state)
			},
			act: async (context) => {
				context.controller.abort()
				await flushSocket()
			},
			assert: (context, state) => {
				assertWebSocketState(context, state)
			},
		},
		{
			transition: {
				name: 'closed ignores further send, close, and destroy calls',
				from: 'closed',
				event: 'destroy',
				to: 'closed',
			},
			arrange: async (context) => {
				await flushSocket()
				context.ws.destroy()
				assertWebSocketState(context, 'closed')
			},
			act: async (context) => {
				context.ws.send('ignored')
				context.ws.close(1000)
				context.ws.destroy()
				await flushSocket()
			},
			assert: (context, state) => {
				assertWebSocketState(context, state)
			},
		},
	]
}

/** Resolves the directory containing tracked TLA-ts specifications. */
export const TLA_FIXTURES_DIRECTORY: URL = new URL('tests/fixtures/tla/', WORKSPACE_ROOT)

/** Lists the bounded TLA-ts specifications and planted negative controls for `NodeWebSocket`. */
export const TLA_CASES: readonly TLACase[] = Object.freeze([
	Object.freeze({
		name: 'closeHandshakeTimer',
		subjects: Object.freeze(['src/server/NodeWebSocket.ts']),
		deadlock: false,
		invariants: Object.freeze([
			'closeEmittedAtMostOnce',
			'noTimerArmedAfterSocketDestroyed',
			'noTimerArmedAfterClosed',
			'closedIsTerminal',
		]),
		states: 256,
		controls: Object.freeze([
			Object.freeze({
				target: 'closeEmittedAtMostOnce',
				from: "export function peerCloseEcho(): void {\n\tif (state.readyState === 'closed') return",
				to: 'export function peerCloseEcho(): void {',
			}),
			Object.freeze({
				target: 'noTimerArmedAfterSocketDestroyed',
				from: '\tif (!state.socketDestroyed) {\n\t\tstate.failTimerArmed = true\n\t}',
				to: '\tstate.failTimerArmed = true',
			}),
			Object.freeze({
				target: 'noTimerArmedAfterClosed',
				from: "\tif (state.readyState === 'closing') {\n\t\tstate.closeTimerArmed = true\n\t}",
				to: '\tstate.closeTimerArmed = true',
			}),
			Object.freeze({
				target: 'closedIsTerminal',
				from: "export function initiateClose(endMode: 'async' | 'syncClose'): void {\n\tif (state.readyState === 'closing' || state.readyState === 'closed') return",
				to: "export function initiateClose(endMode: 'async' | 'syncClose'): void {\n\tif (state.readyState === 'closing') return",
			}),
		]),
	}),
	Object.freeze({
		name: 'constructHeadAbort',
		subjects: Object.freeze(['src/server/NodeWebSocket.ts']),
		deadlock: false,
		invariants: Object.freeze([
			'noMessageAfterClose',
			'noLeakedAbortListenerWhenClosed',
			'abortedSignalClosesSocket',
		]),
		states: 256,
		controls: Object.freeze([
			Object.freeze({
				target: 'noMessageAfterClose',
				from: "\tif (head === 'none') return\n\tif (state.readyState === 'closed') return",
				to: "\tif (head === 'none') return",
			}),
			Object.freeze({
				target: 'noLeakedAbortListenerWhenClosed',
				from: "\tstate.phase = 'done'\n\tif (state.readyState === 'closed') return",
				to: "\tstate.phase = 'done'",
			}),
			Object.freeze({
				target: 'abortedSignalClosesSocket',
				from: "\tif (signal === 'aborted') {\n\t\tstate.readyState = 'closed'\n\t\tstate.socketDestroyed = true\n\t}",
				to: "\tif (signal === 'aborted') {\n\t\tstate.socketDestroyed = true\n\t}",
			}),
		]),
	}),
])
