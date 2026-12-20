// Proof of `tests/setupServer.ts` — the Node-only fixtures the server source tests and the
// `integration` project's global setup share: a cross-wired in-memory Duplex pair, a
// propagation wait, deterministic random bytes, the seeded length-form corpus, a
// FIN-controllable frame encoder, a client-frame collector, and the real echo server. Real
// `node:stream` Duplex instances and a real loopback server drive every case; nothing here
// is replaced.

import { describe, expect, it } from 'vitest'
import { encodeWebSocketFrame, WEBSOCKET_OPCODE_BINARY, WEBSOCKET_OPCODE_TEXT } from '@src/server'
import { AsyncResource } from 'node:async_hooks'
import { seededRandom } from '@orkestrel/contract'
import { createRecorder, requireValue, waitForDelay } from '@orkestrel/test'
import {
	TLA_CASES,
	TLA_FIXTURES_DIRECTORY,
	WEBSOCKET_EVENTS,
	WEBSOCKET_GUARDS,
	WEBSOCKET_HEADS,
	WEBSOCKET_MODES,
	WEBSOCKET_OPTION_CHECKS,
	WEBSOCKET_RUNTIME_EVENTS,
	WEBSOCKET_SIGNALS,
	WEBSOCKET_SPOKEN,
	WEBSOCKET_STATES,
	WEBSOCKET_SUBJECTS,
	WEBSOCKET_SURFACES,
	WEBSOCKET_TRANSITION_STATES,
	WEBSOCKET_VARIANTS,
	assertWebSocketState,
	buildClosePayload,
	buildCorpus,
	buildHeadBytes,
	buildInboundWire,
	buildWebSocketScenarios,
	collectWebSocketCases,
	createBackpressuredDuplex,
	createEchoServer,
	createSyncCloseDuplex,
	createWebSocketScenarioContext,
	driveWebSocketCase,
	duplexPair,
	encodeTestFrame,
	flushSocket,
	mapReadyStateToLabel,
	measureLeakedTimeouts,
	randomBuffer,
	readClientFrames,
	readWebSocketMatrix,
	toFlatWebSocketSubject,
} from './setupServer.js'
import {
	connect,
	INTEGRATION_COUNT_PREFIX,
	INTEGRATION_COUNT_REQUEST,
	nextMessage,
	TestSequence,
} from './setup.js'

describe('duplexPair', () => {
	it('cross-wires real Duplex ends: each end reads what its partner writes, both directions', async () => {
		const [a, b] = duplexPair()
		const received: Buffer[] = []
		b.on('data', (chunk: Buffer) => received.push(chunk))
		a.write(Buffer.from('to-b'))
		await flushSocket()
		expect(Buffer.concat(received).toString()).toBe('to-b')

		received.length = 0
		a.on('data', (chunk: Buffer) => received.push(chunk))
		b.write(Buffer.from('to-a'))
		await flushSocket()
		expect(Buffer.concat(received).toString()).toBe('to-a')
	})
})

describe('flushSocket', () => {
	it('resolves only after two elapsed setImmediate ticks, not synchronously', async () => {
		const firstTick = createRecorder<[]>()
		const secondTick = createRecorder<[]>()
		setImmediate(() => {
			firstTick.handler()
			setImmediate(() => {
				secondTick.handler()
			})
		})

		const pending = flushSocket()
		expect(firstTick.count > 0).toBe(false)
		expect(secondTick.count > 0).toBe(false)

		await pending
		expect(firstTick.count > 0).toBe(true)
		expect(secondTick.count > 0).toBe(true)
	})
})

describe('createSyncCloseDuplex', () => {
	it('emits close synchronously during end without destroying the stream', () => {
		const socket = createSyncCloseDuplex()
		const events: string[] = []
		socket.on('close', () => {
			events.push('close')
		})

		socket.end()

		expect(events).toEqual(['close'])
		expect(socket.destroyed).toBe(false)
		socket.destroy()
	})
})

