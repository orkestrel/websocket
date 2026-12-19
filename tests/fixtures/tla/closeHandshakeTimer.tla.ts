// Traces: src/server/NodeWebSocket.ts:231-276
// Traces: src/server/NodeWebSocket.ts:381-434
// Traces: src/server/NodeWebSocket.ts:502-510

interface CloseHandshakeTimerState {
	readyState: 'open' | 'closing' | 'closed'
	socketDestroyed: boolean
	closeTimerArmed: boolean
	failTimerArmed: boolean
	endPending: boolean
	closeEmitted: number
	wasClosed: boolean
}

const state: CloseHandshakeTimerState = {
	readyState: 'open',
	socketDestroyed: false,
	closeTimerArmed: false,
	failTimerArmed: false,
	endPending: false,
	closeEmitted: 0,
	wasClosed: false,
}

export function initiateClose(endMode: 'async' | 'syncClose'): void {
	if (state.readyState === 'closing' || state.readyState === 'closed') return
	state.readyState = 'closing'
	if (endMode === 'syncClose') {
		state.closeTimerArmed = false
		state.failTimerArmed = false
		state.readyState = 'closed'
		state.wasClosed = true
		state.closeEmitted = state.closeEmitted + 1
		state.endPending = false
	} else {
		state.endPending = true
	}
	if (state.readyState === 'closing') {
		state.closeTimerArmed = true
	}
}

export function protocolBreachFail(destroyInListener: 'keep' | 'destroy'): void {
	if (state.readyState === 'closing' || state.readyState === 'closed') return
	state.readyState = 'closing'
	state.endPending = true
	state.closeTimerArmed = false
	state.failTimerArmed = false
	state.readyState = 'closed'
	state.wasClosed = true
	state.closeEmitted = state.closeEmitted + 1
	if (destroyInListener === 'destroy') {
		state.socketDestroyed = true
	}
	if (!state.socketDestroyed) {
		state.failTimerArmed = true
	}
}

export function peerCloseEcho(): void {
	if (state.readyState === 'closed') return
	state.closeTimerArmed = false
	state.failTimerArmed = false
	state.readyState = 'closed'
	state.wasClosed = true
	state.closeEmitted = state.closeEmitted + 1
}

export function endFlushComplete(): void {
	if (!state.endPending) return
	state.endPending = false
	state.socketDestroyed = true
	state.failTimerArmed = false
}

export function closeTimeoutFire(): void {
	if (!state.closeTimerArmed) return
	state.closeTimerArmed = false
	state.socketDestroyed = true
	state.failTimerArmed = false
	if (state.readyState !== 'closed') {
		state.readyState = 'closed'
		state.wasClosed = true
		state.closeEmitted = state.closeEmitted + 1
	}
}

export function failTimeoutFire(): void {
	if (!state.failTimerArmed) return
	state.failTimerArmed = false
	state.socketDestroyed = true
}

export function abortOrDestroy(): void {
	if (state.socketDestroyed && state.readyState === 'closed') return
	state.closeTimerArmed = false
	state.failTimerArmed = false
	state.socketDestroyed = true
	if (state.readyState !== 'closed') {
		state.readyState = 'closed'
		state.wasClosed = true
		state.closeEmitted = state.closeEmitted + 1
	}
}

export function socketError(): void {
	if (state.readyState === 'closed') return
	state.closeTimerArmed = false
	state.failTimerArmed = false
	state.socketDestroyed = true
	state.readyState = 'closed'
	state.wasClosed = true
	state.closeEmitted = state.closeEmitted + 1
}

export function closeEmittedAtMostOnce(): boolean {
	return state.closeEmitted <= 1
}

export function noTimerArmedAfterSocketDestroyed(): boolean {
	return !state.socketDestroyed || !state.failTimerArmed
}

export function noTimerArmedAfterClosed(): boolean {
	return state.readyState !== 'closed' || !state.closeTimerArmed
}

export function closedIsTerminal(): boolean {
	return !state.wasClosed || state.readyState === 'closed'
}
