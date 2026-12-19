import type { TLACase } from '@orkestrel/test'
import {
	appendMatrixConflict,
	collectMatrixOwed,
	dropMatrixRow,
	executeScenarios,
	renderMatrixOwed,
	renderTLAFindings,
	replaceMatrixOutcome,
	replaceMatrixRow,
	replaceMatrixWhy,
	scanMatrix,
	scanMatrixCases,
	scanMatrixConflicts,
	scanMatrixIdle,
	scanMatrixSilent,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
} from '@orkestrel/test'
import { listTLASpecs, readTLASpec, scanTLA, scanTLACitations } from '@orkestrel/test/server'
import * as tla from 'tla'
import { describe, expect, it } from 'vitest'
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
	WORKSPACE_ROOT,
	buildWebSocketScenarios,
	collectWebSocketCases,
	createWebSocketScenarioContext,
	readWebSocketMatrix,
	toFlatWebSocketSubject,
} from './setupServer.js'

describe('websocket decision and transition matrix', () => {
	it('passes structural and static conflict checks across ruled and today', () => {
		const matrix = readWebSocketMatrix()

		expect(scanMatrix(matrix)).toEqual([])
		expect(scanMatrixConflicts(matrix.rows, 'ruled')).toEqual([])
		expect(scanMatrixConflicts(matrix.rows, 'today')).toEqual([])
	})

	it('carries zero owed matrix rows', () => {
		const matrix = readWebSocketMatrix()
		const owed = collectMatrixOwed([matrix])

		expect(owed).toEqual([])
		expect(renderMatrixOwed(owed)).toBe('')
	})

	it('proves state-transition completeness, determinism, terminal immutability, reachability, and sink freedom', () => {
		const matrix = readWebSocketMatrix()

		expect(
			scanMatrixTransitions(matrix, {
				states: WEBSOCKET_TRANSITION_STATES,
				events: WEBSOCKET_RUNTIME_EVENTS,
				initial: ['open', 'closed'],
				terminal: ['closed'],
				guards: WEBSOCKET_GUARDS,
				time: 'ruled',
			}),
		).toEqual([])
		expect(
			scanMatrixTransitions(matrix, {
				states: WEBSOCKET_TRANSITION_STATES,
				events: WEBSOCKET_RUNTIME_EVENTS,
				initial: ['open', 'closed'],
				terminal: ['closed'],
				guards: WEBSOCKET_GUARDS,
				time: 'today',
			}),
		).toEqual([])
	})

	it('covers every declared catalog value across all condition columns', () => {
		const matrix = readWebSocketMatrix()

		expect(scanMatrixUnlisted(matrix, 'surface', WEBSOCKET_SURFACES)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'from', WEBSOCKET_STATES)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'mode', WEBSOCKET_MODES)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'optionCheck', WEBSOCKET_OPTION_CHECKS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'head', WEBSOCKET_HEADS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'signal', WEBSOCKET_SIGNALS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'event', WEBSOCKET_EVENTS)).toEqual([])
		expect(scanMatrixUnlisted(matrix, 'variant', WEBSOCKET_VARIANTS)).toEqual([])
	})

	it('matches every real NodeWebSocket observation across all 392 subjects', async () => {
		const matrix = readWebSocketMatrix()
		const cases = await collectWebSocketCases()

		expect(cases).toHaveLength(392)
		expect(scanMatrixCases(matrix, cases, 'today')).toEqual([])
		expect(scanMatrixCases(matrix, cases, 'ruled')).toEqual([])
	})

	it('answers every required outcome key for every real subject', () => {
		const matrix = readWebSocketMatrix()
		const subjects = WEBSOCKET_SUBJECTS.map(toFlatWebSocketSubject)

		expect(scanMatrixSilent(matrix, subjects, 'to', 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'handshake', 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'closeCode', 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'emitted', 'today')).toEqual([])
		expect(scanMatrixSilent(matrix, subjects, 'errorCode', 'today')).toEqual([])
	})

	it('reaches every active matrix row with real subjects', () => {
		const matrix = readWebSocketMatrix()
		const subjects = WEBSOCKET_SUBJECTS.map(toFlatWebSocketSubject)

		expect(scanMatrixIdle(matrix, subjects, 'today')).toEqual([])
		expect(scanMatrixIdle(matrix, subjects, 'ruled')).toEqual([])
	})

	it('grounds every domain concept in why prose with its condition column', () => {
		const matrix = readWebSocketMatrix()

		expect(scanMatrixSpoken(matrix, WEBSOCKET_SPOKEN)).toEqual([])
	})

	it('executes sequential StateScenario doors against fresh real NodeWebSockets', async () => {
		await expect(
			executeScenarios(buildWebSocketScenarios(), createWebSocketScenarioContext),
		).resolves.toBeUndefined()
	})
})