describe('createBackpressuredDuplex', () => {
	it('keeps writes in flight so end waits until destruction', async () => {
		const socket = createBackpressuredDuplex()
		const finished = createRecorder<[]>()
		socket.write(Buffer.from('pending'))
		socket.end(finished.handler)
		await flushSocket()

		expect(finished.count).toBe(0)
		socket.destroy()
		await flushSocket()
		expect(finished.count).toBe(0)
		expect(socket.destroyed).toBe(true)
	})
})

describe('measureLeakedTimeouts', () => {
	it('reports zero for cleared timers and one for an unref timer left armed', async () => {
		const cleared = await measureLeakedTimeouts(() => {
			const handle = setTimeout(() => undefined, 60_000)
			clearTimeout(handle)
		})
		const pending: Array<ReturnType<typeof setTimeout>> = []
		const leaked = await measureLeakedTimeouts(() => {
			const handle = setTimeout(() => undefined, 60_000)
			handle.unref()
			pending.push(handle)
		})
		for (const handle of pending) clearTimeout(handle)

		expect(cleared).toBe(0)
		expect(leaked).toBe(1)
	})

	it('reports zero for a Timeout created outside the action by an unrelated async resource', async () => {
		const outside = new AsyncResource('outside-timer')
		const pending: Array<ReturnType<typeof setTimeout>> = []
		const leaked = await measureLeakedTimeouts(async () => {
			setImmediate(() =>
				outside.runInAsyncScope(() => {
					const handle = setTimeout(() => undefined, 60_000)
					handle.unref()
					pending.push(handle)
				}),
			)
			await flushSocket()
		})
		for (const handle of pending) clearTimeout(handle)

		expect(pending).toHaveLength(1)
		expect(leaked).toBe(0)
	})

	it('reports one for a Timeout created by an async continuation of the action', async () => {
		const pending: Array<ReturnType<typeof setTimeout>> = []
		const leaked = await measureLeakedTimeouts(async () => {
			await waitForDelay(1)
			const handle = setTimeout(() => undefined, 60_000)
			handle.unref()
			pending.push(handle)
		})
		for (const handle of pending) clearTimeout(handle)

		expect(leaked).toBe(1)
	})
})

describe('randomBuffer', () => {
	it('returns `length` bytes, each an integer in 0..255, deterministic for a repeated rng', () => {
		const firstSequence = new TestSequence(251)
		const secondSequence = new TestSequence(251)
		const first = randomBuffer(() => firstSequence.next(), 16)
		const second = randomBuffer(() => secondSequence.next(), 16)
		expect(first.length).toBe(16)
		expect(first.equals(second)).toBe(true)
		for (const byte of first) {
			expect(Number.isInteger(byte)).toBe(true)
			expect(byte).toBeGreaterThanOrEqual(0)
			expect(byte).toBeLessThanOrEqual(255)
		}
	})

	it('floors an rng of 0 to byte 0 and an rng just under 1 to byte 255, the documented boundary', () => {
		expect(randomBuffer(() => 0, 4).equals(Buffer.from([0, 0, 0, 0]))).toBe(true)
		expect(randomBuffer(() => 255 / 256, 4).equals(Buffer.from([255, 255, 255, 255]))).toBe(true)
	})

	it('returns an empty buffer for zero length', () => {
		expect(randomBuffer(() => 0.5, 0).length).toBe(0)
	})
})

describe('frame', () => {
	it('matches the real encoder when fin is omitted or true', () => {
		const payload = Buffer.from('hello')
		const baseline = encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, payload, { masked: false })
		expect(
			encodeTestFrame(WEBSOCKET_OPCODE_TEXT, payload, { masked: false }).equals(baseline),
		).toBe(true)
		expect(
			encodeTestFrame(WEBSOCKET_OPCODE_TEXT, payload, { masked: false, fin: true }).equals(
				baseline,
			),
		).toBe(true)
	})

	it('clears only the FIN bit of the first byte when fin is false, keeping every other bit', () => {
		const payload = Buffer.from('fragment')
		const baseline = encodeWebSocketFrame(WEBSOCKET_OPCODE_BINARY, payload, { masked: false })
		const unfinished = encodeTestFrame(WEBSOCKET_OPCODE_BINARY, payload, {
			masked: false,
			fin: false,
		})

		expect(unfinished.readUInt8(0) & 0x80).toBe(0)
		expect(unfinished.readUInt8(0) & 0x7f).toBe(baseline.readUInt8(0) & 0x7f)
		expect(unfinished.subarray(1).equals(baseline.subarray(1))).toBe(true)
	})
})

