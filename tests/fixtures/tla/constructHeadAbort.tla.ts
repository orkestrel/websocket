// Traces: src/server/NodeWebSocket.ts:172-199
// Traces: src/server/NodeWebSocket.ts:515-519

interface ConstructHeadAbortState {
	phase: 'open' | 'head' | 'abort' | 'done'
	readyState: 'open' | 'closed'
	signal: 'live' | 'aborted'
	abortAttached: boolean
	closedAtOpen: boolean
	messages: number
	socketDestroyed: boolean
}

const state: ConstructHeadAbortState = {
	phase: 'open',
	readyState: 'open',
	signal: 'live',
	abortAttached: false,
	closedAtOpen: false,
	messages: 0,
	socketDestroyed: false,
}

export function emitOpen(action: 'continue' | 'closeSocket'): void {
	if (state.phase !== 'open') return
	if (action === 'closeSocket') {
		state.readyState = 'closed'
		state.closedAtOpen = true
	}
	state.phase = 'head'
}

export function replayHead(head: 'none' | 'text' | 'close' | 'breach'): void {
	if (state.phase !== 'head') return
	state.phase = 'abort'
	if (head === 'none') return
	if (state.readyState === 'closed') return
	if (head === 'text') {
		state.messages = state.messages + 1
	} else {
		state.readyState = 'closed'
	}
}

export function wireAbort(signal: 'live' | 'aborted'): void {
	if (state.phase !== 'abort') return
	state.signal = signal
	state.phase = 'done'
	if (state.readyState === 'closed') return
	if (signal === 'aborted') {
		state.readyState = 'closed'
		state.socketDestroyed = true
	} else {
		state.abortAttached = true
	}
}

export function fireAbort(): void {
	if (state.phase !== 'done' || !state.abortAttached || state.socketDestroyed) return
	state.abortAttached = false
	state.readyState = 'closed'
	state.socketDestroyed = true
	state.signal = 'aborted'
}

export function noMessageAfterClose(): boolean {
	return !state.closedAtOpen || state.messages === 0
}

export function noLeakedAbortListenerWhenClosed(): boolean {
	return state.readyState !== 'closed' || !state.abortAttached
}

export function abortedSignalClosesSocket(): boolean {
	return state.phase !== 'done' || state.signal !== 'aborted' || state.readyState === 'closed'
}