describe('planted negative controls', () => {
	it('catches a planted pairwise conflict via scanMatrix and scanMatrixConflicts', () => {
		const matrix = readWebSocketMatrix()
		const conflicted = appendMatrixConflict(matrix, 'websocket-1', 'to', 'open')

		expect(scanMatrixConflicts(conflicted.rows, 'ruled').map((finding) => finding.rule)).toContain(
			'conflict',
		)
		expect(scanMatrix(conflicted).map((finding) => finding.rule)).toContain('conflict')
	})

	it('catches a planted missing transition cell via scanMatrixTransitions', () => {
		const matrix = readWebSocketMatrix()
		const missing = dropMatrixRow(matrix, 'websocket-35')

		expect(
			scanMatrixTransitions(missing, {
				states: WEBSOCKET_TRANSITION_STATES,
				events: WEBSOCKET_RUNTIME_EVENTS,
				initial: ['open', 'closed'],
				terminal: ['closed'],
				guards: WEBSOCKET_GUARDS,
			}).length,
		).toBeGreaterThan(0)
	})

	it('catches a planted unreachable state and non-terminal sink via scanMatrixTransitions', () => {
		const matrix = readWebSocketMatrix()
		const findings = scanMatrixTransitions(matrix, {
			states: [...WEBSOCKET_TRANSITION_STATES, 'paused'],
			events: WEBSOCKET_RUNTIME_EVENTS,
			initial: ['open', 'closed'],
			terminal: [],
			guards: WEBSOCKET_GUARDS,
		})

		expect(findings.some((finding) => finding.detail.includes('unreachable'))).toBe(true)
		expect(findings.some((finding) => finding.detail.includes('no outgoing exit'))).toBe(true)
	})

	it('catches a planted illegal terminal exit via scanMatrixTransitions', () => {
		const matrix = readWebSocketMatrix()
		const exiting = replaceMatrixOutcome(matrix, 'websocket-35', 'to', 'open')

		expect(
			scanMatrixTransitions(exiting, {
				states: WEBSOCKET_TRANSITION_STATES,
				events: WEBSOCKET_RUNTIME_EVENTS,
				initial: ['open', 'closed'],
				terminal: ['closed'],
				guards: WEBSOCKET_GUARDS,
			}).some((finding) => finding.detail.includes('terminal state transitions to open')),
		).toBe(true)
	})

	it('catches an unlisted catalog value via scanMatrixUnlisted', () => {
		const matrix = readWebSocketMatrix()

		expect(scanMatrixUnlisted(matrix, 'event', [...WEBSOCKET_EVENTS, 'pause'])).toHaveLength(1)
	})

	it('catches an outcome mismatch and an uncovered subject via scanMatrixCases', async () => {
		const matrix = readWebSocketMatrix()
		const [first] = await collectWebSocketCases()
		if (first === undefined) throw new Error('Expected at least one websocket case')
		const mismatched = [{ ...first, observed: { ...first.observed, to: 'closed' } }]
		const uncovered = [{ ...first, subject: { ...first.subject, event: 'unknown' } }]

		expect(scanMatrixCases(matrix, mismatched, 'today').length).toBeGreaterThan(0)
		expect(scanMatrixCases(matrix, uncovered, 'today').length).toBeGreaterThan(0)
	})

	it('catches an unanswered outcome key via scanMatrixSilent', () => {
		const matrix = readWebSocketMatrix()
		const silent = replaceMatrixRow(matrix, 'websocket-10', (row) => ({
			...row,
			outcomes: row.outcomes.filter((outcome) => outcome.key !== 'emitted'),
		}))
		const subjects = WEBSOCKET_SUBJECTS.map(toFlatWebSocketSubject)

		expect(scanMatrixSilent(silent, subjects, 'emitted', 'today').length).toBeGreaterThan(0)
	})

	it('catches an unreached dead row via scanMatrixIdle', () => {
		const matrix = readWebSocketMatrix()
		const dead = replaceMatrixRow(matrix, 'websocket-10', (row) => ({
			...row,
			checks: [
				...row.checks.filter((check) => check.field !== 'mode'),
				{ field: 'mode', comparison: 'equals', value: 'unreachable' },
			],
		}))
		const subjects = WEBSOCKET_SUBJECTS.map(toFlatWebSocketSubject)

		expect(scanMatrixIdle(dead, subjects, 'today')).toHaveLength(1)
	})

	it('catches ungrounded prose via scanMatrixSpoken', () => {
		const matrix = readWebSocketMatrix()
		const ungrounded = replaceMatrixWhy(
			matrix,
			'websocket-10',
			'Sending while open skips oversize without checking it.',
		)

		expect(scanMatrixSpoken(ungrounded, WEBSOCKET_SPOKEN)).toHaveLength(1)
	})

	it('collects planted owed rows via collectMatrixOwed', () => {
		const matrix = readWebSocketMatrix()
		const owed = collectMatrixOwed([
			replaceMatrixRow(matrix, 'websocket-10', (row) => ({
				...row,
				state: 'owed',
				unit: 'next',
				today: 'open',
			})),
		])

		expect(owed).toEqual([{ unit: 'next', ids: ['websocket-10'] }])
		expect(renderMatrixOwed(owed)).toBe('owed next: 1 rows, websocket-10')
	})
})

describe('TLA-ts concurrency models', () => {
	it('lists every tracked TLA-ts specification 1:1 with TLA_CASES', () => {
		const names = TLA_CASES.map((entry: TLACase) => entry.name)
		expect(listTLASpecs(TLA_FIXTURES_DIRECTORY)).toStrictEqual(
			names.toSorted((left, right) => left.localeCompare(right, 'en')),
		)
	})

	it.for(TLA_CASES)(
		'verifies $name TLA-ts model and negative controls',
		{ timeout: 60_000 },
		async (entry) => {
			const source = readTLASpec(TLA_FIXTURES_DIRECTORY, entry.name)
			expect(renderTLAFindings(scanTLACitations(WORKSPACE_ROOT, entry, source))).toBe('')
			const result = await scanTLA(tla, entry, source)
			expect(renderTLAFindings(result.findings)).toBe('')
			expect(result.distinct).toBeGreaterThan(0)
		},
	)
})