describe('readClientFrames', () => {
	it('strips the handshake response and collects the real frames arriving after it', async () => {
		const [server, client] = duplexPair()
		const collector = readClientFrames(client)

		const handshake = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n')
		const wire = encodeWebSocketFrame(WEBSOCKET_OPCODE_TEXT, Buffer.from('echo: hi'), {
			masked: false,
		})

		// One partial write before the handshake terminator collects nothing yet.
		server.write(handshake.subarray(0, handshake.length - 4))
		await flushSocket()
		expect(collector.frames.length).toBe(0)

		server.write(Buffer.concat([handshake.subarray(handshake.length - 4), wire]))
		await flushSocket()

		expect(collector.frames.length).toBe(1)
		const received = requireValue(collector.frames[0], 'readClientFrames collected no frame')
		expect(received.opcode).toBe(WEBSOCKET_OPCODE_TEXT)
		expect(received.payload.toString()).toBe('echo: hi')
	})
})

describe('buildCorpus', () => {
	it('spans every declared length form and is deterministic for a repeated seed', () => {
		const corpus = buildCorpus(seededRandom(1))
		const lengths = new Set(corpus.map((payload) => payload.length))

		for (const length of [0, 1, 125, 126, 127, 65_535, 65_536]) {
			expect(lengths.has(length)).toBe(true)
		}
		for (const length of [70_000, 90_000, 120_000, 150_000, 200_000]) {
			expect(lengths.has(length)).toBe(true)
		}

		const repeated = buildCorpus(seededRandom(1))
		expect(repeated.length).toBe(corpus.length)
		expect(repeated.every((payload, index) => payload.equals(requireValue(corpus[index])))).toBe(
			true,
		)
	})

	it('draws different bytes from a different seed, so the seed is what fixes the corpus', () => {
		const first = buildCorpus(seededRandom(1))
		const second = buildCorpus(seededRandom(2))
		const differing = first.findIndex(
			(payload, index) => !payload.equals(requireValue(second[index])),
		)
		expect(differing).toBeGreaterThanOrEqual(0)
	})
})

describe('createEchoServer', () => {
	it('echoes a text frame back to a real client and tracks the live socket', async () => {
		const fixture = await createEchoServer()
		try {
			expect(fixture.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/u)
			const ws = await connect(fixture.url)
			ws.send('hi')
			expect(String((await nextMessage(ws)).data)).toBe('echo: hi')
			expect(fixture.sockets.size).toBe(1)
			ws.close()
		} finally {
			await fixture.destroy()
		}
	})

	it('answers the count command with the live socket total and clears the set on destroy', async () => {
		const fixture = await createEchoServer()
		const ws = await connect(fixture.url)
		ws.send(INTEGRATION_COUNT_REQUEST)
		expect(String((await nextMessage(ws)).data)).toBe(`${INTEGRATION_COUNT_PREFIX}1`)

		await fixture.destroy()
		expect(fixture.sockets.size).toBe(0)
	})
})

describe('websocket matrix helpers', () => {
	it('reads the websocket decision matrix with zero parse findings', () => {
		const matrix = readWebSocketMatrix()

		expect(matrix.scope).toBe('websocket')
		expect(matrix.findings).toEqual([])
		expect(matrix.rows).toHaveLength(35)
	})

	it('builds guard combinations and subject populations', () => {
		expect(WEBSOCKET_SURFACES).toHaveLength(2)
		expect(WEBSOCKET_STATES).toHaveLength(4)
		expect(WEBSOCKET_EVENTS).toHaveLength(9)
		expect(WEBSOCKET_GUARDS).toHaveLength(WEBSOCKET_VARIANTS.length)
		expect(WEBSOCKET_SUBJECTS).toHaveLength(
			WEBSOCKET_MODES.length *
				WEBSOCKET_OPTION_CHECKS.length *
				WEBSOCKET_HEADS.length *
				WEBSOCKET_SIGNALS.length +
				WEBSOCKET_TRANSITION_STATES.length *
					WEBSOCKET_RUNTIME_EVENTS.length *
					WEBSOCKET_VARIANTS.length,
		)
		expect(WEBSOCKET_SPOKEN.length).toBeGreaterThan(0)
	})

	it('converts a WebSocketMatrixSubject and maps readyState values', () => {
		expect(
			toFlatWebSocketSubject({
				surface: 'transition',
				from: 'open',
				mode: 'server',
				optionCheck: 'valid',
				head: 'absent',
				signal: 'live',
				event: 'send',
				variant: 'normal',
			}),
		).toEqual({
			surface: 'transition',
			from: 'open',
			mode: 'server',
			optionCheck: 'valid',
			head: 'absent',
			signal: 'live',
			event: 'send',
			variant: 'normal',
		})
		expect(mapReadyStateToLabel(1)).toBe('open')
		expect(mapReadyStateToLabel(2)).toBe('closing')
		expect(mapReadyStateToLabel(3)).toBe('closed')
	})

	it('builds close payloads, upgrade head bytes, and inbound wire frames', () => {
		const closePayload = buildClosePayload(1000, 'bye')
		expect(closePayload.readUInt16BE(0)).toBe(1000)
		expect(closePayload.subarray(2).toString('utf-8')).toBe('bye')
		expect(buildHeadBytes('absent', 'server')).toBeUndefined()
		expect(buildHeadBytes('text', 'server')).toBeInstanceOf(Buffer)
		expect(buildHeadBytes('closeValid', 'client')).toBeInstanceOf(Buffer)
		expect(buildHeadBytes('breach', 'client')).toBeInstanceOf(Buffer)
		expect(buildInboundWire('normal')).toBeInstanceOf(Buffer)
		expect(buildInboundWire('rsv').readUInt8(0) & 0x10).toBe(0x10)
		expect(buildInboundWire('nonCanonical')).toEqual(Buffer.from([0x81, 0xfe, 0, 1]))
	})

	it('drives single NodeWebSocket cases and collects distinct matrix cases', async () => {
		const constructed = await driveWebSocketCase({
			surface: 'construct',
			from: 'connecting',
			mode: 'server',
			optionCheck: 'valid',
			head: 'absent',
			signal: 'live',
			event: 'construct',
			variant: 'normal',
		})
		const transitioned = await driveWebSocketCase({
			surface: 'transition',
			from: 'open',
			mode: 'server',
			optionCheck: 'valid',
			head: 'absent',
			signal: 'live',
			event: 'inbound',
			variant: 'binary',
		})
		const cases = await collectWebSocketCases()

		expect(constructed.observed).toEqual({
			to: 'open',
			handshake: 'written',
			closeCode: 'none',
			emitted: 'open',
			errorCode: 'none',
		})
		expect(transitioned.observed).toEqual({
			to: 'closed',
			handshake: 'skipped',
			closeCode: 1003,
			emitted: 'close',
			errorCode: 'none',
		})
		expect(cases).toHaveLength(392)
	})

	it('creates scenario contexts, asserts state, and builds scenarios', async () => {
		const context = createWebSocketScenarioContext()
		const scenarios = buildWebSocketScenarios()

		await flushSocket()
		expect(() => assertWebSocketState(context, 'open')).not.toThrow()
		expect(() => assertWebSocketState(context, 'closed')).toThrow(
			'Expected WebSocket state closed, observed open',
		)
		context.ws.destroy()
		expect(() => assertWebSocketState(context, 'closed')).not.toThrow()
		expect(scenarios).toHaveLength(6)
	})

	it('exports frozen TLA_CASES and the fixture directory URL', () => {
		expect(TLA_FIXTURES_DIRECTORY.protocol).toBe('file:')
		expect(Object.isFrozen(TLA_CASES)).toBe(true)
		expect(TLA_CASES.map((entry) => entry.name)).toEqual([
			'closeHandshakeTimer',
			'constructHeadAbort',
		])
	})
})
